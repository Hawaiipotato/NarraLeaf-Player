import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Moving the save directory.
 *
 * A save directory holds one `.nlsave` per game plus a `backups/` folder. Moving it is done in two
 * phases so errors during the copy and rename phases can be rolled back:
 *
 * 1. Copy every file into the target under a hidden temporary name and check its size. Any error
 *    removes the temporaries and leaves both directories as they were.
 * 2. Rename the temporaries into place (same volume, so each rename is atomic), restoring completed
 *    renames on failure. Then delete the sources; if a delete fails partway, missing sources are
 *    restored from the committed copies and every completed target rename is rolled back too.
 *
 * Files present in both places are conflicts. The caller picks which side wins; the other copy is
 * renamed into the target's `backups/`, so choosing wrong loses nothing.
 *
 * No Electron imports here: the dialogs and the decision live in `AppController`.
 */

export const SAVE_FILE_SUFFIX = ".nlsave";
export const BACKUPS_DIR_NAME = "backups";
const TEMP_SUFFIX = ".relocating";

export type RelocationPlan = {
    from: string;
    to: string;
    /** Save file names in `from`, including games that are no longer installed. */
    files: string[];
    /** The subset of `files` that also exists in `to`. */
    conflicts: string[];
    /** Backup file names in `from/backups`. */
    backups: string[];
};

/**
 * - `keepTarget`: the file already in the new location stays active; the moved one becomes a backup.
 * - `replaceTarget`: the moved file becomes active; the one that was there becomes a backup.
 */
export type ConflictPolicy = "keepTarget" | "replaceTarget";

export type RelocationResult = {
    moved: number;
    conflicts: number;
};

export type DirectoryProblem = "notAbsolute" | "notDirectory" | "notWritable" | "forbidden";

export function backupsDirFor(savesDir: string): string {
    return path.join(savesDir, BACKUPS_DIR_NAME);
}

export function isDirectoryAvailable(directory: string): boolean {
    try {
        return fs.statSync(directory).isDirectory();
    } catch {
        return false;
    }
}

export function sameDirectory(a: string, b: string): boolean {
    return path.resolve(a) === path.resolve(b);
}

/** True when `child` is `parent` or somewhere inside it. */
export function isWithin(child: string, parent: string): boolean {
    const relative = path.relative(path.resolve(parent), path.resolve(child));
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Whether `target` can hold saves. `forbidden` lists directories it must not be in, such as the
 * games directory (replaced wholesale on every update) and the current backups folder.
 */
export function checkSaveDirectory(target: string, forbidden: readonly string[]): DirectoryProblem | null {
    if (!path.isAbsolute(target)) {
        return "notAbsolute";
    }
    if (!isDirectoryAvailable(target)) {
        return "notDirectory";
    }
    if (forbidden.some(root => isWithin(target, root))) {
        return "forbidden";
    }
    const probe = path.join(target, `.nlplayer-probe-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
    try {
        fs.writeFileSync(probe, "");
        fs.rmSync(probe, { force: true });
        return null;
    } catch {
        return "notWritable";
    }
}

export function listSaveFiles(directory: string): string[] {
    return listFiles(directory).filter(name => name.endsWith(SAVE_FILE_SUFFIX));
}

export function planRelocation(from: string, to: string): RelocationPlan {
    if (sameDirectory(from, to)) {
        return { from, to, files: [], conflicts: [], backups: [] };
    }
    const files = listSaveFiles(from);
    const existing = new Set(listSaveFiles(to));
    return {
        from,
        to,
        files,
        conflicts: files.filter(name => existing.has(name)),
        backups: listFiles(backupsDirFor(from)),
    };
}

export function relocateSaves(plan: RelocationPlan, policy: ConflictPolicy, stamp: string): RelocationResult {
    if (plan.files.length === 0 && plan.backups.length === 0) {
        return { moved: 0, conflicts: 0 };
    }
    const sourceBackups = backupsDirFor(plan.from);
    const targetBackups = backupsDirFor(plan.to);
    const targetBackupsExisted = fs.existsSync(targetBackups);
    fs.mkdirSync(targetBackups, { recursive: true });

    type Staged = { source: string; temporary: string; name: string; kind: "save" | "backup" };
    type Committed = { from: string; to: string; kind: "staged" | "existing" };
    const staged: Staged[] = [];
    const committed: Committed[] = [];
    const committedCopies = new Map<Staged, string>();
    try {
        for (const name of plan.files) {
            stage(path.join(plan.from, name), plan.to, name, "save");
        }
        for (const name of plan.backups) {
            stage(path.join(sourceBackups, name), targetBackups, name, "backup");
        }
        const conflicts = new Set(plan.conflicts);
        for (const entry of staged) {
            if (entry.kind === "backup") {
                commit(entry.temporary, uniquePath(targetBackups, entry.name), "staged", entry);
                continue;
            }
            const target = path.join(plan.to, entry.name);
            const stem = path.basename(entry.name, SAVE_FILE_SUFFIX);
            if (conflicts.has(entry.name) && fs.existsSync(target)) {
                if (policy === "keepTarget") {
                    commit(entry.temporary, uniquePath(targetBackups, `${stem}-relocated-${stamp}${SAVE_FILE_SUFFIX}`), "staged", entry);
                    continue;
                }
                commit(target, uniquePath(targetBackups, `${stem}-replaced-${stamp}${SAVE_FILE_SUFFIX}`), "existing");
            }
            commit(entry.temporary, target, "staged", entry);
        }
    } catch (error) {
        rollback(error);
    }

    for (const entry of staged) {
        try {
            fs.rmSync(entry.source, { force: true });
        } catch (error) {
            const restoreErrors = restoreMissingSources();
            if (restoreErrors.length > 0) {
                throw new AggregateError(
                    [error],
                    `Save relocation failed: ${describeError(error)}; ${restoreErrors.join("; ")}`,
                );
            }
            rollback(error);
        }
    }
    try {
        fs.rmdirSync(sourceBackups);
    } catch {
        // Not empty (something else lives there) or never existed.
    }
    return { moved: plan.files.length, conflicts: plan.conflicts.length };

    function commit(from: string, to: string, kind: Committed["kind"], sourceEntry?: Staged): void {
        fs.renameSync(from, to);
        committed.push({ from, to, kind });
        if (sourceEntry) {
            committedCopies.set(sourceEntry, to);
        }
    }

    function restoreMissingSources(): string[] {
        const restoreErrors: string[] = [];
        for (const entry of staged) {
            if (fs.existsSync(entry.source)) {
                continue;
            }
            const copy = committedCopies.get(entry);
            if (!copy) {
                restoreErrors.push(`Could not locate the copy for ${entry.source}`);
                continue;
            }
            try {
                fs.copyFileSync(copy, entry.source, fs.constants.COPYFILE_EXCL);
            } catch (error) {
                restoreErrors.push(`Could not restore ${entry.source}: ${describeError(error)}`);
            }
        }
        return restoreErrors;
    }

    function rollback(error: unknown, initialErrors: string[] = []): never {
        const rollbackErrors = [...initialErrors];
        for (const entry of committed.reverse()) {
            try {
                fs.renameSync(entry.to, entry.from);
            } catch (rollbackError) {
                rollbackErrors.push(`Could not restore ${entry.from}: ${describeError(rollbackError)}`);
                if (entry.kind === "staged") {
                    try {
                        fs.rmSync(entry.to, { force: true });
                    } catch (removeError) {
                        rollbackErrors.push(`Could not remove ${entry.to}: ${describeError(removeError)}`);
                    }
                }
            }
        }
        for (const entry of staged) {
            try {
                fs.rmSync(entry.temporary, { force: true });
            } catch (removeError) {
                rollbackErrors.push(`Could not remove ${entry.temporary}: ${describeError(removeError)}`);
            }
        }
        if (!targetBackupsExisted) {
            try {
                fs.rmdirSync(targetBackups);
            } catch (removeError) {
                rollbackErrors.push(`Could not remove ${targetBackups}: ${describeError(removeError)}`);
            }
        }
        if (rollbackErrors.length > 0) {
            throw new AggregateError([error], `Save relocation failed: ${describeError(error)}; ${rollbackErrors.join("; ")}`);
        }
        throw error;
    }

    function stage(source: string, directory: string, name: string, kind: Staged["kind"]): void {
        const temporary = path.join(directory, `.${name}.${crypto.randomBytes(4).toString("hex")}${TEMP_SUFFIX}`);
        const entry = { source, temporary, name, kind };
        try {
            fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
        } catch (error) {
            if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") {
                staged.push(entry);
            }
            throw error;
        }
        staged.push(entry);
        if (fs.statSync(temporary).size !== fs.statSync(source).size) {
            throw new Error(`Copy of ${name} is incomplete`);
        }
    }
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Temporaries a crash left behind; removed on startup so they never look like saves. */
export function removeStaleTemporaries(savesDir: string): void {
    for (const directory of [savesDir, backupsDirFor(savesDir)]) {
        for (const name of listFiles(directory, true)) {
            if ((name.startsWith(".") && name.endsWith(TEMP_SUFFIX))
                || (name.startsWith(".import-") && name.endsWith(".tmp"))) {
                fs.rmSync(path.join(directory, name), { force: true });
            }
        }
    }
}

function listFiles(directory: string, includeHidden = false): string[] {
    try {
        return fs.readdirSync(directory, { withFileTypes: true })
            .filter(entry => entry.isFile() && (includeHidden || !entry.name.startsWith(".")))
            .map(entry => entry.name)
            .sort();
    } catch {
        return [];
    }
}

function uniquePath(directory: string, name: string): string {
    const extension = path.extname(name);
    const stem = name.slice(0, name.length - extension.length);
    let candidate = path.join(directory, name);
    for (let suffix = 2; fs.existsSync(candidate); suffix += 1) {
        candidate = path.join(directory, `${stem}-${suffix}${extension}`);
    }
    return candidate;
}
