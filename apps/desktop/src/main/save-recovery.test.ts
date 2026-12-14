import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LauncherApi } from "@narraleaf/player-launcher-protocol";
import { dialog } from "electron";
import { AppController } from "./app-controller";
import { initMainI18n, t } from "./i18n";
import { registerIpc } from "./index";
import { SaveStoreRegistry } from "./save-store";
import "../preload/launcher";

// Exercise the actual preload methods, registered handlers and controller with a cloned IPC result.
const ipc = vi.hoisted(() => ({
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    api: null as LauncherApi | null,
}));
vi.mock("electron", () => ({
    app: { getPath: () => os.tmpdir(), setName: vi.fn(), requestSingleInstanceLock: () => false,
        quit: vi.fn(), setAppUserModelId: vi.fn() },
    BrowserWindow: class {
        webContents = { id: 23, on: vi.fn(), setWindowOpenHandler: vi.fn() };
        setMenu = vi.fn();
        once = vi.fn();
        on = vi.fn();
        loadURL = vi.fn();
    },
    protocol: { registerSchemesAsPrivileged: vi.fn() },
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    ipcMain: { on: vi.fn(), handle: (key: string, fn: (...args: unknown[]) => unknown) => ipc.handlers.set(key, fn) },
    ipcRenderer: { invoke: async (key: string, ...args: unknown[]) => structuredClone(await ipc.handlers.get(key)!({}, ...args)) },
    contextBridge: { exposeInMainWorld: (_: string, api: LauncherApi) => { ipc.api = api; } },
}));

const gameId = "@studio/story";
const game = { gameId, manifest: { title: "Story", hostApi: 1, capabilities: {} }, current: { installedAt: "v1" } };
let root: string;
let main: string;
let selected: string;
let registry: SaveStoreRegistry;
let api: LauncherApi;
let controller: AppController;
const recordLaunch = vi.fn();
const mount = vi.fn();

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-recovery-"));
    const saves = path.join(root, "saves");
    fs.mkdirSync(saves);
    registry = new SaveStoreRegistry(saves, "test", path.join(root, "private"));
    const store = registry.get(gameId);
    for (let i = 0; i < 3; i++) {
        store.write({ id: `slot-${i}`, savedGame: { meta: { lastSentence: "Hello" } }, capture: null,
            metadata: null, compatibility: undefined, playtimeSeconds: undefined });
    }
    store.setPersistence("progress", 1);
    store.setPersistence("seen", true);
    store.close();
    main = store.filePath;
    selected = path.join(root, "selected.nlsave");
    fs.copyFileSync(main, selected);
    controller = Object.assign(Object.create(AppController.prototype), {
        hostApi: { capabilitiesFor: () => ({}) },
        library: { get: () => game, list: () => [game], iconFile: () => null }, libraryState: { get: () => ({}), recordLaunch },
        settingsStore: { get: () => ({ defaultLaunchMode: "start" }), getBoothSettings: () => ({}),
            hasBoothPin: () => false, getSavesDirectory: () => null },
        currentLayout: () => ({}), saves: registry, paths: { savesDir: saves }, running: new Map(),
        runningByWebContents: new Map(), notifyGameState: vi.fn(), server: { mount, urlFor: () => "about:blank" },
        isLauncherSender: () => true, notifyLibraryChanged: vi.fn(),
    });
    registerIpc(controller);
    api = ipc.api!;
});

afterEach(() => {
    initMainI18n(["en"]);
    registry.closeAll();
    ipc.handlers.clear();
    vi.clearAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

async function launchFailure(reason: string) {
    const result = await api.launchGame({ gameId, mode: "start" });
    expect(result).toMatchObject({ ok: false, error: { reason, message: expect.stringContaining(main) } });
    if (result.ok) throw new Error("Expected a blocked launch");
    expect(await api.launchGame({ gameId, mode: "continue" })).toEqual(result);
    expect(recordLaunch).not.toHaveBeenCalled();
    expect(mount).not.toHaveBeenCalled();
    return result.error;
}

it("delivers the same recovery group through start, continue, list, location change and game summary", async () => {
    const previous = main + ".old-1";
    fs.copyFileSync(main, previous);
    const error = await launchFailure("save_recovery_required");
    const evidence = { owner: gameId, readable: 3, validPersistence: 2, slotsComplete: true, persistenceComplete: true };
    const recovery = { gameId, phase: "retained", reason: "save_recovery_required", files: [
        { path: main, state: "slots", role: "main", evidence },
        { path: previous, state: "slots", role: "original", evidence },
    ] };
    expect(error).toMatchObject({ code: "conflict", recovery });
    expect(await api.listSaves(gameId)).toEqual({ ok: false, error });
    expect(await api.resetSaveLocation()).toMatchObject({ ok: false, error: { recovery } });
    expect(await api.getSnapshot()).toMatchObject({ features: { saveImport: "check" }, games: [
        { saveFilePath: main, saveStatus: { recovery, fileState: "slots" } },
    ] });
});

it.each([
    ["DROP TABLE meta", "save_owner_unknown", null],
    ["UPDATE meta SET value='@studio/another' WHERE key='gameId'", "save_wrong_game", "@studio/another"],
] as const)("preserves ownership and counts for %s", async (sql, reason, owner) => {
    new Database(main).exec(sql).close();
    const bytes = fs.readFileSync(main);
    const error = await launchFailure(reason);
    const evidence = { owner, readable: 3, validPersistence: 2, issues: expect.arrayContaining(["identity"]) };
    const recovery = { gameId, reason, files: [{ path: main, role: "main", state: "incomplete", evidence }] };
    expect(error).toMatchObject({ evidence, recovery });
    if (!owner) expect(error.message).not.toMatch(/another game|different game/i);
    const listing = await api.listSaves(gameId);
    expect(listing).toMatchObject({ ok: true, value: [], fileState: "incomplete", evidence, recovery });
    if (!listing.ok) throw new Error("Expected diagnostic listing");
    const { ok, value, ...status } = listing;
    expect(await api.getSnapshot()).toMatchObject({ games: [{ saveCount: 0, latestSaveId: null, saveStatus: status }] });
    const out = path.join(root, "out.nlsave");
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: out });
    expect(await api.exportSave(gameId)).toMatchObject({ ok: false, error: { reason, recovery } });
    expect(fs.existsSync(out)).toBe(false);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [selected] });
    expect(await api.importSave(gameId)).toMatchObject({ ok: false, error: { reason, recovery } });
    expect(fs.readFileSync(main)).toEqual(bytes);
    const external = path.join(root, "external.nlsave");
    fs.renameSync(main, external);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [external] });
    expect(await api.importSave(gameId)).toMatchObject({ ok: false, error: { reason, evidence,
        recovery: { gameId, reason, files: [{ role: "original", path: external, evidence }] } } });
    expect(fs.existsSync(main)).toBe(false);
});

it("keeps companion paths without opening the SQLite group", async () => {
    fs.writeFileSync(main + "-journal", "pending");
    const error = await launchFailure("save_recovery_required");
    expect(error).toMatchObject({ recovery: { files: [{ path: main, state: "unknown", companions: [main + "-journal"] }] } });
    expect(fs.readFileSync(main + "-journal", "utf8")).toBe("pending");
});

it("distinguishes an unreadable database from an uncertain owner", async () => {
    fs.writeFileSync(main, "damaged");
    const error = await launchFailure("save_corrupt");
    expect(await api.listSaves(gameId)).toEqual({ ok: false, error });
});

it("reports a busy file without retrying the inspection during serialization", async () => {
    const db = new Database(main);
    try {
        db.exec("BEGIN EXCLUSIVE");
        expect(await api.launchGame({ gameId, mode: "start" })).toMatchObject({ ok: false, error: {
            code: "busy", reason: "save_busy", recovery: { phase: "busy", files: [{ path: main, state: "unknown" }] },
        } });
    } finally { db.close(); }
});

it.each(["zh-CN", "en", "ja"])("distinguishes a missing target from an empty save list in %s", async tag => {
    initMainI18n([tag]);
    const missing = t("saves.recovery.slotMissing");
    const empty = t("errors.noSaves");
    expect(missing).not.toBe(empty);
    const expectMissing = async (saveId: string) => {
        const result = await api.launchGame({ gameId, mode: "continue", saveId });
        expect(result).toMatchObject({ ok: false, error: {
            code: "io_error", reason: "save_slot_missing", message: `${missing}\n${main}`, details: [main],
            recovery: { gameId, reason: "save_slot_missing", files: [{ path: main, role: "main" }] },
        } });
    };
    await expectMissing("expired");
    expect(await api.getSnapshot()).toMatchObject({ games: [{ saveCount: 3 }] });
    expect(await api.deleteSave(gameId, "slot-1")).toEqual({ ok: true, value: { deleted: true } });
    await expectMissing("slot-1");
    expect(await api.listSaves(gameId)).toMatchObject({ ok: true, fileState: "slots", value: expect.arrayContaining([
        expect.objectContaining({ id: "slot-0" }), expect.objectContaining({ id: "slot-2" }),
    ]) });
    expect(await api.getSnapshot()).toMatchObject({ games: [{ saveCount: 2 }] });
    for (const id of ["slot-0", "slot-2"]) {
        expect(await api.deleteSave(gameId, id)).toEqual({ ok: true, value: { deleted: true } });
    }
    const store = registry.get(gameId);
    store.removePersistence("progress");
    store.removePersistence("seen");
    expect(await api.listSaves(gameId)).toMatchObject({ ok: true, fileState: "empty", value: [] });
    await expectMissing("slot-1");
    expect(await api.launchGame({ gameId, mode: "continue" })).toEqual({
        ok: false, error: { code: "invalid_argument", message: empty },
    });
    expect(mount).not.toHaveBeenCalled();
    expect(recordLaunch).not.toHaveBeenCalled();
});

it("continues the latest available save when no slot is specified", async () => {
    const latestSaveId = (await api.getSnapshot()).games[0]?.latestSaveId;
    expect(latestSaveId).toBeTruthy();
    expect(await api.launchGame({ gameId, mode: "continue" })).toEqual({ ok: true, value: null });
    expect(controller.bootConfigForWebContents(23)?.launchOptions).toEqual({ mode: "continue", saveId: latestSaveId });
    expect(mount).toHaveBeenCalledWith(game);
    expect(recordLaunch).toHaveBeenCalledTimes(1);
});

it("continues a verified slot and reports a healthy game summary", async () => {
    const result = await api.listSaves(gameId);
    expect(result).toMatchObject({ ok: true, fileState: "slots" });
    expect(await api.getSnapshot()).toMatchObject({ games: [{ saveCount: 3, saveStatus: { fileState: "slots" } }] });
    expect(await api.launchGame({ gameId, mode: "continue", saveId: "slot-1" })).toEqual({ ok: true, value: null });
    expect(controller.bootConfigForWebContents(23)?.launchOptions).toEqual({ mode: "continue", saveId: "slot-1" });
    expect(mount).toHaveBeenCalledWith(game);
    expect(recordLaunch).toHaveBeenCalledTimes(1);
});

it.each(["zh-CN", "ja", "en"])("localizes the unknown owner restriction and counts for %s", async tag => {
    initMainI18n([tag]);
    new Database(main).exec("DROP TABLE meta").close();
    const error = await launchFailure("save_owner_unknown");
    expect(error.message).toContain(t("saves.ownerUnknown"));
    expect(error.message).toContain(t("saves.slotResults", { readable: 3, payloadOnly: 0, damaged: 0 }));
    expect(await api.listSaves(gameId)).toMatchObject({ ok: true, restrictions: { continue: t("saves.ownerUnknown") } });
});
