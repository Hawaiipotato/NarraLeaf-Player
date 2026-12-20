import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DIRECTORY_LOCK_FILE = ".nlplayer-lock";

type LockRecord = { pid: number; token: string; startedAt: number };
type ActiveLock = { canonical: string; lockFile: string; token: string };

const activeLocks: ActiveLock[] = [];

export class DirectoryLockedError extends Error {
    constructor(readonly directory: string, readonly lockFile: string, readonly owner?: Partial<LockRecord>) {
        const ownerText = owner?.pid ? `, held by pid ${owner.pid}` : "";
        super(`Another NarraLeaf operation is using ${directory} (lock ${lockFile}${ownerText}). ` +
            "If no NarraLeaf process is using it, remove the lock file and retry.");
        this.name = "DirectoryLockedError";
    }
}

function canonicalPath(target: string): string {
    let current = path.resolve(target);
    const tail: string[] = [];
    for (;;) {
        try {
            const real = fs.realpathSync.native(current);
            const result = tail.length ? path.join(real, ...tail.reverse()) : real;
            return process.platform === "win32" ? result.toLowerCase() : result;
        } catch {
            const parent = path.dirname(current);
            if (parent === current) {
                const resolved = path.resolve(target);
                return process.platform === "win32" ? resolved.toLowerCase() : resolved;
            }
            tail.push(path.basename(current));
            current = parent;
        }
    }
}

function isWithin(child: string, parent: string): boolean {
    const relative = path.relative(parent, child);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isCovered(target: string): boolean {
    const canonical = canonicalPath(target);
    return activeLocks.some(lock => isWithin(canonical, lock.canonical));
}

function readOwner(lockFile: string): Partial<LockRecord> | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8")) as unknown;
        if (parsed && typeof parsed === "object") return parsed as Partial<LockRecord>;
    } catch {
        // A corrupt or racing lock report is still an occupied lock.
    }
    return undefined;
}

function acquire(directory: string): ActiveLock {
    const lockFile = path.join(directory, DIRECTORY_LOCK_FILE);
    let fd: number;
    try {
        fd = fs.openSync(lockFile, "wx", 0o600);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new DirectoryLockedError(directory, lockFile, readOwner(lockFile));
        }
        throw error;
    }
    const token = randomUUID();
    const record: LockRecord = { pid: process.pid, token, startedAt: Date.now() };
    try {
        const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
        let offset = 0;
        while (offset < bytes.length) offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
    } catch (error) {
        try { fs.unlinkSync(lockFile); } catch { /* keep the original error */ }
        throw error;
    } finally {
        fs.closeSync(fd);
    }
    return { canonical: canonicalPath(directory), lockFile, token };
}

function release(lock: ActiveLock): void {
    try {
        const record = JSON.parse(fs.readFileSync(lock.lockFile, "utf8")) as Partial<LockRecord>;
        if (record.token !== lock.token) {
            console.error(`Directory lock token changed while held: ${lock.lockFile}`);
            return;
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Could not verify directory lock ${lock.lockFile}`, error);
        return;
    }
    try {
        removeUnderCooperativeLock(lock.lockFile);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Could not release directory lock ${lock.lockFile}`, error);
    }
}

/**
 * Serialize NarraLeaf filesystem transactions per directory across processes.
 *
 * This is a cooperative advisory lock. Every NarraLeaf writer that can modify the
 * same directory must acquire it before touching user-visible files. Every failure
 * to acquire a lock aborts the operation before any mutation; callers must retain
 * files rather than deleting them when the lock is unavailable.
 */
export function withDirectoryLocks<T>(directories: readonly string[], fn: () => T): T {
    const unique = new Map<string, string>();
    for (const directory of directories) {
        const resolved = path.resolve(directory);
        const canonical = canonicalPath(resolved);
        if (!unique.has(canonical)) unique.set(canonical, resolved);
    }
    const requests = [...unique.entries()].map(([canonical, directory]) => ({ canonical, directory }));
    // Locks are fail-fast rather than blocking, so acquiring an ancestor directory while holding
    // a child cannot deadlock: any competing process attempting the reverse order fails cleanly
    // and releases its locks. A request already covered by an ancestor stays reentrant.
    const missing = requests.filter(request => !activeLocks.some(lock => isWithin(request.canonical, lock.canonical)));
    if (missing.length === 0) return fn();
    missing.sort((a, b) => a.canonical.localeCompare(b.canonical));
    const acquired: ActiveLock[] = [];
    try {
        for (const request of missing) acquired.push(acquire(request.directory));
        activeLocks.push(...acquired);
        try {
            return fn();
        } finally {
            for (const lock of acquired.reverse()) {
                try {
                    release(lock);
                } finally {
                    const index = activeLocks.lastIndexOf(lock);
                    if (index >= 0) activeLocks.splice(index, 1);
                }
            }
        }
    } finally {
        for (const lock of acquired) {
            if (!activeLocks.includes(lock)) release(lock);
        }
    }
}

function assertCovered(target: string): void {
    if (!isCovered(target)) throw new Error(`Path is not covered by an active directory lock: ${target}`);
}

/** Central sink for destructive file removal inside a locked transaction. */
export function removeUnderCooperativeLock(file: string): void {
    assertCovered(path.dirname(path.resolve(file)));
    fs.unlinkSync(file);
}

/** Central sink for destructive directory removal inside a locked transaction. */
export function rmdirUnderCooperativeLock(directory: string): void {
    assertCovered(path.dirname(path.resolve(directory)));
    fs.rmdirSync(directory);
}

export function isUnderCooperativeLock(target: string): boolean {
    return isCovered(target);
}
