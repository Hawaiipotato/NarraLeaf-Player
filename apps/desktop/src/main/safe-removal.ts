import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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
    const held = path.join(directory, `.quarantine-${randomUUID()}${path.extname(file)}`);
    fs.renameSync(file, held);
    return { original: file, path: held, stat: fs.lstatSync(held, { bigint: true }) };
}

/**
 * Restore a quarantined file without overwriting a new object at its original name.
 * Linking first is atomic on filesystems that support it; if the original name is taken,
 * the quarantined file is left where it is and the caller can report it.
 */
export function restoreQuarantined(quarantined: QuarantinedFile): boolean {
    try {
        fs.linkSync(quarantined.path, quarantined.original);
    } catch {
        return false;
    }
    try {
        fs.unlinkSync(quarantined.path);
    } catch {
        // Both names now refer to the same object; keeping the extra link is safer than unlinking blind.
    }
    return true;
}
