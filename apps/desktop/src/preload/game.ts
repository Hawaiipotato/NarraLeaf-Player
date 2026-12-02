import { contextBridge, ipcRenderer } from "electron";
import type { PlayerHostResponse } from "@narraleaf/player-protocol";
import type { GameBootConfig, GameHostRequestPayload } from "../shared/game-boot";

/**
 * Injects Host API v1 into the game page before any of its scripts run.
 *
 * `sendSync` is deliberate: `player.js` reads `launchOptions` synchronously at startup. The answer
 * is keyed by which window sent it, so the page cannot claim to be another game.
 *
 * The channel names and global are repeated here rather than imported. The preload runs sandboxed,
 * where a `require` of another module is unavailable and a shared import would make the bundler
 * emit a chunk file this environment cannot load. They must match `GAME_CHANNEL` and
 * `PLAYER_HOST_GLOBAL`.
 */
const CHANNEL = {
    boot: "game:boot",
    hostRequest: "game:hostRequest",
} as const;
const HOST_GLOBAL = "__NL_PLAYER_HOST__";

const boot = ipcRenderer.sendSync(CHANNEL.boot) as GameBootConfig | null;

if (boot) {
    const bridge = {
        protocol: boot.protocol,
        capabilities: boot.capabilities,
        launchOptions: boot.launchOptions,
        request: async <T = unknown>(method: string, params?: unknown): Promise<PlayerHostResponse<T>> => {
            const payload: GameHostRequestPayload = { method, ...(params !== undefined ? { params } : {}) };
            try {
                return await ipcRenderer.invoke(CHANNEL.hostRequest, payload) as PlayerHostResponse<T>;
            } catch (error) {
                return {
                    ok: false,
                    error: {
                        code: "internal",
                        message: error instanceof Error ? error.message : "Host request failed",
                    },
                };
            }
        },
    };
    contextBridge.exposeInMainWorld(HOST_GLOBAL, bridge);
}
