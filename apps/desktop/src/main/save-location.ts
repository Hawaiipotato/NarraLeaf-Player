import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Moving the save directory.
 *
 * A save directory holds one `.nlsave` per game plus a `backups/` folder. Moving it is done in two
 * phases so a failure never leaves saves split across two places:
 *
 * 1. Copy every file into the target under a hidden temporary name and check its size. Any error
 *    removes the temporaries and leaves both directories as they were.
 * 2. Rename the temporaries into place (same volume, so each rename is atomic), then delete the
 *    sources. A failed delete only leaves a stale copy behind in the old directory.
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
    fs.mkdirSync(targetBackups, { recursive: true });

    type Staged = { source: string; temporary: string; name: string; kind: "save" | "backup" };
    const staged: Staged[] = [];
    try {
        for (const name of plan.files) {
            staged.push(stage(path.join(plan.from, name), plan.to, name, "save"));
        }
        for (const name of plan.backups) {
            staged.push(stage(path.join(sourceBackups, name), targetBackups, name, "backup"));
        }
    } catch (error) {
        for (const entry of staged) {
            fs.rmSync(entry.temporary, { force: true });
        }
        throw error;
    }

    const conflicts = new Set(plan.conflicts);
    for (const entry of staged) {
        if (entry.kind === "backup") {
            fs.renameSync(entry.temporary, uniquePath(targetBackups, entry.name));
            continue;
        }
        const target = path.join(plan.to, entry.name);
        const stem = path.basename(entry.name, SAVE_FILE_SUFFIX);
        if (conflicts.has(entry.name) && fs.existsSync(target)) {
            if (policy === "keepTarget") {
                fs.renameSync(entry.temporary, uniquePath(targetBackups, `${stem}-relocated-${stamp}${SAVE_FILE_SUFFIX}`));
                continue;
            }
            fs.renameSync(target, uniquePath(targetBackups, `${stem}-replaced-${stamp}${SAVE_FILE_SUFFIX}`));
        }
        fs.renameSync(entry.temporary, target);
    }

    for (const entry of staged) {
        try {
            fs.rmSync(entry.source, { force: true });
        } catch {
            // The copy is already in place; a stale source is harmless.
        }
    }
    try {
        fs.rmdirSync(sourceBackups);
    } catch {
        // Not empty (something else lives there) or never existed.
    }
    return { moved: plan.files.length, conflicts: plan.conflicts.length };

    function stage(source: string, directory: string, name: string, kind: Staged["kind"]): Staged {
        const temporary = path.join(directory, `.${name}.${crypto.randomBytes(4).toString("hex")}${TEMP_SUFFIX}`);
        fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
        const entry = { source, temporary, name, kind };
        if (fs.statSync(temporary).size !== fs.statSync(source).size) {
            fs.rmSync(temporary, { force: true });
            throw new Error(`Copy of ${name} is incomplete`);
        }
        return entry;
    }
}

/** Temporaries a crash left behind; removed on startup so they never look like saves. */
export function removeStaleTemporaries(savesDir: string): void {
    for (const directory of [savesDir, backupsDirFor(savesDir)]) {
        for (const name of listFiles(directory, true)) {
            if (name.startsWith(".") && name.endsWith(TEMP_SUFFIX)) {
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
