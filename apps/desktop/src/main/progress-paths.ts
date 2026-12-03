import path from "node:path";
import { PLAYER_PROGRESS_DIRECTORY_SEGMENTS } from "@narraleaf/player-protocol";

/**
 * The directory a title's progress document lives in.
 *
 * Deliberately not under the Player's own `userData` directory: a demo and its full game have
 * different gameIds and therefore different Player data, while the progress file is the one thing
 * they are meant to share. The rules match Studio's `gameProgressFile.ts`, so a title that has
 * been built both ways reads and writes the same file.
 */

export type ProgressPathEnvironment = {
    platform: NodeJS.Platform;
    /** Electron's `app.getPath("appData")`: `%APPDATA%` or `~/Library/Application Support`. */
    appDataDir: string;
    homeDir: string;
    /** `process.env.XDG_DATA_HOME`, unresolved; ignored when relative. */
    xdgDataHome?: string;
};

export function resolveProgressDirectory(env: ProgressPathEnvironment): string {
    const root = env.platform === "linux" ? linuxDataRoot(env) : env.appDataDir;
    return path.join(root, ...PLAYER_PROGRESS_DIRECTORY_SEGMENTS);
}

function linuxDataRoot(env: ProgressPathEnvironment): string {
    const configured = env.xdgDataHome?.trim();
    return configured && path.isAbsolute(configured)
        ? configured
        : path.join(env.homeDir, ".local", "share");
}
