import type {
    PlayerProgressExportRequest,
    PlayerProgressExportResult,
    PlayerProgressImportResult,
} from "./progress.js";

/**
 * The one object a host injects before the game's scripts run.
 *
 * Deliberately a single `request` entry point rather than one global per method: every host then
 * implements one message dispatcher, applies its origin check in one place, and a new method costs
 * the native side nothing. See `docs/spec/host-api-v1.md`.
 */
export interface PlayerHostBridge {
    readonly protocol: number;
    readonly capabilities: readonly string[];
    /** Available from the first frame; hosts inject it rather than answer a request at boot. */
    readonly launchOptions?: PlayerLaunchOptions;
    request<T = unknown>(method: string, params?: unknown): Promise<PlayerHostResponse<T>>;
}

export type PlayerHostErrorCode =
    | "unsupported"
    | "invalid_argument"
    | "not_found"
    | "conflict"
    | "denied"
    | "io_error"
    | "internal";

export type PlayerHostError = {
    code: PlayerHostErrorCode;
    message: string;
    data?: unknown;
};

export type PlayerHostResponse<T> =
    | { ok: true; result: T }
    | { ok: false; error: PlayerHostError };

export const PLAYER_HOST_METHOD = {
    hostInfo: "host.info",
    launchOptions: "launch.options",
    savesList: "saves.list",
    savesRead: "saves.read",
    savesWrite: "saves.write",
    savesGetOperation: "saves.getOperation",
    savesGetWriteStatus: "saves.getWriteStatus",
    savesCloseOperation: "saves.closeOperation",
    savesListPendingWrites: "saves.listPendingWrites",
    savesAcknowledgeWrite: "saves.acknowledgeWrite",
    savesDelete: "saves.delete",
    savesReadPreview: "saves.readPreview",
    persistenceGetAll: "persistence.getAll",
    persistenceGetValue: "persistence.getValue",
    persistenceSetValue: "persistence.setValue",
    persistenceRemoveValue: "persistence.removeValue",
    progressRead: "progress.read",
    progressWrite: "progress.write",
    windowGetFullscreen: "window.getFullscreen",
    windowSetFullscreen: "window.setFullscreen",
    windowGetScale: "window.getScale",
    windowSetScale: "window.setScale",
    appClose: "app.close",
    appRestart: "app.restart",
    logWrite: "log.write",
    screenshotSave: "screenshot.save",
} as const;

export type PlayerHostPlatform = "windows" | "macos" | "linux" | "android" | "ios";

export type PlayerHostInfo = {
    protocol: number;
    /** The Player build's own version, not the game's. */
    playerVersion: string;
    platform: PlayerHostPlatform;
    capabilities: string[];
};

export type PlayerLaunchMode = "start" | "quickStart" | "continue";

/**
 * How the launcher asked for this run.
 *
 * `quickStart` skips the entry surface and boots the story node the title screen points at.
 * `continue` additionally names the slot the launcher considers current; when it is absent the
 * runtime reads the most recently updated slot itself.
 */
export type PlayerLaunchOptions = {
    mode: PlayerLaunchMode;
    saveId?: string;
};

/** Mirrors Studio's `SaveCompatibilityStamp`; kept structurally compatible, not imported. */
export type PlayerSaveCompatibilityStamp = {
    protocol: number;
    storyId: string;
    storyHash: string;
    gameVersion: string;
};

export type PlayerSaveMetadata = {
    id: string;
    type: "save";
    createdAt: string;
    updatedAt: string;
    capture?: string;
    compatibility?: PlayerSaveCompatibilityStamp;
    playtimeSeconds?: number;
    user?: unknown;
};

export type PlayerSaveRecord = {
    version: 1;
    metadata: PlayerSaveMetadata;
    savedGame: unknown;
};

/**
 * One slot as a listing sees it.
 *
 * `line` and `speaker` are optional additions for the launcher's tile and save list. A game-side
 * save screen ignores them and reads the same values from `savedGame.meta`.
 */
export type PlayerSaveHeader = {
    id: string;
    createdAt: string;
    updatedAt: string;
    compatibility?: PlayerSaveCompatibilityStamp;
    playtimeSeconds?: number;
    line?: string;
    speaker?: string;
};

export type PlayerSaveOperation = {
    operationId: string;
    phase: "INTENT" | "WRITING" | "VERIFIED" | "PREPARED" | "UNKNOWN" | "SWITCHED" | "SYNCED"
        | "CHECKED" | "COMPLETE" | "RETAINED" | "ABORTED";
    current: "matches" | "absent" | "changed" | "unknown";
    refusal?: string;
};

/** Admission and finality only. First-write evidence stays in PlayerSaveOperation. */
export type PlayerSaveWriteStatus = {
    operationId: string;
    state: "unseen" | "pending" | "ended" | "closed";
};

/** A successful close must account for the ID, even when the write is still pending. */
export type PlayerKnownWriteStatus = {
    operationId: string;
    state: Exclude<PlayerSaveWriteStatus["state"], "unseen">;
};

/** An unacknowledged write in the calling game's installation. */
export type PlayerPendingWrite = PlayerKnownWriteStatus & {
    kind: "slot" | "persistence";
    /** Normalized slot ID or exact persistence key. */
    target: string;
};

export type PlayerSaveWriteInput = {
    operationId?: string;
    id: string;
    savedGame: unknown;
    capture?: string;
    metadata?: unknown;
    compatibility?: PlayerSaveCompatibilityStamp;
    playtimeSeconds?: number;
};

export type PlayerScreenshotResult = {
    outcome: "saved" | "failed" | "unsupported";
    path: string | null;
    error: string | null;
};

export type PlayerLogLevel = "info" | "warning" | "error";

/**
 * Method → params/result table.
 *
 * `params` of `undefined` means the method takes no argument; hosts still receive an empty object
 * over the wire, so a dispatcher can read `params ?? {}` without branching.
 */
export type PlayerHostMethodMap = {
    "host.info": { params: undefined; result: PlayerHostInfo };
    "launch.options": { params: undefined; result: PlayerLaunchOptions };
    "saves.list": { params: undefined; result: PlayerSaveHeader[] };
    "saves.read": { params: { id: string }; result: PlayerSaveRecord | null };
    "saves.getOperation": { params: { operationId: string }; result: PlayerSaveOperation | null };
    "saves.getWriteStatus": { params: { operationId: string }; result: PlayerSaveWriteStatus };
    "saves.closeOperation": { params: { operationId: string }; result: PlayerKnownWriteStatus };
    "saves.listPendingWrites": { params: Record<string, never>; result: PlayerPendingWrite[] };
    "saves.acknowledgeWrite": { params: { operationId: string }; result: null };
    "saves.write": { params: PlayerSaveWriteInput; result: { written: true } };
    "saves.delete": { params: { id: string }; result: { deleted: boolean } };
    "saves.readPreview": { params: { id: string }; result: string | null };
    "persistence.getAll": { params: undefined; result: Record<string, unknown> };
    "persistence.getValue": { params: { key: string }; result: unknown };
    "persistence.setValue": { params: { key: string; value: unknown; operationId?: string }; result: null };
    "persistence.removeValue": { params: { key: string }; result: null };
    "progress.read": { params: undefined; result: PlayerProgressImportResult };
    "progress.write": { params: PlayerProgressExportRequest; result: PlayerProgressExportResult };
    "window.getFullscreen": { params: undefined; result: boolean };
    "window.setFullscreen": { params: { fullscreen: boolean }; result: null };
    "window.getScale": { params: undefined; result: number };
    "window.setScale": { params: { scale: number }; result: null };
    "app.close": { params: undefined; result: null };
    "app.restart": { params: undefined; result: null };
    "log.write": { params: { level: PlayerLogLevel; message: string }; result: null };
    "screenshot.save": { params: undefined; result: PlayerScreenshotResult };
};

export type PlayerHostMethod = keyof PlayerHostMethodMap;
export type PlayerHostParams<M extends PlayerHostMethod> = PlayerHostMethodMap[M]["params"];
export type PlayerHostResult<M extends PlayerHostMethod> = PlayerHostMethodMap[M]["result"];
