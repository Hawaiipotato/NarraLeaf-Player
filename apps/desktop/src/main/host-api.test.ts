import { describe, expect, it, vi } from "vitest";
import type { PlayerGameManifest } from "@narraleaf/player-protocol";
import type { PlayerPaths } from "./paths";
import type { SaveStoreRegistry } from "./save-store";
import { HostApi, type GameContext } from "./host-api";

const manifest: PlayerGameManifest = {
    schemaVersion: 1,
    gameId: "@mewbaka/game",
    title: "Game",
    author: "Mewbaka",
    version: "1.0.0",
    hostApi: 1,
    capabilities: { quickStart: true },
    entry: "index.html",
};

const paths: PlayerPaths = {
    dataDir: "/tmp/nl",
    gamesDir: "/tmp/nl/games",
    savesDir: "/tmp/nl/saves",
    saveBackupsDir: "/tmp/nl/saves/backups",
    screenshotsDir: "/tmp/nl/screenshots",
    logsDir: "/tmp/nl/logs",
    settingsFile: "/tmp/nl/settings.json",
    libraryStateFile: "/tmp/nl/state.json",
    portable: false,
};

function makeApi() {
    const store = {
        listHeaders: vi.fn(() => []),
        read: vi.fn(() => null),
        write: vi.fn(),
        delete: vi.fn(() => true),
        readPreviewDataUrl: vi.fn(() => null),
        getAllPersistence: vi.fn(() => ({})),
        getPersistence: vi.fn(() => null),
        setPersistence: vi.fn(),
        removePersistence: vi.fn(),
    };
    const saves = { get: () => store } as unknown as SaveStoreRegistry;
    return {
        api: new HostApi({ paths, saves, playerVersion: "0.1.0" }),
        store,
    };
}

const context: GameContext = {
    gameId: manifest.gameId,
    manifest,
    launchOptions: { mode: "start" },
    window: null,
    restart: () => undefined,
};

describe("Host API", () => {
    it("reports the protocol and capabilities", async () => {
        const { api } = makeApi();
        const response = await api.dispatch(context, "host.info", undefined);
        expect(response).toMatchObject({
            ok: true,
            result: { protocol: 1, playerVersion: "0.1.0" },
        });
    });

    it("returns the launch options injected for this window", async () => {
        const { api } = makeApi();
        const response = await api.dispatch(context, "launch.options", undefined);
        expect(response).toEqual({ ok: true, result: { mode: "start" } });
    });

    it("rejects saves.write without a savedGame before touching the store", async () => {
        const { api, store } = makeApi();
        const response = await api.dispatch(context, "saves.write", { id: "slot-1" });
        expect(response).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        expect(store.write).not.toHaveBeenCalled();
    });

    it("passes saves.write through to the per-game store", async () => {
        const { api, store } = makeApi();
        const response = await api.dispatch(context, "saves.write", {
            id: "slot-1",
            savedGame: { state: 1 },
        });
        expect(response).toEqual({ ok: true, result: { written: true } });
        expect(store.write).toHaveBeenCalledWith({
            id: "slot-1",
            savedGame: { state: 1 },
            capture: undefined,
            metadata: undefined,
            compatibility: undefined,
            playtimeSeconds: undefined,
        });
    });

    it("maps persistence methods", async () => {
        const { api, store } = makeApi();
        const set = await api.dispatch(context, "persistence.setValue", { key: "k", value: 2 });
        expect(set).toEqual({ ok: true, result: null });
        expect(store.setPersistence).toHaveBeenCalledWith("k", 2);
        const get = await api.dispatch(context, "persistence.getValue", { key: "k" });
        expect(get).toEqual({ ok: true, result: null });
    });

    it("refuses unknown methods", async () => {
        const { api } = makeApi();
        const response = await api.dispatch(context, "wat.nope", {});
        expect(response).toMatchObject({ ok: false, error: { code: "unsupported" } });
    });

    it("reports a missing window instead of pretending fullscreen changed", async () => {
        const { api } = makeApi();
        const response = await api.dispatch(context, "window.setFullscreen", { fullscreen: true });
        expect(response).toMatchObject({ ok: false, error: { code: "not_found" } });
    });
});
