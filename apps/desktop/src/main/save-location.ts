import { isValidGameId } from "@narraleaf/player-protocol";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { backupsDirFor, isDirectoryAvailable } from "./save-paths";
import { backupIdentity, checkBackupDirectory, verifyBackup } from "./save-store";

export { BACKUPS_DIR_NAME, backupsDirFor, isDirectoryAvailable } from "./save-paths";

/**
 * Moving the save directory.
 *
 * A save directory holds one `.nlsave` per game plus a `backups/` folder. Moving it is done in two
 * phases so errors during the copy and rename phases can be rolled back:
 *
 * 1. Copy every file into the target under a hidden temporary name and check its size. Any error
 *    initiates cleanup of identified staged copies.
 * 2. Rename the temporaries into place (same volume, so each rename is atomic), restoring completed
 *    renames on failure. Once every target is committed and the originals are rechecked, source
 *    removal is best-effort: cleanup failures stop removal and leave remaining source copies in
 *    place without reversing the completed relocation.
 *
 * Files present in both places are conflicts. The caller picks which side wins; the other copy is
 * renamed into the target's `backups/`, so choosing wrong loses nothing.
 *
 * No Electron imports here: the dialogs and the decision live in `AppController`.
 */

export const SAVE_FILE_SUFFIX = ".nlsave";
const TEMP_SUFFIX = ".relocating";

export type RelocationPlan = {
    from: string;
    to: string;
    /** Save file names in `from`, including games that are no longer installed. */
    files: string[];
    /** The subset of `files` that also exists in `to`. */
    conflicts: string[];
    backups: { name: string; identity: string }[];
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
    return listFiles(directory).filter(name => name.endsWith(SAVE_FILE_SUFFIX)
        && isValidGameId(`@${path.basename(name, SAVE_FILE_SUFFIX).replace("__", "/")}`));
}

export function planRelocation(from: string, to: string): RelocationPlan {
    if (sameDirectory(from, to)) {
        return { from, to, files: [], conflicts: [], backups: [] };
    }
    const directory = backupsDirFor(from);
    const backups = checkBackupDirectory(directory) ? fs.readdirSync(directory).sort().map(name => ({
        name, identity: backupIdentity(path.join(directory, name)),
    })) : [];
    const files = listSaveFiles(from);
    const existing = new Set(listSaveFiles(to));
    return {
        from,
        to,
        files,
        conflicts: files.filter(name => existing.has(name)),
        backups,
    };
}

export function relocateSaves(plan: RelocationPlan, policy: ConflictPolicy, stamp: string): RelocationResult {
    if (plan.files.length === 0 && plan.backups.length === 0) {
        return { moved: 0, conflicts: 0 };
    }
    const sourceBackups = backupsDirFor(plan.from);
    const targetBackups = backupsDirFor(plan.to);
    const targetBackupsExisted = checkBackupDirectory(targetBackups);
    const copies = new Map<string, { file: string; identity: string }>();
    const originals = new Map<string, string>();
    for (const { name, identity } of plan.backups) verifyBackup(path.join(sourceBackups, name), identity);
    fs.mkdirSync(targetBackups, { recursive: true });

    type Staged = { source: string; temporary: string; name: string; kind: "save" | "backup"; identity?: string };
    type Committed = { from: string; to: string; kind: "staged" | "existing"; identity: string };
    const staged: Staged[] = [];
    const committed: Committed[] = [];
    try {
        for (const name of plan.files) {
            const source = path.join(plan.from, name);
            originals.set(source, relocationIdentity(source));
            stage(source, plan.to, name, "save");
        }
        for (const { name } of plan.backups) {
            stage(path.join(sourceBackups, name), targetBackups, name, "backup");
        }
        const conflicts = new Set(plan.conflicts);
        for (const entry of staged) {
            if (!entry.identity || !unchanged(entry.temporary, entry.identity)) throw new Error(`Staged copy changed: ${entry.name}`);
            if (entry.kind === "backup") {
                const file = uniquePath(targetBackups, entry.name);
                commit(entry.temporary, file, "staged");
                copies.set(entry.name, { file, identity: backupIdentity(file) });
                continue;
            }
            const target = path.join(plan.to, entry.name);
            const stem = path.basename(entry.name, SAVE_FILE_SUFFIX);
            if (conflicts.has(entry.name) && fs.existsSync(target)) {
                if (policy === "keepTarget") {
                    commit(entry.temporary, uniquePath(targetBackups, `${stem}-relocated-${stamp}${SAVE_FILE_SUFFIX}`), "staged");
                    continue;
                }
                commit(target, uniquePath(targetBackups, `${stem}-replaced-${stamp}${SAVE_FILE_SUFFIX}`), "existing");
            }
            commit(entry.temporary, target, "staged");
        }
        for (const { name, identity } of plan.backups) verifyBackup(path.join(sourceBackups, name), identity);
        for (const [file, identity] of originals) {
            if (!unchanged(file, identity)) throw new Error(`Source changed during relocation: ${file}`);
        }
    } catch (error) {
        const rollbackErrors: string[] = [];
        for (const entry of committed.reverse()) {
            if (!unchanged(entry.to, entry.identity) || fs.lstatSync(entry.from, { throwIfNoEntry: false })) {
                rollbackErrors.push(`Could not safely restore ${entry.from}`);
                continue;
            }
            try {
                fs.renameSync(entry.to, entry.from);
            } catch (rollbackError) {
                rollbackErrors.push(`Could not restore ${entry.from}: ${describeError(rollbackError)}`);
                if (entry.kind === "staged" && unchanged(entry.to, entry.identity)) {
                    try {
                        fs.rmSync(entry.to, { force: true });
                    } catch (removeError) {
                        rollbackErrors.push(`Could not remove ${entry.to}: ${describeError(removeError)}`);
                    }
                }
            }
        }
        for (const entry of staged) {
            if (!entry.identity || !unchanged(entry.temporary, entry.identity)) continue;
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

    // Commit point: the target set is complete and every original was verified above. Cleanup
    // failures must not make the caller keep using a partially emptied source directory.
    try {
        for (const { name, identity } of plan.backups) {
            const source = path.join(sourceBackups, name);
            const copy = copies.get(name)!;
            verifyBackup(copy.file, copy.identity);
            verifyBackup(source, identity);
            fs.unlinkSync(source);
        }
        for (const entry of staged) {
            if (entry.kind === "backup") continue;
            if (!unchanged(entry.source, originals.get(entry.source)!)) throw new Error(`Source changed: ${entry.name}`);
            fs.unlinkSync(entry.source);
        }
    } catch {
        // Leave any not-yet-removed source files as copies; the completed target is authoritative.
    }
    try {
        fs.rmdirSync(sourceBackups);
    } catch {
        // Not empty (something else lives there) or never existed.
    }
    return { moved: plan.files.length, conflicts: plan.conflicts.length };

    function commit(from: string, to: string, kind: Committed["kind"]): void {
        const identity = relocationIdentity(from);
        if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error(`Destination changed: ${to}`);
        fs.renameSync(from, to);
        if (!unchanged(to, identity)) throw new Error(`File changed during relocation: ${to}`);
        committed.push({ from, to, kind, identity });
    }

    function stage(source: string, directory: string, name: string, kind: Staged["kind"]): void {
        const temporary = path.join(directory, `.${name}.${crypto.randomBytes(4).toString("hex")}${TEMP_SUFFIX}`);
        const entry: Staged = { source, temporary, name, kind };
        try {
            fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
        } catch (error) {
            if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") {
                if (fs.lstatSync(temporary, { throwIfNoEntry: false })?.isFile()) entry.identity = relocationIdentity(temporary);
                staged.push(entry);
            }
            throw error;
        }
        entry.identity = relocationIdentity(temporary);
        staged.push(entry);
        if (fs.statSync(temporary).size !== fs.statSync(source).size) {
            throw new Error(`Copy of ${name} is incomplete`);
        }
    }
}

// A rename changes ctime. Check identity, size and modification time across that rename.
function relocationIdentity(file: string): string {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || !stat.ino || stat.nlink !== 1n || ["-journal", "-shm", "-wal"].some(suffix =>
        fs.lstatSync(file + suffix, { throwIfNoEntry: false }))) throw new Error(`Unresolved file: ${file}`);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

function unchanged(file: string, identity: string): boolean {
    try {
        return relocationIdentity(file) === identity;
    } catch {
        return false;
    }
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function listFiles(directory: string): string[] {
    try {
        return fs.readdirSync(directory, { withFileTypes: true })
            .filter(entry => entry.isFile() && !entry.name.startsWith("."))
            .map(entry => entry.name)
            .sort();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return [];
    }
}

function uniquePath(directory: string, name: string): string {
    const extension = path.extname(name);
    const stem = name.slice(0, name.length - extension.length);
    let candidate = path.join(directory, name);
    for (let suffix = 2; fs.lstatSync(candidate, { throwIfNoEntry: false }); suffix += 1) {
        candidate = path.join(directory, `${stem}-${suffix}${extension}`);
    }
    return candidate;
}
