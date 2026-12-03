import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { resolveProgressDirectory } from "./progress-paths";

export const APP_DISPLAY_NAME = "NarraLeaf Player";

export type PlayerPaths = {
    /** Root for everything the Player writes, unless portable mode moved it. */
    dataDir: string;
    gamesDir: string;
    savesDir: string;
    saveBackupsDir: string;
    screenshotsDir: string;
    logsDir: string;
    /** Shared with Studio's desktop builds; see `ProgressStore`. */
    progressDir: string;
    settingsFile: string;
    libraryStateFile: string;
    portable: boolean;
};

let cached: PlayerPaths | null = null;

/**
 * Where this install keeps its data.
 *
 * Windows portable builds (an exe next to a file named `portable`, as electron-builder's portable
 * target produces) keep everything beside the executable. Everywhere else the platform's user data
 * directory is the only place a signed app bundle may write to.
 */
export function getPlayerPaths(): PlayerPaths {
    if (cached) {
        return cached;
    }
    const portableRoot = findPortableRoot();
    const dataDir = portableRoot ?? app.getPath("userData");
    const gamesDir = path.join(dataDir, "games");
    const savesDir = path.join(dataDir, "saves");
    cached = {
        dataDir,
        gamesDir,
        savesDir,
        saveBackupsDir: path.join(savesDir, "backups"),
        screenshotsDir: path.join(dataDir, "screenshots"),
        logsDir: path.join(dataDir, "logs"),
        progressDir: resolveProgressDirectory({
            platform: process.platform,
            appDataDir: app.getPath("appData"),
            homeDir: app.getPath("home"),
            ...(process.env.XDG_DATA_HOME ? { xdgDataHome: process.env.XDG_DATA_HOME } : {}),
        }),
        settingsFile: path.join(dataDir, "launcher-settings.json"),
        libraryStateFile: path.join(dataDir, "library-state.json"),
        portable: portableRoot !== null,
    };
    for (const directory of [
        cached.dataDir,
        cached.gamesDir,
        cached.savesDir,
        cached.saveBackupsDir,
        cached.screenshotsDir,
        cached.logsDir,
    ]) {
        fs.mkdirSync(directory, { recursive: true });
    }
    return cached;
}

function findPortableRoot(): string | null {
    if (process.platform !== "win32") {
        return null;
    }
    const executableDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath("exe"));
    if (!process.env.PORTABLE_EXECUTABLE_DIR && !fs.existsSync(path.join(executableDir, "portable"))) {
        return null;
    }
    return path.join(executableDir, "data");
}
