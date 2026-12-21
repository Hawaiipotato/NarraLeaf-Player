import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeUnderCooperativeLock, withDirectoryLocks } from "./directory-lock";

export type QuarantinedFile = {
    original: string;
    path: string;
    stat: fs.BigIntStats;
};

export function sameFileVersion(actual: fs.BigIntStats, expected: fs.BigIntStats): boolean {
    return actual.isFile() && expected.isFile() &&
        actual.dev === expected.dev && actual.ino === expected.ino &&
        actual.size === expected.size && actual.mtimeNs === expected.mtimeNs && actual.mode === expected.mode;
}

/**
 * Move a known name to a fresh, unpredictable sibling before a destructive operation.
 * Keep the original suffix so diagnostics and failure injection can identify the phase.
 */
export function quarantineFile(file: string, directory = path.dirname(file)): QuarantinedFile {
    return withDirectoryLocks([directory], () => {
        const held = path.join(directory, `.quarantine-${randomUUID()}${path.extname(file)}`);
        fs.renameSync(file, held);
        return { original: file, path: held, stat: fs.lstatSync(held, { bigint: true }) };
    });
}

/**
 * Restore a quarantined file without overwriting a new object at its original name.
 * Linking first is atomic on filesystems that support it; only an occupied original name
 * returns false. A failed cleanup of the quarantine link throws so callers report retention.
 */
export function restoreQuarantined(quarantined: QuarantinedFile): boolean {
    return withDirectoryLocks([path.dirname(quarantined.original), path.dirname(quarantined.path)], () => {
        try {
            fs.linkSync(quarantined.path, quarantined.original);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
            throw error;
        }
        try {
            removeUnderCooperativeLock(quarantined.path);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`Restored ${quarantined.original} but kept ${quarantined.path}: ${detail}`, { cause: error });
        }
        return true;
    });
}
