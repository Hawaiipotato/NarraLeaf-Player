/**
 * The contract between the launcher UI and whichever host renders it.
 *
 * The UI is shared by Electron, Android and iOS. Each host exposes the same {@link LauncherApi}
 * object to the page; only the transport underneath differs. Keeping this package free of Electron
 * and React types is what lets the mobile shells reuse it unchanged.
 */

import type { LibraryLayout } from "./layout.js";

export * from "./layout.js";

export const LAUNCHER_CHANNEL = {
    snapshot: "launcher:snapshot",
    installFromDialog: "launcher:installFromDialog",
    installPaths: "launcher:installPaths",
    removeGame: "launcher:removeGame",
    launchGame: "launcher:launchGame",
    setGameLaunchMode: "launcher:setGameLaunchMode",
    setSettings: "launcher:setSettings",
    setLayout: "launcher:setLayout",
    chooseSaveLocation: "launcher:chooseSaveLocation",
    resetSaveLocation: "launcher:resetSaveLocation",
    revealSaveLocation: "launcher:revealSaveLocation",
    listSaves: "launcher:listSaves",
    readSavePreview: "launcher:readSavePreview",
    deleteSave: "launcher:deleteSave",
    exportSave: "launcher:exportSave",
    importSave: "launcher:importSave",
    revealSave: "launcher:revealSave",
    revealGameFolder: "launcher:revealGameFolder",
    revealDataFolder: "launcher:revealDataFolder",
    openExternal: "launcher:openExternal",
    libraryChanged: "launcher:libraryChanged",
    gameStateChanged: "launcher:gameStateChanged",
    toast: "launcher:toast",
} as const;

export const GAME_CHANNEL = {
    boot: "game:boot",
    hostRequest: "game:hostRequest",
} as const;

/** How the player asked a game to start. `continue` is a context-menu action only. */
export type LaunchMode = "start" | "quickStart" | "continue";

/** What a game or the launcher can remember as the default action for a left click / tap. */
export type DefaultLaunchMode = "start" | "quickStart";

export type ThemePreference = "system" | "light" | "dark";

export type LauncherSettings = {
    defaultLaunchMode: DefaultLaunchMode;
    theme: ThemePreference;
    /** Whether medium and larger tiles turn over to show the last played time and line. */
    liveTiles: boolean;
};

export const DEFAULT_LAUNCHER_SETTINGS: LauncherSettings = {
    defaultLaunchMode: "start",
    theme: "system",
    liveTiles: true,
};

export type LauncherErrorCode =
    | "invalid_argument"
    | "not_found"
    | "conflict"
    | "io_error"
    | "unsupported"
    | "cancelled"
    | "denied"
    | "internal";

export type LauncherError = {
    code: LauncherErrorCode;
    message: string;
};

export type Result<T> =
    | { ok: true; value: T }
    | { ok: false; error: LauncherError };

export type LauncherPlatform = "windows" | "macos" | "linux" | "android" | "ios";

export type GameIconUrls = {
    tile?: string;
    wide?: string;
    large?: string;
};

/**
 * One installed game as the tile grid sees it.
 *
 * `iconUrls` are resolved by the host: the packaged icon when the manifest names one, otherwise
 * nothing and the tile draws from the title and `accentColor`. Paths never leave the host.
 */
export type LibraryGame = {
    gameId: string;
    title: string;
    author: string;
    version: string;
    hostApi: number;
    /** `#rrggbb`, or null when the manifest carries none. */
    accentColor: string | null;
    capabilities: {
        quickStart: boolean;
    };
    installedAt: string;
    /** Absolute directories, shown in the game-info sheet with a reveal action. */
    installDir: string;
    saveFilePath: string;
    /** ISO timestamp of the last launch, or null when the game has not run yet. */
    lastPlayedAt: string | null;
    launchCount: number;
    /** Per-game override; null means the global default applies. */
    launchModeOverride: DefaultLaunchMode | null;
    /** What this game resolves to after applying the override and the global default. */
    effectiveLaunchMode: DefaultLaunchMode;
    saveCount: number;
    latestSaveAt: string | null;
    latestSaveId: string | null;
    /**
     * The line on screen when the newest save was written, and who said it. Both come from the save
     * header (`line`, `speaker`), which only newer exports fill in; the live tile shows them.
     */
    latestLine: string | null;
    latestSpeaker: string | null;
    /**
     * The publisher key that signed the installed package, as a fingerprint a person can compare
     * with the one the publisher lists; null for an unsigned package.
     */
    signer: { fingerprint: string } | null;
    iconUrls: GameIconUrls;
};

/**
 * Where save files live. Desktop hosts let the player move it (to a synced folder, another drive);
 * mobile hosts keep it in the app sandbox and report `changeable: false`.
 */
export type SaveLocation = {
    /** The directory in use. */
    path: string;
    /** Where saves go when nothing is chosen; equal to `path` unless `custom`. */
    defaultPath: string;
    custom: boolean;
    /**
     * False when a chosen directory is missing (an unplugged drive). Games cannot launch then, and
     * the host does not recreate the directory, so saves never split between two places.
     */
    available: boolean;
    changeable: boolean;
};

export type SaveLocationChange = {
    path: string;
    /** Save files carried over from the previous location. */
    moved: number;
    /** Files that existed in both places; the losing copy of each went to the backups folder. */
    conflicts: number;
};

/**
 * What a host offers beyond the common API. The UI hides actions a host lacks by checking these,
 * never the platform name, so a new host only has to fill them in.
 */
export type LauncherFeatures = {
    /** The reveal actions (data folder, game folder, save file) open the system file manager. */
    revealInFileManager: boolean;
    /** Packages dropped on the window install, through `pathForFile` and `installPaths`. */
    dragAndDrop: boolean;
};

export type LauncherSnapshot = {
    appVersion: string;
    platform: LauncherPlatform;
    /** The directory holding games, saves and settings. Shown in Settings, not written to. */
    dataDir: string;
    savesDir: string;
    saveLocation: SaveLocation;
    gamesDir: string;
    portable: boolean;
    settings: LauncherSettings;
    games: LibraryGame[];
    /** Already normalized against `games`: every installed game appears exactly once. */
    layout: LibraryLayout;
    runningGameIds: string[];
    features: LauncherFeatures;
};

export type InstallAction = "installed" | "updated" | "reinstalled" | "unchanged";

export type InstallReport =
    | {
          ok: true;
          file: string;
          gameId: string;
          title: string;
          version: string;
          action: InstallAction;
      }
    | {
          ok: false;
          file: string;
          error: LauncherError;
      };

export type SaveCompatibilityStamp = {
    protocol: number;
    storyId: string;
    storyHash: string;
    gameVersion: string;
};

/**
 * One slot in the launcher's save manager.
 *
 * The game itself receives the full record through the Host API; this is the summary a list needs.
 * `capture` is fetched separately so opening a list with 20 autosaves does not move megabytes
 * through IPC.
 */
export type SaveSlotSummary = {
    id: string;
    createdAt: string;
    updatedAt: string;
    playtimeSeconds?: number;
    compatibility?: SaveCompatibilityStamp;
    line?: string;
    speaker?: string;
    /** `@autosave.N`, `@locale.restart`, or a plugin-reserved id. */
    reserved: boolean;
    autoSaveIndex: number | null;
};

export type GameRuntimeState = {
    gameId: string;
    running: boolean;
    windowId: number | null;
};

export type LauncherToast = {
    kind: "info" | "success" | "error";
    message: string;
};

export type LaunchRequest = {
    gameId: string;
    mode: LaunchMode;
    saveId?: string;
};

/** The object a host exposes as `window.launcher`. */
export interface LauncherApi {
    getSnapshot(): Promise<LauncherSnapshot>;
    installFromDialog(): Promise<InstallReport[]>;
    installPaths(paths: string[]): Promise<InstallReport[]>;
    removeGame(gameId: string): Promise<Result<{ removed: boolean; savesDeleted: boolean }>>;
    launchGame(request: LaunchRequest): Promise<Result<null>>;
    setGameLaunchMode(gameId: string, mode: DefaultLaunchMode | null): Promise<Result<null>>;
    setSettings(patch: Partial<LauncherSettings>): Promise<Result<LauncherSettings>>;
    /** Replaces the tile arrangement. The host normalizes it and returns what it stored. */
    setLayout(layout: LibraryLayout): Promise<Result<LibraryLayout>>;
    /** Asks for a folder, then moves every save file there. Null when the player cancels. */
    chooseSaveLocation(): Promise<Result<SaveLocationChange | null>>;
    /** Moves save files back to the default location. Null when the player cancels. */
    resetSaveLocation(): Promise<Result<SaveLocationChange | null>>;
    revealSaveLocation(): Promise<Result<null>>;
    listSaves(gameId: string): Promise<Result<SaveSlotSummary[]>>;
    readSavePreview(gameId: string, id: string): Promise<Result<string | null>>;
    deleteSave(gameId: string, id: string): Promise<Result<{ deleted: boolean }>>;
    exportSave(gameId: string): Promise<Result<{ path: string } | null>>;
    importSave(gameId: string): Promise<Result<{ imported: true; slotCount: number } | null>>;
    revealSave(gameId: string): Promise<Result<null>>;
    revealGameFolder(gameId: string): Promise<Result<null>>;
    revealDataFolder(): Promise<Result<null>>;
    openExternal(url: string): Promise<Result<null>>;
    /** Electron only; mobile hosts use their own picker and never need a dropped file's path. */
    pathForFile(file: unknown): string;
    onLibraryChanged(listener: () => void): () => void;
    onGameStateChanged(listener: (state: GameRuntimeState) => void): () => void;
    onToast(listener: (toast: LauncherToast) => void): () => void;
    /**
     * Mobile hosts with a system Back gesture. While enabled, Back is handed to the page through
     * `onBack` (to close the top sheet or page) instead of leaving the app. Absent on desktop.
     */
    setBackHandler?(enabled: boolean): void;
    onBack?(listener: () => void): () => void;
}

declare global {
    interface Window {
        launcher: LauncherApi;
    }
}
