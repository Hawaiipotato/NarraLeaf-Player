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
    setBoothSettings: "launcher:setBoothSettings",
    setBoothPin: "launcher:setBoothPin",
    startBooth: "launcher:startBooth",
    chooseSaveLocation: "launcher:chooseSaveLocation",
    resetSaveLocation: "launcher:resetSaveLocation",
    revealSaveLocation: "launcher:revealSaveLocation",
    reviewSaveLocation: "launcher:reviewSaveLocation",
    confirmSaveLocation: "launcher:confirmSaveLocation",
    cancelSaveLocation: "launcher:cancelSaveLocation",
    listSaves: "launcher:listSaves",
    readSavePreview: "launcher:readSavePreview",
    deleteSave: "launcher:deleteSave",
    exportSave: "launcher:exportSave",
    importSave: "launcher:importSave",
    revealSave: "launcher:revealSave",
    revealGameFolder: "launcher:revealGameFolder",
    revealDataFolder: "launcher:revealDataFolder",
    listGameVersions: "launcher:listGameVersions",
    activateGameVersion: "launcher:activateGameVersion",
    openExternal: "launcher:openExternal",
    libraryChanged: "launcher:libraryChanged",
    gameStateChanged: "launcher:gameStateChanged",
    toast: "launcher:toast",
} as const;

export const GAME_CHANNEL = {
    boot: "game:boot",
    hostRequest: "game:hostRequest",
    /** The game page's booth overlay is ready to receive its first state. */
    boothReady: "game:boothReady",
    /** Main sends the overlay the booth currently wants shown. */
    boothOverlay: "game:boothOverlay",
    /** The player interacted with the page; kept for idle timing and audio wake-up. */
    boothActivity: "game:boothActivity",
    /** The overlay's buttons and password field report here. */
    boothAction: "game:boothAction",
} as const;

/** How the player asked a game to start. `continue` uses the latest save from the menu or an explicitly selected slot. */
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

/**
 * How a booth session handles sound.
 *
 * A booth often sits in a hall where unattended audio is noise, so it can start silent and turn on
 * only once someone touches the machine, or stay silent for the whole session.
 */
export type BoothAudioSettings = {
    /** Start a booth session muted; the first input turns sound on. */
    muteUntilInput: boolean;
    /** Mute after an idle reset; the next input turns sound on. */
    muteAfterReset: boolean;
    /** Keep the game silent for the whole booth session. Overrides the other two. */
    alwaysMuted: boolean;
};

/**
 * Settings for showcase ("booth") mode: a fullscreen game for a convention stand.
 *
 * The exit password is kept separately by the host and never appears in this object, so settings
 * can travel through the launcher page without carrying a secret.
 */
export type BoothSettings = {
    /** Seconds without input before the reset warning appears. 0 turns the idle reset off. */
    idleTimeoutSeconds: number;
    /** Seconds the warning counts down, during which the reset can be cancelled. */
    warningSeconds: number;
    /**
     * Games a booth session rotates through, in order. Each idle reset moves to the next one;
     * an empty list keeps the game the session started with.
     */
    queue: string[];
    /** An idle reset deletes save slots and persistence. */
    clearSaves: boolean;
    /** An idle reset deletes the title's story progress document. */
    clearProgress: boolean;
    /** Keeps the display awake while the booth runs. */
    keepScreenAwake: boolean;
    /** Reopens the game when its renderer process stops. */
    restartOnCrash: boolean;
    audio: BoothAudioSettings;
};

export const BOOTH_LIMITS = {
    /** A manual value below half a minute is a mistake; 0 means off. */
    idleTimeoutSeconds: { min: 30, max: 3600 },
    warningSeconds: { min: 5, max: 120 },
    pinLength: { min: 4, max: 32 },
    /** A stand shows a handful of titles; a longer list is a mistake. */
    queueLength: { max: 32 },
} as const;

export const DEFAULT_BOOTH_SETTINGS: BoothSettings = {
    idleTimeoutSeconds: 300,
    warningSeconds: 30,
    queue: [],
    clearSaves: true,
    clearProgress: false,
    keepScreenAwake: true,
    restartOnCrash: true,
    audio: {
        muteUntilInput: false,
        muteAfterReset: true,
        alwaysMuted: false,
    },
};

/** What the launcher page may know about booth mode without learning the password. */
export type BoothSnapshot = {
    settings: BoothSettings;
    /** An exit password is set. Booth mode cannot start without one. */
    pinConfigured: boolean;
    active: boolean;
    gameId: string | null;
};

export type LauncherErrorCode =
    | "invalid_argument"
    | "not_found"
    | "conflict"
    | "busy"
    | "io_error"
    | "unsupported"
    | "cancelled"
    | "denied"
    | "internal";

export type SaveReason =
    | "save_recovery_required"
    | "save_owner_unknown"
    | "save_wrong_game"
    | "save_changed"
    | "save_cleanup_changed"
    | "save_choose_new"
    | "save_busy"
    | "save_corrupt"
    | "save_not_save"
    | "save_newer"
    | "save_version"
    | "save_read_failed"
    | "save_location_unavailable"
    | "save_move_failed"
    | "save_slot_missing"
    | "save_missing"
    | "save_import_atomic_create_unavailable"
    | "save_import_exclusive_replace_unavailable";

export type LauncherError = {
    code: LauncherErrorCode;
    message: string;
    reason?: SaveReason;
    details?: string[];
    evidence?: SaveEvidence;
    removed?: boolean;
    savesDeleted?: boolean;
    recovery?: SaveRecovery;
    /** A verified backup remains useful even when import fails. */
    backup?: SaveBackup;
    mainUnchanged?: boolean;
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
    /** Current inspection, when supplied by the snapshot owner. Counts alone cannot establish absence. */
    saveStatus?: SaveStatus;
    saveCount: number;
    /** A live save exists but cannot be read; the library must offer recovery instead of 0 saves. */
    saveHealth?: "ok" | "corrupt";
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
 * Optional host capabilities beyond the common API.
 */
export type LauncherFeatures = {
    /** The reveal actions (data folder, game folder, save file) open the system file manager. */
    revealInFileManager: boolean;
    /** Packages dropped on the window install, through `pathForFile` and `installPaths`. */
    dragAndDrop: boolean;
    /** Hosts that can run a fullscreen, password-locked booth session. */
    boothMode?: boolean;
    /** Whether import can switch the file, inspect a selection only, or has no picker. */
    saveImport?: "switch" | "check" | "unavailable";
    /** Hosts that keep earlier installed versions and can switch back to one. */
    versionRollback?: boolean;
};

export type LauncherSnapshot = {
    /** Startup history. Live notifications arrive through onToast. */
    saveRecoveryNotices?: LauncherToast[];
    appVersion: string;
    platform: LauncherPlatform;
    /** The directory holding games, saves and settings. Shown in Settings, not written to. */
    dataDir: string;
    savesDir: string;
    saveLocation: SaveLocation;
    gamesDir: string;
    portable: boolean;
    settings: LauncherSettings;
    /** Booth configuration and whether a session is running. Absent on hosts without booth mode. */
    booth?: BoothSnapshot;
    games: LibraryGame[];
    /** Already normalized against `games`: every installed game appears exactly once. */
    layout: LibraryLayout;
    runningGameIds: string[];
    /**
     * Host recovery messages that must be shown once after startup. Android uses this for a
     * damaged launcher-settings file preserved as `.corrupt-*`; desktop shows a native dialog.
     */
    notices?: LauncherNotice[];
    features: LauncherFeatures;
};

export type LauncherNotice = {
    kind: "info" | "warning" | "error";
    message: string;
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

export type SaveFileState = "absent" | "empty" | "persistence" | "slots" | "incomplete";

/** Counts refer only to rows actually examined. Capture problems can overlap any slot. */
export type SaveEvidence = {
    owner: string | null;
    issues: ("format" | "version" | "identity" | "metadata" | "structure" | "index" | "integrity" | "slots" | "persistence")[];
    readable: number;
    payloadOnly: number;
    damaged: number;
    captureIssues: number;
    validPersistence: number;
    invalidPersistence: number;
    slotsComplete: boolean;
    persistenceComplete: boolean;
};

export type SavePublicationPhase = "INTENT" | "WRITING" | "VERIFIED" | "PREPARED" | "UNKNOWN" | "SWITCHED"
    | "SYNCED" | "CHECKED" | "COMPLETE" | "RETAINED" | "ABORTED";

export type SaveObservation = {
    path: string;
    state: "companions" | "absent" | "incomplete" | "unconfirmed" | "matches" | "changed" | "unknown";
    evidence?: SaveEvidence;
};

/** One journal record. File observations are independent of its publication outcome. */
export type SaveRecoveryEntry = {
    gameId: string;
    operationId: string;
    requestId?: string;
    purpose: "FIRST" | "IMPORT" | "BACKUP" | "EXPORT";
    phase: SavePublicationPhase;
    recoveredFrom?: SavePublicationPhase;
    related?: string;
    refusal?: string;
    cleanupPending: boolean;
    target: SaveObservation;
    work: SaveObservation;
};

/** Diagnostics belong to the launcher. Paths identify files for review, not grants to modify them. */
export type SaveRecovery = {
    locationReview?: "settings" | "current" | "linked" | "both";
    gameId: string;
    operationId?: string;
    phase: "busy" | "unknown" | "switched" | "retained" | "verified";
    reason?: string;
    registryPath?: string;
    files: {
        role: "main" | "candidate" | "original" | "backup" | "export" | "temporary";
        path: string;
        state: SaveFileState | "unknown";
        evidence?: SaveEvidence;
        status?: "missing" | "unchecked" | "inspected";
        reason?: SaveReason;
        operationId?: string;
        phase?: "registered" | "writing" | "written" | "synced" | "checked";
        candidateId?: string;
        recordedPath?: string;
        companions?: string[];
        bytes?: number;
    }[];
};

/** The host keeps the binding, file identities and one-use decision. */
export type SaveLocationReview = {
    id: string;
    gameId: string;
    destination: string;
    files: {
        role: "main" | "backup" | "original";
        path: string;
        version: number;
        sha256: string;
        latest: string | null;
        evidence: SaveEvidence;
    }[];
};

export type SaveStatus = {
    fileState: SaveFileState | "unknown";
    evidence?: SaveEvidence;
    recovery?: SaveRecovery;
    /** Localized reasons for restrictions beyond the file and runtime state. */
    restrictions?: Partial<Record<"import" | "export" | "delete" | "continue", string>>;
};

export type SaveListResult =
    | ({ ok: true; value: SaveSlotSummary[] } & SaveStatus)
    | { ok: false; error: LauncherError };

export type SaveSnapshot = {
    /** Destination path, or the document display name on Android. */
    path: string;
    snapshotAt?: string;
    evidence?: SaveEvidence;
};

export type SaveBackup =
    | ({ state: "created" } & SaveSnapshot)
    | { state: "skipped" } // Verified absence of the main file.
    | { state: "failed" | "pending"; path?: string };

export type SaveExport = SaveSnapshot & { durability?: "confirmed" | "limited" };

/** Only a completed switch is an import. Unresolved operations use LauncherError.recovery. */
export type SaveImport = {
    imported: true;
    slotCount: number;
    backup?: SaveBackup;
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

/**
 * One extracted version of an installed game. Saves are shared by every version: only the
 * program files change when a version is activated.
 */
export type GameVersion = {
    installId: string;
    version: string;
    installedAt: string;
    active: boolean;
    signer: { fingerprint: string } | null;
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
    removeGame(gameId: string): Promise<Result<{ removed: boolean; savesDeleted: boolean; retained?: boolean }>>;
    launchGame(request: LaunchRequest): Promise<Result<null>>;
    setGameLaunchMode(gameId: string, mode: DefaultLaunchMode | null): Promise<Result<null>>;
    setSettings(patch: Partial<LauncherSettings>): Promise<Result<LauncherSettings>>;
    /** Replaces booth options. The exit password is set separately through `setBoothPin`. */
    setBoothSettings(patch: Partial<BoothSettings>): Promise<Result<BoothSettings>>;
    /** Sets a new exit password, or removes it with null. Refused while a booth session runs. */
    setBoothPin(pin: string | null): Promise<Result<{ configured: boolean }>>;
    /**
     * Starts a fullscreen booth session for one game. Requires an exit password. Refused while
     * another game runs.
     */
    startBooth(gameId: string): Promise<Result<null>>;
    /** Replaces the tile arrangement. The host normalizes it and returns what it stored. */
    setLayout(layout: LibraryLayout): Promise<Result<LibraryLayout>>;
    /** Asks for a folder, then moves every save file there. Null when the player cancels. */
    chooseSaveLocation(): Promise<Result<SaveLocationChange | null>>;
    /** Moves save files back to the default location. Null when the player cancels. */
    resetSaveLocation(): Promise<Result<SaveLocationChange | null>>;
    revealSaveLocation(): Promise<Result<null>>;
    listSaveRecovery?(gameId: string): Promise<Result<SaveRecoveryEntry[]>>;
    reviewSaveLocation?(gameId: string): Promise<Result<SaveLocationReview>>;
    confirmSaveLocation?(id: string): Promise<Result<null>>;
    cancelSaveLocation?(id: string): Promise<Result<null>>;
    listSaves(gameId: string): Promise<SaveListResult>;
    readSavePreview(gameId: string, id: string): Promise<Result<string | null>>;
    deleteSave(gameId: string, id: string): Promise<Result<{ deleted: boolean }>>;
    exportSave(gameId: string): Promise<Result<SaveExport | null>>;
    importSave(gameId: string): Promise<Result<SaveImport | null>>;
    revealSave(gameId: string): Promise<Result<null>>;
    revealGameFolder(gameId: string): Promise<Result<null>>;
    revealDataFolder(): Promise<Result<null>>;
    /** Earlier extracted versions, newest first. Present when `features.versionRollback` is set. */
    listGameVersions?(gameId: string): Promise<Result<GameVersion[]>>;
    /** Makes an extracted version live again. Refused while the game runs. */
    activateGameVersion?(gameId: string, installId: string): Promise<Result<{ version: string }>>;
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
