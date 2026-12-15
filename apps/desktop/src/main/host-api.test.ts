import { describe, expect, it, vi } from "vitest";
import type { PlayerGameManifest } from "@narraleaf/player-protocol";
import type { PlayerPaths } from "./paths";
import type { SaveStoreRegistry } from "./save-store";
import type { ProgressStore } from "./progress-store";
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
    progressDir: "/tmp/nl/progress",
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
    const savesGet = vi.fn(() => store);
    const saves = { get: savesGet, assertInstalled: vi.fn() } as unknown as SaveStoreRegistry;
    const progress = {
        read: vi.fn(() => ({ outcome: "missing", document: null, error: null })),
        write: vi.fn(() => ({ outcome: "written", error: null })),
    } as unknown as ProgressStore;
    return {
        api: new HostApi({ paths, saves, progress, playerVersion: "0.1.0" }),
        store,
        savesGet,
        progress,
    };
}

const context: GameContext = {
    installation: "v1",
    gameId: manifest.gameId,
    manifest,
    installDir: "/tmp/nl/games/mewbaka__game/versions/1.0.0-test",
    launchOptions: { mode: "start" },
    window: null,
    booth: false,
    restart: () => undefined,
};

describe("Host API", () => {
    it("reports the protocol and capabilities", async () => {
        const { api } = makeApi();
        const response = await api.dispatch(context, "host.info", undefined);
        expect(response).toMatchObject({
            ok: true,
            result: {
                protocol: 1,
                playerVersion: "0.1.0",
                capabilities: expect.arrayContaining(["progress.transfer", "saves.getWriteStatus", "saves.closeOperation",
                    "saves.acknowledgeWrite", "saves.listPendingWrites"]),
            },
        });
    });

    it("reports quickStart only when the manifest allows it", async () => {
        const { api } = makeApi();
        const allowed = await api.dispatch(context, "host.info", undefined);
        expect(allowed).toMatchObject({
            ok: true,
            result: { capabilities: expect.arrayContaining(["launch.quickStart"]) },
        });

        const denied = await api.dispatch({
            ...context,
            manifest: { ...manifest, capabilities: { quickStart: false } },
        }, "host.info", undefined);
        expect(denied).toMatchObject({ ok: true });
        if (denied.ok) {
            expect((denied.result as { capabilities: string[] }).capabilities)
                .not.toContain("launch.quickStart");
        }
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

    it("routes progress through the per-game store", async () => {
        const { api, progress } = makeApi();
        const read = await api.dispatch(context, "progress.read", undefined);
        expect(read).toEqual({ ok: true, result: { outcome: "missing", document: null, error: null } });
        expect(progress.read).toHaveBeenCalledWith(context.installDir);

        const request = { storyId: "story-1", savedVariables: { points: 1 }, persistentVariables: {}, anchor: null, visitedSceneIds: [] };
        const write = await api.dispatch(context, "progress.write", request);
        expect(write).toEqual({ ok: true, result: { outcome: "written", error: null } });
        expect(progress.write).toHaveBeenCalledWith(context.installDir, request);
    });

    it("rejects a non-object progress request", async () => {
        const { api, progress } = makeApi();
        const response = await api.dispatch(context, "progress.write", ["nope"]);
        expect(response).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        expect(progress.write).not.toHaveBeenCalled();
    });

    it("ignores a gameId smuggled into the request and uses the sender's own store", async () => {
        const { api, savesGet, store } = makeApi();
        const forged = { gameId: "@other/game", id: "slot-1", savedGame: { state: 1 } };
        await api.dispatch(context, "saves.read", forged);
        await api.dispatch(context, "saves.write", forged);
        await api.dispatch(context, "persistence.getAll", { gameId: "@other/game" });
        expect(savesGet).toHaveBeenCalledTimes(3);
        for (const call of savesGet.mock.calls) {
            expect(call).toEqual([manifest.gameId]);
        }
        expect(store.write).toHaveBeenCalledWith(expect.not.objectContaining({ gameId: expect.anything() }));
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

    it("keeps a booth window fullscreen when the game asks to leave", async () => {
        const { api } = makeApi();
        const response = await api.dispatch(
            { ...context, booth: true },
            "window.setFullscreen",
            { fullscreen: false },
        );
        expect(response).toEqual({ ok: true, result: null });
    });
});
