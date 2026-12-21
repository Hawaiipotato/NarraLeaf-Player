import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { reportRetention } from "./custody";
import { DirectoryLockedError, rmdirUnderCooperativeLock, withDirectoryLocks } from "./directory-lock";
import { captureFile, sameObject } from "./file-cleanup";
import { SettingsUnconfirmedError } from "./state";
import { backupIdentity, checkBackupDirectory, verifyBackup } from "./save-store";

/**
 * Stage saves and backups on the destination volume, verify confirmed conflicts, then publish.
 * After commit, archive the original inodes separately from the live files and managed backups.
 * The caller decides which conflicting save stays active. The other goes to backups/.
 */

export const SAVE_FILE_SUFFIX = ".nlsave";
export const BACKUPS_DIR_NAME = "backups";
const TEMP_SUFFIX = ".relocating";
type FileVersion = { identity: string; digest: string };

export type RelocationPlan = {
    from: string;
    to: string;
    /** Save file names in `from`, including games that are no longer installed. */
    files: string[];
    /** The subset of `files` that also exists in `to`. */
    conflicts: string[];
    /** Verified backup files in `from/backups`. */
    backups: { name: string; identity: string }[];
    sourceMissing: boolean;
    confirmed: ReadonlyMap<string, FileVersion>;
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
    try {
        return withDirectoryLocks([target], () => {
            const probe = path.join(target, `.nlplayer-probe-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
            let fd: number;
            try {
                fd = fs.openSync(probe, "wx");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Probe name occupied: ${probe}`);
                return "notWritable";
            }
            try {
                const owner = fs.fstatSync(fd, { bigint: true });
                captureFile(probe, slot => {
                    if (!sameObject(slot, owner) || fs.lstatSync(slot).size !== 0) throw new Error(`Probe changed: ${probe}`);
                }, { strictLinks: true });
                return null;
            } finally {
                fs.closeSync(fd);
            }
        });
    } catch (error) {
        if (error instanceof DirectoryLockedError) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "notWritable";
        throw error;
    }
}

export function listSaveFiles(directory: string): string[] {
    return (listFiles(directory) ?? []).filter(name => name.endsWith(SAVE_FILE_SUFFIX));
}

export function planRelocation(from: string, to: string): RelocationPlan {
    const confirmed = new Map<string, FileVersion>();
    if (sameDirectory(from, to)) {
        return { from, to, files: [], conflicts: [], backups: [], sourceMissing: false, confirmed };
    }
    const source = listFiles(from);
    const files = (source ?? []).filter(name => name.endsWith(SAVE_FILE_SUFFIX));
    const target = listFiles(to);
    if (!target) throw new Error(`Save destination is missing: ${to}`);
    const existing = new Set(target);
    const sourceBackups = backupsDirFor(from);
    const backups = checkBackupDirectory(sourceBackups)
        ? fs.readdirSync(sourceBackups).sort().map(name => ({
            name, identity: backupIdentity(path.join(sourceBackups, name)),
        }))
        : [];
    checkBackupDirectory(backupsDirFor(to));
    for (const name of files) {
        if (existing.has(name)) {
            confirmed.set(name, version(path.join(to, name)));
        }
    }
    return { from, to, files, conflicts: [...confirmed.keys()], backups, sourceMissing: !source, confirmed };
}

/** The identity survives a rename. The digest also detects in-place edits on coarse timestamp volumes. */
function version(file: string): FileVersion {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error(`Expected a regular file at ${file}`);
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(128 * 1024);
    const fd = fs.openSync(file, "r");
    try {
        const unchanged = (other: fs.BigIntStats) => other.dev === stat.dev && other.ino === stat.ino &&
            other.size === stat.size && other.mtimeNs === stat.mtimeNs && other.ctimeNs === stat.ctimeNs;
        let length: number;
        while ((length = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, length));
        if (!unchanged(fs.fstatSync(fd, { bigint: true })) || !unchanged(fs.lstatSync(file, { bigint: true }))) {
            throw new Error(`File changed while reading ${file}`);
        }
    } finally {
        fs.closeSync(fd);
    }
    return { identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`, digest: hash.digest("hex") };
}

function verify(file: string, expected: FileVersion): void {
    const actual = version(file);
    if (actual.identity !== expected.identity || actual.digest !== expected.digest) {
        throw new Error(`File changed during save relocation: ${file}`);
    }
}

function requireAbsent(file: string): void {
    if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error(`File appeared during save relocation: ${file}`);
}

export function relocateSaves(
    plan: RelocationPlan, policy: ConflictPolicy, stamp: string, persist?: (beforeCommit: () => void) => void,
): RelocationResult {
    const directories = [plan.from, plan.to].filter(directory => isDirectoryAvailable(directory));
    return withDirectoryLocks(directories, () => relocateSavesLocked(plan, policy, stamp, persist));
}

function relocateSavesLocked(
    plan: RelocationPlan, policy: ConflictPolicy, stamp: string, persist?: (beforeCommit: () => void) => void,
): RelocationResult {
    const sourceBackups = backupsDirFor(plan.from);
    const targetBackups = backupsDirFor(plan.to);
    function checkDirectories(emptied: boolean): void {
        if (sameDirectory(plan.from, plan.to)) return;
        const source = listFiles(plan.from);
        const files = (source ?? []).filter(name => name.endsWith(SAVE_FILE_SUFFIX));
        const backups = listFiles(sourceBackups) ?? [];
        const plannedBackups = plan.backups.map(entry => entry.name);
        if (emptied && (files.length || backups.length)) {
            const pending = [...files.map(name => path.join(plan.from, name)), ...backups.map(name => path.join(sourceBackups, name))];
            throw new Error(`Files left at the previous save location: ${pending.join(", ")}`);
        }
        if ((!source) !== plan.sourceMissing || (!emptied && (files.join("\0") !== plan.files.join("\0")
            || backups.join("\0") !== plannedBackups.join("\0")))) {
            throw new Error(`Save directory changed during relocation: ${plan.from}`);
        }
        if (!emptied) {
            for (const { name, identity } of plan.backups) verifyBackup(path.join(sourceBackups, name), identity);
        }
        if (!listFiles(plan.to)) throw new Error(`Save destination is missing: ${plan.to}`);
        listFiles(targetBackups);
    }
    checkDirectories(false);
    if (plan.files.length === 0 && plan.backups.length === 0) {
        persist?.(() => checkDirectories(true));
        checkDirectories(true);
        return { moved: 0, conflicts: 0 };
    }
    const targetBackupsExisted = !!fs.lstatSync(targetBackups, { throwIfNoEntry: false });
    fs.mkdirSync(targetBackups, { recursive: true });

    type Staged = { source: string; temporary: string; name: string; backup: boolean; original: FileVersion; copy: FileVersion };
    type Published = { from: string; to: string; expected: FileVersion } & (
        { source: Staged; recovery?: never } | { source?: never; recovery: { file: string; copy: FileVersion } }
    );
    const staged: Staged[] = [];
    const committed: Published[] = [];
    const temporaries = new Map<string, FileVersion>();
    const workspaces = new Map<string, string>();
    const archives = new Map<string, string>();
    const occupied = new Set<string>();
    const removed = new Map<Staged, string>();
    const rollbackErrors: string[] = [];
    const checks = new Map<Staged, Map<string, FileVersion>>();
    try {
        for (const name of plan.files) stage(plan.from, plan.to, name, false);
        for (const { name } of plan.backups) stage(sourceBackups, targetBackups, name, true);
        checkDirectories(false);
        for (const entry of staged) {
            const destinations = new Map<string, FileVersion>();
            checks.set(entry, destinations);
            const target = path.join(plan.to, entry.name);
            const stem = path.basename(entry.name, SAVE_FILE_SUFFIX);
            const conflict = entry.backup ? undefined : plan.confirmed.get(entry.name);
            let destination = entry.backup ? uniquePath(targetBackups, entry.name) : target;
            if (conflict !== undefined) {
                verify(target, conflict);
                if (policy === "keepTarget") {
                    destinations.set(target, conflict);
                    destination = uniquePath(targetBackups, `${stem}-relocated-${stamp}${SAVE_FILE_SUFFIX}`);
                } else {
                    const backup = uniquePath(targetBackups, `${stem}-replaced-${stamp}${SAVE_FILE_SUFFIX}`);
                    const recovery = recoveryCopy(target, conflict);
                    commit({ from: target, to: backup, expected: conflict, recovery });
                    destinations.set(backup, conflict);
                }
            }
            commit({ from: entry.temporary, to: destination, expected: entry.copy, source: entry });
            destinations.set(destination, entry.copy);
        }

        checkDirectories(false);
        for (const entry of staged) {
            for (const [file, expected] of checks.get(entry)!) verify(file, expected);
            removed.set(entry, withdraw(entry.source, entry.original));
        }
        checkCommit();
        persist?.(checkCommit);
    } catch (error) {
        for (const [entry, recovery] of removed) {
            try {
                linkExclusive(recovery, entry.source);
                removed.delete(entry);
            } catch (restoreError) {
                rollbackErrors.push(`Could not restore ${entry.source}: ${describeError(restoreError)}`);
            }
        }
        // Startup could select either directory. Keep published saves and recovery links intact.
        if (error instanceof SettingsUnconfirmedError) {
            throw new SettingsUnconfirmedError([
                error.message, `Check ${plan.from} and ${plan.to}`, ...temporaries.keys(), ...removed.values(), ...rollbackErrors,
            ].join("; "));
        }
        for (const entry of committed.reverse()) {
            try {
                if (entry.source) {
                    const recovery = removed.get(entry.source);
                    if (recovery) {
                        // Leave the published copy accessible if the original name was reclaimed.
                        retainRollback(recovery, entry.source.name, entry.source.backup ? "backups" : "saves");
                        continue;
                    }
                    retract(entry);
                } else {
                    requireAbsent(entry.from);
                    restore(withdraw(entry.to, entry.expected), entry.from);
                }
            } catch (rollbackError) {
                rollbackErrors.push(`Could not restore ${entry.from}: ${describeError(rollbackError)}`);
                if (!entry.source) {
                    // Check the backup again in case it changed during the attempted rollback.
                    try {
                        verify(entry.to, entry.expected);
                    } catch {
                        try {
                            restore(entry.recovery.file, entry.from);
                        } catch (restoreError) {
                            rollbackErrors.push(describeError(restoreError));
                        }
                    }
                } else {
                    try {
                        retract(entry);
                    } catch (removeError) {
                        rollbackErrors.push(`Could not remove ${entry.to}: ${describeError(removeError)}`);
                    }
                }
            }
        }
        cleanup(rollbackErrors);
        if (!targetBackupsExisted) {
            try {
                rmdirUnderCooperativeLock(targetBackups);
            } catch (removeError) {
                rollbackErrors.push(`Could not remove ${targetBackups}: ${describeError(removeError)}`);
            }
        }
        if (rollbackErrors.length > 0) {
            throw new AggregateError([error], `Save relocation failed: ${describeError(error)}; ${rollbackErrors.join("; ")}`);
        }
        throw error;
    }

    const cleanupErrors: string[] = [];
    // An old writer can still use the original inode, and the destination can disappear
    // even inside unlink. Keep an independent name for each original through and after cleanup.
    const retained = new Map<string, FileVersion>();
    for (const [entry, recovery] of removed) {
        retain(recovery, entry.name, entry.backup ? "backups" : "saves", entry.original, checks.get(entry)!);
    }
    for (const entry of committed) {
        if (!entry.source) {
            retain(entry.recovery.file, path.basename(entry.from), "replaced saves", entry.recovery.copy,
                new Map([[entry.to, entry.expected]]));
        }
    }
    cleanup(cleanupErrors);
    try {
        rmdirUnderCooperativeLock(sourceBackups);
    } catch {
        // An empty backups directory is optional.
    }
    // Settings are durable here. Report late changes with the active location and recovery paths.
    try {
        for (const [file, expected] of retained) verify(file, expected);
        for (const destinations of checks.values()) {
            for (const [file, expected] of destinations) verify(file, expected);
        }
        for (const [file, expected] of retained) verify(file, expected);
    } catch (error) {
        cleanupErrors.push(describeError(error));
    }
    try {
        checkDirectories(true);
    } catch (error) {
        cleanupErrors.push(describeError(error));
    }
    if (cleanupErrors.length) {
        if (retained.size) cleanupErrors.push(`Originals retained at ${[...retained.keys()].join(", ")}`);
        throw new Error(cleanupErrors.join("; "));
    }
    return { moved: plan.files.length, conflicts: plan.conflicts.length };

    function retain(
        file: string, name: string, kind: string, expected: FileVersion, destinations: Map<string, FileVersion>,
    ): void {
        temporaries.delete(file);
        try {
            verify(file, expected);
            const saved = archive(file, name, kind, expected, () => {
                for (const [destination, version] of destinations) verify(destination, version);
            });
            retained.set(saved, expected);
        } catch (error) {
            cleanupErrors.push(`Could not remove ${file}: ${describeError(error)}`);
        }
    }

    function archive(file: string, name: string, kind: string, expected: FileVersion, check?: () => void): string {
        function location(root: string): string {
            const prefix = path.join(root, `Recovered ${kind}-`);
            let directory = archives.get(prefix);
            if (!directory) {
                directory = fs.mkdtempSync(prefix);
                archives.set(prefix, directory);
            }
            return path.join(directory, `${name}.recovery`);
        }
        let saved = location(plan.to);
        try {
            fs.linkSync(file, saved);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP") throw error;
            // Preserve open writers on the original volume, with the same exclusive publication rule.
            saved = location(path.dirname(file));
            check?.();
            verify(file, expected);
            fs.linkSync(file, saved);
        }
        function removeSource(): void {
            captureFile(file, slot => {
                // A write through an old handle belongs in the archive. Drop the redundant
                // alias only while the archive still names that same original inode.
                const current = fs.lstatSync(slot, { bigint: true });
                if (!expected.identity.startsWith(`${current.dev}:${current.ino}:`) || !sameObject(saved, current)) {
                    throw new Error(`Archive changed. Check ${file} and ${saved}`);
                }
                check?.();
            });
            verify(saved, expected);
        }
        try {
            removeSource();
        } catch (error) {
            const errors = [describeError(error)];
            // Retry and compensation are tied to the original version, even if both names changed together.
            try {
                verify(file, expected);
                verify(saved, expected);
                check?.();
                try {
                    removeSource();
                    fs.linkSync(saved, file);
                } catch (retryError) {
                    errors.push(describeError(retryError));
                }
                verify(file, expected);
                verify(saved, expected);
                captureFile(saved, slot => {
                    verify(file, expected);
                    verify(slot, expected);
                });
                verify(file, expected);
            } catch (undoError) {
                errors.push(`Check ${file} and ${saved}: ${describeError(undoError)}`);
            }
            throw new Error(errors.join("; "));
        }
        occupied.add(path.dirname(saved));
        return saved;
    }

    function cleanup(errors: string[]): void {
        for (const directory of archives.values()) {
            if (occupied.has(directory)) continue;
            try {
                rmdirUnderCooperativeLock(directory);
            } catch (error) {
                errors.push(describeError(error));
            }
        }

        for (const [file, expected] of temporaries) {
            try {
                const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
                if (!stat) continue;
                function checkTemporary(candidate: string): void {
                    const current = fs.lstatSync(candidate, { bigint: true });
                    if (!current.isFile() || !expected.identity.startsWith(`${current.dev}:${current.ino}:`) ||
                        (current.nlink === 1n && version(candidate).digest !== expected.digest)) {
                        throw new Error(`Foreign file retained at ${file}`);
                    }
                }
                checkTemporary(file);
                captureFile(file, checkTemporary);
            } catch (error) {
                errors.push(`Could not remove ${file}: ${describeError(error)}`);
            }
        }
        for (const directory of workspaces.values()) {
            try {
                rmdirUnderCooperativeLock(directory);
            } catch (error) {
                errors.push(`Could not remove ${directory}: ${describeError(error)}`);
            }
        }
    }

    function checkCommit(): void {
        for (const [entry, recovery] of removed) verify(recovery, entry.original);
        for (const destinations of checks.values()) {
            for (const [file, expected] of destinations) verify(file, expected);
        }
        checkDirectories(true);
    }

    function retainRollback(file: string, name: string, kind: string): void {
        const expected = temporaries.get(file)!;
        temporaries.delete(file);
        try {
            verify(file, expected);
            const saved = archive(file, name, kind, expected);
            rollbackErrors.push(`Original retained at ${saved}`);
        } catch (error) {
            rollbackErrors.push(`Could not archive ${file}: ${describeError(error)}`);
        }
    }

    function retract(entry: Published): void {
        const held = withdraw(entry.to, entry.expected, true);
        // Writers may still hold the published inode after any rollback.
        const backup = path.dirname(entry.to) === targetBackups;
        retainRollback(held, path.basename(entry.to), backup ? "rolled back backups" : "rolled back saves");
    }

    function linkExclusive(held: string, file: string): void {
        try {
            fs.linkSync(held, file);
        } catch (error) {
            // A source volume can lack hard links even when the destination supports them.
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENOTSUP" && code !== "EPERM" && code !== "EXDEV") throw error;
            const original = temporaries.get(held)!;
            verify(held, original);
            copyExclusive(held, file, original);
            temporaries.delete(file);
            // The restored copy has a different inode from the one an existing writer holds.
            const backup = path.dirname(file) === sourceBackups || path.dirname(file) === targetBackups;
            retainRollback(held, path.basename(file), backup ? "restored backups" : "restored saves");
        }
    }

    function restore(held: string, file: string): void {
        try {
            linkExclusive(held, file);
        } catch (error) {
            temporaries.delete(held);
            throw new Error(`File retained at ${held}: ${describeError(error)}`);
        }
    }

    // Move a public name aside before deciding whether its actual contents may be discarded.
    // A writer can change or replace the file between the first check and the rename.
    function withdraw(file: string, expected: FileVersion, retracting = false): string {
        verify(file, expected);
        const held = path.join(path.dirname(file), `.${crypto.randomUUID()}.recovery`);
        try {
            captureFile(file, slot => verify(slot, expected), { destination: held });
        } catch (error) {
            if (!retracting || fs.lstatSync(file, { throwIfNoEntry: false }) || !fs.lstatSync(held, { throwIfNoEntry: false })) {
                throw new Error(`Check ${file} and ${held}: ${describeError(error)}`);
            }
            rollbackErrors.push(`Withdrawing ${file}: ${describeError(error)}`);
            verify(held, expected);
        }
        temporaries.set(held, expected);
        return held;
    }

    function commit(entry: Published): void {
        requireAbsent(entry.to);
        const held = entry.source ? entry.from : withdraw(entry.from, entry.expected);
        try {
            verify(held, entry.expected);
            // Publish on the staging volume. A racing destination makes link fail atomically.
            fs.linkSync(held, entry.to);
        } catch (error) {
            if (!entry.source) restore(held, entry.from);
            throw error;
        }
        committed.push(entry);
        verify(entry.to, entry.expected);
    }

    function recoveryCopy(source: string, original: FileVersion): { file: string; copy: FileVersion } {
        const file = path.join(path.dirname(source), `.${crypto.randomUUID()}.recovery`);
        return { file, copy: copyExclusive(source, file, original) };
    }

    function copyExclusive(source: string, temporary: string, original: FileVersion): FileVersion {
        const input = fs.openSync(source, "r");
        let identity: string;
        try {
            const buffer = Buffer.allocUnsafe(128 * 1024);
            const output = fs.openSync(temporary, "wx", fs.fstatSync(input).mode & 0o777);
            try {
                const written = crypto.createHash("sha256");
                let offset = 0n;
                let length = 0;
                try {
                    const owner = fs.fstatSync(output, { bigint: true });
                    identity = `${owner.dev}:${owner.ino}:`;
                    while ((length = fs.readSync(input, buffer)) > 0) {
                        const chunk = buffer.subarray(0, length);
                        fs.writeFileSync(output, chunk);
                        written.update(chunk);
                        offset += BigInt(length);
                        length = 0;
                    }
                } catch (error) {
                    // The handle still identifies our file if the first lookup failed or the name changed.
                    let current: fs.BigIntStats;
                    try {
                        current = fs.fstatSync(output, { bigint: true });
                    } catch (inspectError) {
                        throw new AggregateError([error, inspectError],
                            `${describeError(error)}; ${describeError(inspectError)}`);
                    }
                    identity = `${current.dev}:${current.ino}:`;
                    const partial = current.size - offset;
                    if (partial >= 0n && partial <= length) {
                        written.update(buffer.subarray(0, Number(partial)));
                        temporaries.set(temporary, { identity, digest: written.digest("hex") });
                    }
                    throw error;
                }
                temporaries.set(temporary, { identity, digest: original.digest });
            } finally {
                fs.closeSync(output);
            }
        } catch (error) {
            throw new Error(`Could not copy ${source} to ${temporary}: ${describeError(error)}`, { cause: error });
        } finally {
            fs.closeSync(input);
        }
        const copy = version(temporary);
        if (!copy.identity.startsWith(identity) || copy.digest !== original.digest) {
            throw new Error(`Copy of ${source} changed at ${temporary}`);
        }
        temporaries.set(temporary, copy);
        return copy;
    }

    function stage(sourceDir: string, directory: string, name: string, backup: boolean): void {
        const source = path.join(sourceDir, name);
        let workspace = workspaces.get(directory);
        if (!workspace) {
            workspace = fs.mkdtempSync(path.join(directory, ".relocation-"));
            workspaces.set(directory, workspace);
        }
        const temporary = path.join(workspace, `.${name}.${crypto.randomUUID()}${TEMP_SUFFIX}`);
        const original = version(source);
        const copy = copyExclusive(source, temporary, original);
        staged.push({ source, temporary, name, backup, original, copy });
    }
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Temporaries a crash left behind; removed on startup so they never look like saves. */
export function removeStaleTemporaries(savesDir: string): void {
    const backups = backupsDirFor(savesDir);
    // Lock each existing directory explicitly: another operation can target backups/ directly.
    const directories = [savesDir, backups].filter(directory => isDirectoryAvailable(directory));
    if (directories.length === 0) return;
    try {
        withDirectoryLocks(directories, () => removeStaleTemporariesLocked(savesDir));
    } catch (error) {
        if (!(error instanceof DirectoryLockedError)) {
            const code = (error as NodeJS.ErrnoException).code;
            if (!code || !["EACCES", "EPERM", "EROFS", "ENOENT"].includes(code)) throw error;
        }
        reportRetention(savesDir, String(error));
    }
}

function removeStaleTemporariesLocked(savesDir: string): void {
    for (const directory of [savesDir, backupsDirFor(savesDir)]) {
        let files;
        try {
            files = listFiles(directory, true);
        } catch {
            continue;
        }
        for (const name of files ?? []) {
            if ((name.startsWith(".") && name.endsWith(TEMP_SUFFIX))
                || (name.startsWith(".import-") && name.endsWith(".tmp"))) {
                const file = path.join(directory, name);
                const expected = version(file);
                captureFile(file, slot => verify(slot, expected), { restore: false });
            }
        }
    }
}

function listFiles(directory: string, includeHidden = false): string[] | undefined {
    try {
        return fs.readdirSync(directory, { withFileTypes: true })
            .filter(entry => entry.isFile() && (includeHidden || !entry.name.startsWith(".")))
            .map(entry => entry.name)
            .sort();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !fs.lstatSync(directory, { throwIfNoEntry: false })) {
            return undefined;
        }
        throw error;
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
