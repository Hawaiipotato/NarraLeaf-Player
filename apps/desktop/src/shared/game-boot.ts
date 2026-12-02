import type { PlayerLaunchOptions } from "@narraleaf/player-protocol";

/**
 * What the game preload asks main for over a synchronous IPC at preload time.
 *
 * It is synchronous because `player.js` reads `window.__NL_PLAYER_HOST__.launchOptions` on its first
 * line, before the page's own scripts run. The gameId is decided by which window sent the request,
 * never by this payload.
 */
export type GameBootConfig = {
    protocol: number;
    gameId: string;
    capabilities: string[];
    launchOptions: PlayerLaunchOptions;
};

export type GameHostRequestPayload = {
    method: string;
    params?: unknown;
};
