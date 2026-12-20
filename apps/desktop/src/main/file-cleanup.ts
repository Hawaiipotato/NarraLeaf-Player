import fs from "node:fs";
import path from "node:path";
import { closeCustody, createCustody, custodyName, recordScratch, rememberForNotice, reportRetention } from "./custody";
import { removeUnderCooperativeLock, withDirectoryLocks } from "./directory-lock";
import { quarantineFile, restoreQuarantined, sameFileVersion, type QuarantinedFile } from "./safe-removal";

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function inspect(file: string): fs.BigIntStats | undefined {
    return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

export function sameObject(file: string, expected: fs.BigIntStats): boolean {
    const actual = inspect(file);
    return !!actual?.isFile() && actual.dev === expected.dev && actual.ino === expected.ino;
}

function requireObject(file: string, expected: fs.BigIntStats): void {
    if (!sameObject(file, expected)) throw new Error(`File changed at ${file}`);
}

/** A retained entry must stay at its current name across cleanup retries. */
export class RetainedFileError extends Error {}

/**
 * The object at `slot` carries a link this operation did not make.
 *
 * A writer that hard-linked one of our names is the first step of the swap that loses data: once
 * their link exists, the name we are about to remove may no longer be ours. Nothing can tell a
 * swapped link from our own afterwards, so the operation stops here and leaves the object in place.
 */
export class OutsideLinkError extends Error {}

function rescueLastLink(fd: number, directory: string): string | undefined {
    if (fs.fstatSync(fd, { bigint: true }).nlink !== 0n) return undefined;
    const rescued = custodyName(directory, ".retained");
    fs.writeFileSync(rescued, fs.readFileSync(fd), { flag: "wx", mode: 0o600 });
    return rescued;
}

// Keep a reader until the last link has gone. A writer may still have the inode open.
// With `strictLinks` the object must carry exactly the names this capture made: an operation that
// owns every name of its object (the settings publish) asks for it, one that also links the object
// elsewhere (a save relocation) does not.
//
// Callers must hold the cooperating directory lock (or run inside captureFile/releaseLinked).
// Quarantining first moves the known name out of reach; verification and the final unlink both
// happen under that lock, while identity mismatches and restore failures retain every object.
function release(slot: string, guard: () => void, check: () => void, expectedLinks?: number): void {
    const fd = fs.openSync(slot, "r");
    try {
        const before = fs.fstatSync(fd, { bigint: true });
        check();
        guard();
        const current = inspect(slot);
        if (!current || !sameFileVersion(current, before)) throw new Error(`File changed at ${slot}`);
        if (expectedLinks !== undefined && (before.nlink !== BigInt(expectedLinks) || current.nlink !== before.nlink)) {
            throw new OutsideLinkError(`Outside link to ${slot}: ${before.nlink} links, this operation made ${expectedLinks}`);
        }
        let quarantined: QuarantinedFile;
        try {
            // Rename first so a writer replacing the known name is quarantined and inspected,
            // never passed to unlink under the name we checked earlier.
            quarantined = quarantineFile(slot);
        } catch (error) {
            const rescued = rescueLastLink(fd, path.dirname(slot));
            if (rescued) throw new RetainedFileError(`${describe(error)}; recovered data at ${rescued}`);
            throw error;
        }
        if (!sameFileVersion(quarantined.stat, before)) {
            const rescued = rescueLastLink(fd, path.dirname(slot));
            throw new RetainedFileError(`File changed at ${slot}${rescued ? `; recovered data at ${rescued}` : ""}; retained at ${quarantined.path}`);
        }
        if (expectedLinks !== undefined && quarantined.stat.nlink !== before.nlink) {
            throw new OutsideLinkError(`Outside link to ${slot}: ${quarantined.stat.nlink} links, this operation made ${expectedLinks}; retained at ${quarantined.path}`);
        }
        let failure: unknown;
        let restoreFailure: string | undefined;
        try {
            removeUnderCooperativeLock(quarantined.path);
        } catch (error) {
            failure = error;
            if (inspect(quarantined.path)) {
                try {
                    if (!restoreQuarantined(quarantined)) {
                        restoreFailure = `original name ${slot} is occupied; retained at ${quarantined.path}`;
                    }
                } catch (restoreError) {
                    restoreFailure = `restore failed: ${describe(restoreError)}; retained at ${quarantined.path}`;
                }
            }
        }
        if (restoreFailure) throw new RetainedFileError(`${describe(failure)}; ${restoreFailure}`);
        const after = fs.fstatSync(fd, { bigint: true });
        if (after.nlink === 0n && (before.nlink > 1n || after.size !== before.size || after.mtimeNs !== before.mtimeNs)) {
            const rescued = custodyName(path.dirname(slot), ".retained");
            fs.writeFileSync(rescued, fs.readFileSync(fd), { flag: "wx", mode: 0o600 });
            throw new Error(`File changed during cleanup. Recovered data at ${rescued}`);
        }
        if (failure) throw failure;
        guard();
        if (inspect(slot) || after.nlink !== before.nlink - 1n) {
            if (after.nlink === before.nlink && inspect(quarantined.path)) {
                try {
                    if (!restoreQuarantined(quarantined)) throw new Error(`original name ${slot} is occupied`);
                } catch (restoreError) {
                    throw new RetainedFileError(`Unexpected removal at ${slot}; ${describe(restoreError)}; retained at ${quarantined.path}`);
                }
            }
            throw new Error(`Unexpected removal at ${slot}`);
        }
    } finally {
        fs.closeSync(fd);
    }
}

/** Release a private name only while its published peer still holds the same file. */
export function releaseLinked(file: string, peer: string, check: () => void): void {
    withDirectoryLocks([path.dirname(file), path.dirname(peer)], () => {
        const owner = fs.lstatSync(file, { bigint: true });
        release(file, () => requireObject(peer, owner), () => {
            requireObject(file, owner);
            check();
        }, 2);
    });
}

type CaptureOptions = {
    destination?: string;
    restore?: boolean;
    // A verified scratch file can be released independently of a new occupant of its old name.
    releaseOnReclaim?: boolean;
    // A settings rollback can prove that a captured file is disposable even if
    // publication or release failed. Other captures restore the entry on failure.
    verifyDisposable?: (slot: string) => void;
    // The directory this operation keeps its internal names in. One is made when none is given.
    custody?: string;
    // The caller owns every name of the object, so a link it did not make means an outside writer.
    strictLinks?: boolean;
};

/** Take the current entry off a shared name, then decide what to keep using the captured object.
 * Shared destinations, including rollback, are published exclusively. Only a fresh reservation
 * inside the per-operation directory is replaced. Restrict enumeration while it is in use.
 * The transaction runs under the cooperative directory lock; destructive removals go through
 * removeUnderCooperativeLock. Processes that ignore the lock are outside that guarantee.
 */
export function captureFile(file: string, check: (slot: string) => void, options: CaptureOptions = {}): void {
    const directories = [path.dirname(file)];
    if (options.custody) directories.push(path.dirname(options.custody));
    withDirectoryLocks(directories, () => captureFileLocked(file, check, options));
}

function captureFileLocked(file: string, check: (slot: string) => void, options: CaptureOptions): void {
    const ownsDirectory = options.custody === undefined;
    const directory = options.custody ?? createCustody(path.dirname(file), `capture ${path.basename(file)}`);
    const suffix = options.destination?.endsWith(".recovery") ? ".recovery" : ".held";
    const slot = custodyName(directory, suffix);
    const errors: string[] = [];
    const workspace = fs.lstatSync(directory, { bigint: true });
    const strict = options.strictLinks === true;
    let moved = false;
    let retention: typeof OutsideLinkError | typeof RetainedFileError | undefined;
    // Declared out here so the recovery path can tell whether a published link still exists.
    let published: string | undefined;
    function requireDirectory(checkMode = true): void {
        const current = fs.lstatSync(directory, { bigint: true });
        if (!current.isDirectory() || current.dev !== workspace.dev || current.ino !== workspace.ino ||
            (checkMode && process.platform !== "win32" && (current.mode & 0o777n) !== 0o300n)) {
            throw new Error(`Cleanup directory changed at ${directory}`);
        }
    }
    try {
        const source = fs.lstatSync(file, { bigint: true });
        requireDirectory();
        const reservation = fs.openSync(slot, "wx+", 0o600);
        try {
            const empty = fs.fstatSync(reservation, { bigint: true });
            try {
                requireDirectory();
                const entry = inspect(file);
                if (!entry || entry.dev !== source.dev || entry.ino !== source.ino) throw new Error(`File changed at ${file}`);
                if (strict && entry.nlink !== 1n) throw new OutsideLinkError(`Outside link to ${file}`);
                requireObject(slot, empty);
                const reserved = inspect(slot);
                if (empty.size !== 0n || reserved?.size !== 0n || reserved.nlink !== 1n) throw new Error(`Reservation changed at ${slot}`);
                fs.renameSync(file, slot);
                moved = !sameObject(slot, empty);
                if (!moved) throw new Error(`Could not move ${file}`);
                const replaced = fs.fstatSync(reservation, { bigint: true });
                if (replaced.size && replaced.nlink === 0n) {
                    const rescued = custodyName(directory, ".retained");
                    fs.writeFileSync(rescued, fs.readFileSync(reservation), { flag: "wx", mode: 0o600 });
                    throw new Error(`Reservation was written. Recovered data at ${rescued}`);
                }
                requireDirectory();
            } catch (error) {
                errors.push(describe(error));
                if (sameObject(slot, empty)) {
                    release(slot, requireDirectory, () => {
                        requireObject(slot, empty);
                        if (inspect(slot)?.size !== 0n) throw new Error(`Reservation changed at ${slot}`);
                    }, 1);
                } else {
                    // The slot no longer holds the reservation, so the rename took effect even
                    // though it reported an error. Whether the shared name has been claimed again
                    // since says nothing about that, and the entry still has to be accounted for.
                    moved = true;
                }
                throw error;
            }
        } finally {
            fs.closeSync(reservation);
        }
        const captured = fs.lstatSync(slot, { bigint: true });
        if (!captured.isFile()) throw new Error(`Expected a regular file at ${slot}`);
        rememberForNotice(slot, captured, "file");
        const target = options.destination;
        const verifyDisposable = target ? options.verifyDisposable : undefined;
        if (target) {
            check(slot);
            requireObject(slot, captured);
            if (strict && inspect(slot)?.nlink !== 1n) throw new OutsideLinkError(`Outside link to ${slot}`);
            try {
                fs.linkSync(slot, target);
                published = target;
                rememberForNotice(target, captured, "linkSource");
            } catch (error) {
                errors.push(describe(error));
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                    rememberForNotice(target, captured, "linkSource");
                    if (sameObject(target, captured)) published = target;
                }
                if (!verifyDisposable) throw error;
            }
        }
        if (verifyDisposable && published && strict) {
            // A replacement of the private peer after linking belongs where it was found.
            if (!sameObject(slot, captured)) throw new OutsideLinkError(`Private peer replaced at ${slot}`);
            verifyDisposable(slot);
            if (sameObject(published, captured)) recordScratch(published, captured);
            else {
                errors.push(`File changed at ${published}`);
                published = undefined;
            }
        }
        release(slot, requireDirectory, () => {
            requireObject(slot, captured);
            check(slot);
            if (published) {
                try {
                    requireObject(published, captured);
                } catch (error) {
                    if (!verifyDisposable) throw error;
                    errors.push(describe(error));
                    published = undefined;
                }
            }
            if (verifyDisposable) {
                if (!published) verifyDisposable(slot);
            } else if (!options.releaseOnReclaim && inspect(file)) {
                throw new Error(`File appeared at ${file}`);
            }
        }, strict ? (published ? 2 : 1) : undefined);
        if (published) requireObject(published, captured);
        if (inspect(file)) throw new Error(`File appeared at ${file}`);
    } catch (error) {
        if (!errors.includes(describe(error))) errors.push(describe(error));
        if (error instanceof OutsideLinkError) {
            retention = OutsideLinkError;
        } else {
            try {
                const remaining = inspect(slot);
                let disposable = false;
                const verify = options.verifyDisposable;
                if (moved && remaining?.isFile() && verify) {
                    requireDirectory();
                    try {
                        verify(slot);
                        disposable = true;
                    } catch (verificationError) {
                        const detail = describe(verificationError);
                        if (!errors.includes(detail)) errors.push(detail);
                        // Restoring an edited pair would unlink its published name. Keep both
                        // names in place, including when the old temporary name is free.
                        if (strict && published) retention = RetainedFileError;
                    }
                    // Reconcile the private entry before restoring any shared name. A
                    // blocked release must leave its location available for recovery.
                    if (disposable) release(slot, requireDirectory, () => verify(slot), strict ? (published ? 2 : 1) : undefined);
                }
                if (!retention && !disposable && moved && remaining?.isFile() && options.restore !== false && !inspect(file)) {
                    requireDirectory();
                    const peer = strict && published && sameObject(published, remaining) ? published : undefined;
                    requireObject(slot, remaining);
                    if (strict && inspect(slot)?.nlink !== (peer ? 2n : 1n)) {
                        throw new OutsideLinkError(`Outside link to ${slot}`);
                    }
                    fs.linkSync(slot, file);
                    release(slot, requireDirectory, () => {
                        requireObject(slot, remaining);
                        requireObject(file, remaining);
                        if (peer) requireObject(peer, remaining);
                    }, strict ? (peer ? 3 : 2) : undefined);
                    if (peer) releaseLinked(peer, file, () => {
                        requireDirectory();
                        requireObject(peer, remaining);
                    });
                }
            } catch (restoreError) {
                if (restoreError instanceof OutsideLinkError) retention = OutsideLinkError;
                errors.push(describe(restoreError));
            }
        }
    } finally {
        try {
            requireDirectory(false);
        } catch (error) {
            errors.push(`Check ${slot} in ${directory}: ${describe(error)}`);
        }
        if (ownsDirectory) {
            const reason = errors.join("; ") || `Cleaning ${file}`;
            const detail = closeCustody(directory, reason);
            if (detail) errors.push(detail);
            if (errors.length && moved && fs.existsSync(file)) errors.push(reportRetention(file, reason));
        }
    }
    if (errors.length) {
        const ErrorType = retention ?? Error;
        throw new ErrorType(`Cleaning ${file}: ${errors.join("; ")}`);
    }
}
