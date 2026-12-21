import fs from "node:fs";
import path from "node:path";
import type { BrowserWindow } from "electron";
import {
    PLAYER_CAPABILITY,
    PLAYER_HOST_API_VERSION,
    PLAYER_HOST_METHOD,
    type PlayerGameManifest,
    type PlayerHostError,
    type PlayerHostMethod,
    type PlayerHostResponse,
    type PlayerLaunchOptions,
} from "@narraleaf/player-protocol";
import type { PlayerPaths } from "./paths";
import { gameStorageKey } from "./library";
import { requireOperationId, StaleInstallationError } from "./save-requests";
import { storeError } from "./save-errors";
import { SaveInputError } from "./save-format";
import { SaveStoreError, type SaveStoreRegistry } from "./save-store";
import type { ProgressStore } from "./progress-store";

/**
 * The Host API v1 dispatcher for one running game.
 *
 * The caller (main/index) has already established which game the request came from by looking at
 * the sender's origin; this layer never reads a gameId from the request. Every method validates its
 * own parameters because the game is external input, not because the package is trusted.
 */

export type GameContext = {
    installation: string;
    gameId: string;
    manifest: PlayerGameManifest;
    /** The running version's directory; the progress key is read from its `pack.json`. */
    installDir: string;
    launchOptions: PlayerLaunchOptions;
    window: BrowserWindow | null;
    /** Booth windows are always fullscreen; the game cannot leave it. */
    booth: boolean;
    restart(): void;
};

export class HostApi {
    constructor(
        private readonly options: {
            paths: PlayerPaths;
            saves: SaveStoreRegistry;
            progress: ProgressStore;
            playerVersion: string;
        },
    ) {}

    capabilitiesFor(manifest: PlayerGameManifest): string[] {
        const capabilities = new Set<string>([
            PLAYER_CAPABILITY.saveFile,
            PLAYER_CAPABILITY.saveCapture,
            PLAYER_HOST_METHOD.savesGetWriteStatus,
            PLAYER_HOST_METHOD.savesCloseOperation,
            PLAYER_HOST_METHOD.savesListPendingWrites,
            PLAYER_HOST_METHOD.savesAcknowledgeWrite,
            PLAYER_CAPABILITY.persistence,
            PLAYER_CAPABILITY.fullscreen,
            PLAYER_CAPABILITY.windowScale,
            PLAYER_CAPABILITY.screenshot,
            PLAYER_CAPABILITY.progress,
        ]);
        if (manifest.capabilities.quickStart === true) {
            capabilities.add(PLAYER_CAPABILITY.quickStart);
        }
        return [...capabilities];
    }

    /**
     * Capabilities available to one game.
     *
     * `launch.quickStart` is reported only when the manifest allows it: the launcher greys the
     * action out for a package that opted out, and `host.info` must not contradict that. Keeping
     * this on the same path as the preload-injected list means the two can never drift.
     */
    hostInfo(manifest: PlayerGameManifest) {
        return {
            protocol: PLAYER_HOST_API_VERSION,
            playerVersion: this.options.playerVersion,
            platform: hostPlatform(),
            capabilities: this.capabilitiesFor(manifest),
        };
    }

    async dispatch(
        context: GameContext,
        method: unknown,
        params: unknown,
    ): Promise<PlayerHostResponse<unknown>> {
        try {
            if (typeof method !== "string" || method.length === 0) {
                return fail("invalid_argument", "Method name is required");
            }
            return await this.run(context, method as PlayerHostMethod, params);
        } catch (error) {
            return fail(...toHostError(error));
        }
    }

    private async run(
        context: GameContext,
        method: PlayerHostMethod,
        params: unknown,
    ): Promise<PlayerHostResponse<unknown>> {
        const saves = this.options.saves;
        const store = () => {
            saves.assertInstalled(context);
            return saves.get(context.gameId);
        };
        switch (method) {
            case PLAYER_HOST_METHOD.hostInfo:
                return ok(this.hostInfo(context.manifest));
            case PLAYER_HOST_METHOD.launchOptions:
                return ok(context.launchOptions);
            case PLAYER_HOST_METHOD.savesGetOperation:
            case PLAYER_HOST_METHOD.savesGetWriteStatus:
            case PLAYER_HOST_METHOD.savesCloseOperation:
            case PLAYER_HOST_METHOD.savesAcknowledgeWrite:
            case PLAYER_HOST_METHOD.savesListPendingWrites: {
                const record = requireObject(params);
                const listing = method === PLAYER_HOST_METHOD.savesListPendingWrites;
                if (method !== PLAYER_HOST_METHOD.savesGetOperation && (Object.keys(record).length !== (listing ? 0 : 1)
                    || (!listing && !Object.hasOwn(record, "operationId")))) {
                    return fail("invalid_argument", "Invalid parameters");
                }
                const id = listing ? "" : requireOperationId(record.operationId);
                try {
                    switch (method) {
                        case PLAYER_HOST_METHOD.savesGetOperation: return ok(saves.getOperation(context, id));
                        case PLAYER_HOST_METHOD.savesGetWriteStatus: return ok(saves.getWriteStatus(context, id));
                        case PLAYER_HOST_METHOD.savesCloseOperation: return ok(saves.closeOperation(context, id));
                        case PLAYER_HOST_METHOD.savesAcknowledgeWrite: return ok(saves.acknowledgeWrite(context, id));
                        case PLAYER_HOST_METHOD.savesListPendingWrites: return ok(saves.listPendingWrites(context));
                    }
                } catch (error) {
                    if (error instanceof StaleInstallationError || error instanceof SaveStoreError) throw error;
                    if ((error as NodeJS.ErrnoException)?.code) throw storeError(error);
                    return fail("internal", "Write reconciliation failed");
                }
            }
            case PLAYER_HOST_METHOD.savesList:
                return ok(store().listHeaders());
            case PLAYER_HOST_METHOD.savesRead: {
                const { id } = requireObject(params);
                return ok(store().read(requireString(id, "id")));
            }
            case PLAYER_HOST_METHOD.savesWrite: {
                const record = requireObject(params);
                if (!("savedGame" in record) || record.savedGame === undefined) {
                    return fail("invalid_argument", "savedGame is required");
                }
                const input = {
                    id: record.id,
                    savedGame: record.savedGame,
                    capture: record.capture,
                    metadata: record.metadata,
                    compatibility: record.compatibility,
                    playtimeSeconds: record.playtimeSeconds,
                };
                if ("operationId" in record) store().write(input, requireOperationId(record.operationId));
                else store().write(input);
                return ok({ written: true });
            }
            case PLAYER_HOST_METHOD.savesDelete: {
                const { id } = requireObject(params);
                return ok({ deleted: store().delete(requireString(id, "id")) });
            }
            case PLAYER_HOST_METHOD.savesReadPreview: {
                const { id } = requireObject(params);
                return ok(store().readPreviewDataUrl(requireString(id, "id")));
            }
            case PLAYER_HOST_METHOD.persistenceGetAll:
                return ok(store().getAllPersistence());
            case PLAYER_HOST_METHOD.persistenceGetValue: {
                const { key } = requireObject(params);
                return ok(store().getPersistence(requireString(key, "key")));
            }
            case PLAYER_HOST_METHOD.persistenceSetValue: {
                const record = requireObject(params);
                const key = requireString(record.key, "key");
                if (!("value" in record)) {
                    return fail("invalid_argument", "value is required");
                }
                if ("operationId" in record) store().setPersistence(key, record.value, requireOperationId(record.operationId));
                else store().setPersistence(key, record.value);
                return ok(null);
            }
            case PLAYER_HOST_METHOD.persistenceRemoveValue: {
                const { key } = requireObject(params);
                store().removePersistence(requireString(key, "key"));
                return ok(null);
            }
            case PLAYER_HOST_METHOD.progressRead:
                return ok(this.options.progress.read(context.installDir));
            case PLAYER_HOST_METHOD.progressWrite:
                return ok(this.options.progress.write(context.installDir, requireObject(params)));
            case PLAYER_HOST_METHOD.windowGetFullscreen:
                return ok(this.requireWindow(context).isFullScreen());
            case PLAYER_HOST_METHOD.windowSetFullscreen: {
                const { fullscreen } = requireObject(params);
                if (typeof fullscreen !== "boolean") {
                    return fail("invalid_argument", "fullscreen must be a boolean");
                }
                // A booth session is always fullscreen, like the mobile hosts. Accepting the call
                // but keeping the window as it is lets a game's display option run harmlessly.
                if (context.booth && !fullscreen) {
                    return ok(null);
                }
                const window = this.requireWindow(context);
                window.setFullScreen(fullscreen);
                return ok(null);
            }
            case PLAYER_HOST_METHOD.windowGetScale:
                return ok(this.requireWindow(context).webContents.getZoomFactor());
            case PLAYER_HOST_METHOD.windowSetScale: {
                const { scale } = requireObject(params);
                if (typeof scale !== "number" || !Number.isFinite(scale) || scale < 0.5 || scale > 3) {
                    return fail("invalid_argument", "scale must be between 0.5 and 3");
                }
                this.requireWindow(context).webContents.setZoomFactor(scale);
                return ok(null);
            }
            case PLAYER_HOST_METHOD.appClose: {
                const window = context.window;
                if (!window || window.isDestroyed()) {
                    return fail("not_found", "The game window is gone");
                }
                setImmediate(() => window.close());
                return ok(null);
            }
            case PLAYER_HOST_METHOD.appRestart:
                setImmediate(() => context.restart());
                return ok(null);
            case PLAYER_HOST_METHOD.logWrite:
                this.writeLog(context.gameId, params);
                return ok(null);
            case PLAYER_HOST_METHOD.screenshotSave:
                return await this.captureScreenshot(context);
            default:
                return fail("unsupported", `Unknown method: ${String(method)}`);
        }
    }

    private requireWindow(context: GameContext): BrowserWindow {
        if (!context.window || context.window.isDestroyed()) {
            throw new HostMethodError("not_found", "The game window is gone");
        }
        return context.window;
    }

    private writeLog(gameId: string, params: unknown): void {
        const record = requireObject(params);
        const level = record.level;
        const message = record.message;
        if (level !== "info" && level !== "warning" && level !== "error") {
            throw new HostMethodError("invalid_argument", "level must be info, warning or error");
        }
        if (typeof message !== "string" || message.length === 0 || message.length > 10_000) {
            throw new HostMethodError("invalid_argument", "message must be a non-empty string");
        }
        const file = path.join(this.options.paths.logsDir, `${gameStorageKey(gameId)}.log`);
        const line = `${new Date().toISOString()} [${level}] ${message}\n`;
        try {
            if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) {
                fs.renameSync(file, `${file}.1`);
            }
            fs.appendFileSync(file, line, "utf-8");
        } catch {
            // Logging is best effort; a full disk must not fail the game's Log node.
        }
    }

    private async captureScreenshot(context: GameContext): Promise<PlayerHostResponse<unknown>> {
        const window = this.requireWindow(context);
        try {
            const image = await window.webContents.capturePage();
            const directory = path.join(this.options.paths.screenshotsDir, gameStorageKey(context.gameId));
            fs.mkdirSync(directory, { recursive: true });
            const file = path.join(directory, `${timestampForFileName()}.png`);
            fs.writeFileSync(file, image.toPNG());
            return ok({ outcome: "saved", path: file, error: null });
        } catch (error) {
            return ok({
                outcome: "failed",
                path: null,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
}

class HostMethodError extends Error {
    constructor(readonly code: PlayerHostError["code"], message: string) {
        super(message);
        this.name = "HostMethodError";
    }
}

function ok<T>(result: T): PlayerHostResponse<T> {
    return { ok: true, result };
}

function fail(code: PlayerHostError["code"], message: string): PlayerHostResponse<never> {
    return { ok: false, error: { code, message } };
}

function toHostError(error: unknown): [PlayerHostError["code"], string] {
    if (error instanceof StaleInstallationError) return ["denied", "Game installation changed"];
    if (error instanceof HostMethodError) {
        return [error.code, error.message];
    }
    if (error instanceof SaveInputError) {
        return ["invalid_argument", error.message];
    }
    if (error instanceof SaveStoreError) {
        if (error.code === "unsupported") {
            return ["unsupported", error.message];
        }
        if (error.code === "conflict" || error.code === "busy") {
            return ["conflict", error.message];
        }
        return ["io_error", error.message];
    }
    return ["internal", error instanceof Error ? error.message : "Unknown error"];
}

function requireObject(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new HostMethodError("invalid_argument", "Parameters must be an object");
    }
    return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new HostMethodError("invalid_argument", `${field} must be a non-empty string`);
    }
    return value;
}

function hostPlatform(): "windows" | "macos" | "linux" {
    if (process.platform === "win32") {
        return "windows";
    }
    if (process.platform === "darwin") {
        return "macos";
    }
    return "linux";
}

function timestampForFileName(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
}
