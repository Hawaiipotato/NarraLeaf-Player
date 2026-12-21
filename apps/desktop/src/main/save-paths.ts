import fs from "node:fs";
import path from "node:path";

export const BACKUPS_DIR_NAME = "backups";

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
