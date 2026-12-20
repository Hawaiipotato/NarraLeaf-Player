import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { DEFAULT_PLAYER_CLI_OPTIONS, resolvePlayerDataDir, type PlayerCliOptions } from "./cli-options";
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
let cliOptions: PlayerCliOptions = DEFAULT_PLAYER_CLI_OPTIONS;
let location: { dataDir: string; portableRoot: string | null } | null = null;

/** Call once from the main entry after parsing the command line. */
export function configurePlayerCli(options: PlayerCliOptions): void {
    cliOptions = options;
    cached = null;
    location = null;
}

/**
 * Point Electron's user and session data at the selected directory before the app is ready.
 *
 * This must run before `app.requestSingleInstanceLock()`: Electron derives the single-instance
 * identity from `userData`, so profiles, portable copies and throwaway data directories only stay
 * isolated when both Chromium and the lock see the same selected path.
 */
export function configurePlayerElectronPaths(): string {
    const selected = resolveLocation();
    fs.mkdirSync(selected.dataDir, { recursive: true });
    app.setPath("userData", selected.dataDir);
    app.setPath("sessionData", selected.dataDir);
    return selected.dataDir;
}

/**
 * Where this install keeps its data.
 *
 * Portable builds keep everything beside the executable: Windows' electron-builder portable
 * target sets `PORTABLE_EXECUTABLE_DIR`, and any platform can put a `portable` marker next to the
 * executable. `--portable` forces the same layout without the marker; `--data-dir` and `--profile`
 * pick a directory directly for a throwaway test session.
 */
export function getPlayerPaths(): PlayerPaths {
    if (cached) {
        return cached;
    }
    const { dataDir, portableRoot } = resolveLocation();
    if (cliOptions.clean) {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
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

function resolveLocation(): { dataDir: string; portableRoot: string | null } {
    if (location) {
        return location;
    }
    const portableRoot = findPortableRoot(cliOptions.portable);
    location = {
        dataDir: resolvePlayerDataDir(cliOptions, {
            userDataDir: app.getPath("userData"),
            portableRoot,
        }),
        portableRoot,
    };
    return location;
}

function findPortableRoot(force: boolean): string | null {
    const envDir = process.env.PORTABLE_EXECUTABLE_DIR;
    const folder = envDir || executableFolder();
    if (!force && !envDir && !fs.existsSync(path.join(folder, "portable"))) {
        return null;
    }
    return path.join(folder, "data");
}

/** The folder the running executable should treat as its own on every platform. */
function executableFolder(): string {
    const executable = app.getPath("exe");
    if (process.platform !== "darwin") {
        return path.dirname(executable);
    }
    // A mac app is `<parent>/NarraLeaf Player.app/Contents/MacOS/NarraLeaf Player`: the folder
    // holding the bundle is the one a portable copy can write beside.
    let candidate = path.dirname(executable);
    for (let depth = 0; depth < 5; depth += 1) {
        if (candidate.endsWith(".app")) {
            return path.dirname(candidate);
        }
        const next = path.dirname(candidate);
        if (next === candidate) {
            break;
        }
        candidate = next;
    }
    return path.dirname(executable);
}
