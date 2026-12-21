import { SettingsStore } from "./state";
import { HostApi, type GameContext } from "./host-api";
import { createPlayerSaveClient, type PlayerHostBridge, PLAYER_HOST_METHOD } from "@narraleaf/player-protocol";
import { createHash, randomUUID } from "node:crypto";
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
import "../preload/game";

// Exercise the actual preload methods, registered handlers and controller with a cloned IPC result.
const ipc = vi.hoisted(() => ({
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    api: null as LauncherApi | null,
    bridge: null as PlayerHostBridge | null,
    outbound: [] as unknown[],
}));
vi.mock("electron", () => ({
    app: { getPath: () => os.tmpdir(), setPath: vi.fn(), setName: vi.fn(), requestSingleInstanceLock: () => false,
        quit: vi.fn(), exit: vi.fn(), setAppUserModelId: vi.fn() },
    BrowserWindow: class {
        webContents = { id: 23, on: vi.fn(), setWindowOpenHandler: vi.fn() };
        setMenu = vi.fn();
        once = vi.fn();
        on = vi.fn();
        loadURL = vi.fn();
    },
    protocol: { registerSchemesAsPrivileged: vi.fn() },
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showErrorBox: vi.fn() },
    ipcMain: { on: vi.fn(), handle: (key: string, fn: (...args: unknown[]) => unknown) => ipc.handlers.set(key, fn) },
    ipcRenderer: {
        sendSync: () => ({ protocol: 1, capabilities: [], launchOptions: {} }),
        invoke: async (key: string, ...args: unknown[]) => {
            if (key === "game:hostRequest") ipc.outbound.push(structuredClone(args[0]));
            return structuredClone(await ipc.handlers.get(key)!({}, ...structuredClone(args)));
        },
    },
    contextBridge: { exposeInMainWorld: (key: string, api: LauncherApi | PlayerHostBridge) => {
        if (key === "__NL_PLAYER_HOST__") ipc.bridge = api as PlayerHostBridge;
        else ipc.api = api as LauncherApi;
    } },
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
    // /var is a symlink to /private/var on macOS; the settings review requires canonical paths.
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launcher-recovery-")));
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
    expect(await api.getSnapshot()).toMatchObject({ features: { saveImport: "switch" }, games: [
        { saveFilePath: main, saveStatus: { recovery, fileState: "slots" } },
    ] });
});

function linkRecovery(file: string) {
    const alias = path.join(path.dirname(file), `.${randomUUID()}.recovery`);
    fs.linkSync(file, alias);
    return alias;
}

function inventory() {
    return fs.readdirSync(registry.directory, { recursive: true, encoding: "utf8" }).sort().map(name => {
        const file = path.join(registry.directory, name);
        const stat = fs.lstatSync(file, { bigint: true });
        const { dev, ino, nlink, ctimeNs, mtimeNs } = stat;
        const digest = stat.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
        return { name, dev, ino, nlink, ctimeNs, mtimeNs, digest };
    });
}

it("reports both migration links on reselect, launch, list and refresh without changing the files", async () => {
    initMainI18n(["zh"]);
    fs.mkdirSync(registry.backupsDirectory);
    const backup = path.join(registry.backupsDirectory, "studio__story-20261201.nlsave");
    const independent = path.join(registry.backupsDirectory, "studio__story-20261202.nlsave");
    for (const file of [backup, independent]) fs.copyFileSync(main, file);
    const mainAlias = linkRecovery(main);
    const backupAlias = linkRecovery(backup);
    const before = inventory();
    registry.closeAll();
    registry = new SaveStoreRegistry(path.dirname(main), "test", path.join(root, "private"));
    Object.assign(controller, { saves: registry });
    const error = await launchFailure("save_recovery_required");
    const linked = (file: string, role: string) => ({ path: file, role, status: "unchecked", state: "unknown",
        bytes: fs.statSync(file).size });
    const recovery = { gameId, phase: "retained", reason: expect.stringMatching(/\.recovery.*硬链接.*暂停/), files: [
        linked(main, "main"), linked(mainAlias, "original"), linked(backup, "backup"), linked(backupAlias, "original"),
        { path: independent, role: "backup", status: "inspected", state: "slots", evidence: { owner: gameId, readable: 3 } },
    ] };
    expect(error).toMatchObject({ code: "conflict", recovery });
    expect(error.recovery!.files.every(file => !file.reason)).toBe(true);
    expect(error.details).toEqual([main, mainAlias, backup, backupAlias, independent]);
    expect(await api.listSaves(gameId)).toEqual({ ok: false, error });
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [registry.directory] });
    const choice = await api.chooseSaveLocation();
    expect(choice).toMatchObject({ ok: false, error: { reason: "save_recovery_required", recovery: {
        gameId, phase: "retained", reason: recovery.reason, files: expect.arrayContaining([main, mainAlias, backup, backupAlias]
            .map(file => expect.objectContaining({ path: file, status: "unchecked" }))),
    } } });
    if (!choice.ok) for (const file of [main, mainAlias, backup, backupAlias]) expect(choice.error.message).toContain(file);
    expect(await api.getSnapshot()).toMatchObject({ games: [{ saveStatus: { fileState: "unknown", recovery,
        restrictions: { import: expect.any(String), export: expect.any(String), delete: expect.any(String), continue: expect.any(String) },
    } }] });
    const store = registry.get(gameId);
    for (const action of [() => store.read("slot-1"), () => store.getPersistence("seen"), () => store.setPersistence("seen", false),
        () => store.write({ id: "new", savedGame: {}, capture: null, metadata: null, compatibility: undefined, playtimeSeconds: undefined })]) {
        expect(action).toThrowError(expect.objectContaining({ reason: "save_recovery_required" }));
    }
    expect(await api.listSaves(gameId)).toEqual({ ok: false, error });
    expect(inventory()).toEqual(before);
});

it("refreshes migration links by identity and ignores unrelated names and copies", async () => {
    const other = registry.get("@studio/story-2");
    other.setPersistence("progress", 2);
    other.close();
    const otherAlias = linkRecovery(other.filePath);
    const copy = path.join(registry.directory, `.${randomUUID()}.recovery`);
    fs.copyFileSync(main, copy);
    fs.mkdirSync(registry.backupsDirectory);
    const prefix = path.join(registry.backupsDirectory, "studio__story-2-20261201.nlsave");
    fs.copyFileSync(other.filePath, prefix);
    const prefixAlias = linkRecovery(prefix);
    const mainAlias = linkRecovery(main);
    const backup = path.join(registry.backupsDirectory, "studio__story-20261201-2.nlsave");
    fs.copyFileSync(main, backup);
    const listing = async () => {
        const result = await api.listSaves(gameId);
        if (result.ok) throw new Error("Expected review");
        for (const file of [copy, other.filePath, otherAlias, prefix, prefixAlias]) expect(JSON.stringify(result)).not.toContain(file);
        return result.error.recovery!.files.map(file => file.path);
    };
    expect(await listing()).toEqual([main, mainAlias, backup]);
    const backupAlias = linkRecovery(backup);
    expect(await listing()).toEqual([main, mainAlias, backup, backupAlias]);
    const secondAlias = linkRecovery(main);
    expect(await listing()).toEqual([main, ...[mainAlias, secondAlias].sort(), backup, backupAlias]);
    const reset = await api.resetSaveLocation();
    if (reset.ok) throw new Error("Expected review");
    expect(reset.error.recovery).toBeUndefined();
    expect(reset.error.details).toEqual(expect.arrayContaining([mainAlias, backupAlias, otherAlias, prefixAlias]));
    expect(reset.error.details).not.toContain(copy);
});

it("reports a retained backup during directory review without claiming a different target", async () => {
    const target = path.join(root, "unselected");
    fs.mkdirSync(target);
    const copy = path.join(target, path.basename(main));
    fs.copyFileSync(main, copy);
    const outside = linkRecovery(copy);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [target] });
    const choice = await api.chooseSaveLocation();
    if (choice.ok) throw new Error("Expected review");
    expect(choice.error.details).toEqual([copy]);
    expect(JSON.stringify(choice)).not.toContain(outside);

    fs.mkdirSync(registry.backupsDirectory);
    const backup = path.join(registry.backupsDirectory, "studio__story-relocated-20261201-121314.nlsave");
    fs.copyFileSync(main, backup);
    const alias = linkRecovery(backup);
    const before = inventory();
    const reset = await api.resetSaveLocation();
    expect(reset).toMatchObject({ ok: false, error: { reason: "save_recovery_required", details: [backup, alias],
        recovery: { gameId, reason: expect.stringContaining("hard link"), files: [
            { path: backup, role: "backup" }, { path: alias, role: "original" },
        ] } } });
    expect(inventory()).toEqual(before);
});

it("keeps a multi-link save blocked without attributing an unrecognized name", async () => {
    fs.linkSync(main, path.join(registry.directory, `.${randomUUID()}.recovery.old`));
    fs.linkSync(main, path.join(registry.directory, ".00000000-0000-1000-8000-000000000000.recovery"));
    fs.copyFileSync(main, path.join(registry.directory, `.${randomUUID()}.recovery`));
    const before = inventory();
    const error = await launchFailure("save_recovery_required");
    expect(error.details).toEqual([main]);
    expect(error.recovery?.reason).toBe("save_recovery_required");
    expect(inventory()).toEqual(before);
});

it("keeps a recovery name unassigned when two games share the same file", async () => {
    const alias = linkRecovery(main);
    fs.linkSync(main, registry.filePathFor("@studio/story-2"));
    const before = inventory();
    const error = await launchFailure("save_recovery_required");
    expect(error.details).toEqual([main]);
    expect(JSON.stringify(error)).not.toContain(alias);
    expect(inventory()).toEqual(before);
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

function restartLocation(version = () => "v1") {
    registry.closeAll();
    const paths = { settingsFile: path.join(root, "settings.json"), savesDir: path.join(root, "default"), gamesDir: path.join(root, "games") };
    if (!fs.existsSync(paths.settingsFile)) new SettingsStore(paths.settingsFile).setSavesDirectory(path.dirname(main));
    const settingsStore = new SettingsStore(paths.settingsFile);
    registry = new SaveStoreRegistry(settingsStore.getSavesDirectory() ?? paths.savesDir, "test", path.join(root, "private"), version,
        directory => controller["locationSetting"](directory));
    Object.assign(controller, { settingsStore, saves: registry, paths });
    return paths;
}

function retainedLocation(version?: () => string) {
    fs.mkdirSync(registry.backupsDirectory);
    const backup = path.join(registry.backupsDirectory, "studio__story-20261201.nlsave");
    fs.copyFileSync(main, backup);
    const names = [main, linkRecovery(main), backup, linkRecovery(backup)];
    const destination = path.join(root, "working");
    fs.mkdirSync(destination);
    const work = path.join(destination, path.basename(main));
    fs.copyFileSync(selected, work);
    const paths = restartLocation(version);
    return { names, backup, destination, work, ...paths };
}

async function review() {
    const result = await api.reviewSaveLocation!(gameId);
    if (!result.ok || !result.value) throw new Error(JSON.stringify(result));
    return result.value;
}

async function writeThroughHost(ok: boolean) {
    const host = new HostApi({ saves: registry } as ConstructorParameters<typeof HostApi>[0]);
    const context = { gameId, installation: registry["installed"](gameId) } as GameContext;
    Object.assign(controller, { hostApi: host, resolveGameSender: () => ({ context }) });
    const storage = new Map<string, string>();
    const client = createPlayerSaveClient(ipc.bridge!, gameId, {
        get length() { return storage.size; }, key: index => [...storage.keys()][index] ?? null,
        getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key),
    });
    ipc.outbound.length = 0;
    const save = { id: "resumed", savedGame: { meta: { lastSentence: "Next" } } };
    const write = client.write(save);
    expect(await write.response).toMatchObject(ok ? { ok, result: { written: true } } : { ok });
    const progress = client.setValue("progress", 42);
    expect(await progress.response).toMatchObject(ok ? { ok, result: null } : { ok });
    expect(ipc.outbound).toEqual([
        { method: PLAYER_HOST_METHOD.savesWrite, params: { ...save, operationId: write.operationId } },
        { method: PLAYER_HOST_METHOD.persistenceSetValue, params: { key: "progress", value: 42, operationId: progress.operationId } },
    ]);
    expect(storage.size).toBe(ok ? 0 : 2);
}

function independentFixture(backup: string) {
    // Model files already provisioned outside the launcher, preserving both original objects.
    for (const file of [main, backup]) {
        fs.copyFileSync(selected, `${file}.fixture`);
        fs.renameSync(`${file}.fixture`, file);
    }
}

it("retains all four linked names and distinguishes a preserved setting across restarts", async () => {
    const { names, settingsFile, work } = retainedLocation();
    const before = inventory();
    const retained = path.join(root, ".cleanup-test");
    fs.mkdirSync(retained);
    fs.linkSync(settingsFile, path.join(retained, "settings.json.prior"));
    const copy = fs.readFileSync(work);
    for (let index = 0; index < 2; index++) {
        restartLocation();
        expect(await api.listSaves(gameId)).toMatchObject({ ok: false, error: { details: names, recovery: { locationReview: "both" } } });
        expect(await api.reviewSaveLocation!(gameId)).toMatchObject({ ok: false });
        await writeThroughHost(false);
        expect(inventory()).toEqual(before);
        expect(fs.readFileSync(work)).toEqual(copy);
        expect(fs.statSync(settingsFile).nlink).toBe(2);
    }
});

it("binds only the reviewed working version and reads real host writes on two cold opens", async () => {
    const { backup, names } = retainedLocation();
    expect(await api.listSaves(gameId)).toMatchObject({ ok: false, error: { details: names, recovery: { locationReview: "linked" } } });
    expect(await api.reviewSaveLocation!(gameId)).toMatchObject({ ok: false });
    independentFixture(backup);
    restartLocation();
    const before = inventory().filter(item => item.name !== path.basename(main));
    expect(await api.listSaves(gameId)).toMatchObject({ ok: false, error: { recovery: { locationReview: "current" } } });
    await writeThroughHost(false);
    const choice = await review();
    expect(choice.files.map(file => file.path).sort()).toEqual([...names].sort());
    expect(choice.files.find(file => file.role === "main")).toMatchObject({ path: main, evidence: { owner: gameId, readable: 3, validPersistence: 2 } });
    expect(await api.confirmSaveLocation!(choice.id)).toEqual({ ok: true, value: null });
    expect(await api.confirmSaveLocation!(choice.id)).toMatchObject({ ok: false });
    await writeThroughHost(true);
    for (let index = 0; index < 2; index++) {
        restartLocation();
        expect(registry.directory).toBe(path.dirname(main));
        expect(registry.get(gameId).read("resumed")).toBeTruthy();
        expect(registry.get(gameId).getPersistence("progress")).toBe(42);
    }
    expect(inventory().filter(item => item.name !== path.basename(main))).toEqual(before);
});

it.each(["cancel", "restart", "refresh", "reselect", "same directory", "superseded", "expiry", "wrong id", "activity", "installation",
    "settings", "prior", "registry", "main", "backup", "alias", "companion", "link", "parent", "extra"])(
    "keeps a pending selection closed after %s", async change => {
        let version = "v1";
        const { backup, names, settingsFile } = retainedLocation(() => version);
        independentFixture(backup);
        const { id } = await review();
        switch (change) {
            case "cancel": expect(await api.cancelSaveLocation!(id)).toEqual({ ok: true, value: null }); break;
            case "restart": restartLocation(); break;
            case "refresh": await api.listSaves(gameId); break;
            case "same directory":
                vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [registry.directory] });
                expect(await api.chooseSaveLocation()).toMatchObject({ ok: false });
                break;
            case "reselect": expect(await api.resetSaveLocation()).toMatchObject({ ok: false }); break;
            case "superseded": expect((await review()).id).not.toBe(id); break;
            case "expiry": vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000); break;
            case "wrong id": expect(await api.confirmSaveLocation!(randomUUID())).toMatchObject({ ok: false }); break;
            case "activity": registry.setRunning(gameId, true); registry.setRunning(gameId, false); break;
            case "installation": version = "v2"; break;
            case "settings": fs.appendFileSync(settingsFile, " "); break;
            case "prior": fs.copyFileSync(settingsFile, `${settingsFile}.prior`); break;
            case "registry": fs.writeFileSync(path.join(root, "private", "operations.sqlite-journal"), "pending"); break;
            case "main": fs.copyFileSync(main, `${main}.fixture`); fs.renameSync(`${main}.fixture`, main); break;
            case "backup": fs.truncateSync(backup, 8); break;
            case "alias": fs.truncateSync(names[1]!, 8); break;
            case "companion": fs.writeFileSync(`${names[3]}-wal`, "pending"); break;
            case "link": fs.linkSync(backup, path.join(root, "link")); break;
            case "parent": {
                const dir = path.dirname(backup);
                fs.renameSync(dir, `${dir}.saved`);
                fs.symlinkSync(`${dir}.saved`, dir);
                break;
            }
            case "extra": fs.copyFileSync(backup, path.join(path.dirname(backup), "studio__story-20261101.nlsave")); break;
        }
        try { expect(await api.confirmSaveLocation!(id)).toMatchObject({ ok: false }); }
        finally { vi.restoreAllMocks(); }
        expect(await api.confirmSaveLocation!(id)).toMatchObject({ ok: false });
        await writeThroughHost(false);
    });

it("keeps a healthy installed save usable without a location decision", async () => {
    restartLocation();
    expect(await api.listSaves(gameId)).toMatchObject({ ok: true });
    expect(await api.reviewSaveLocation!(gameId)).toMatchObject({ ok: false });
    await writeThroughHost(true);
});

it("keeps both layers pending while the setting has a retained name", async () => {
    const { backup, settingsFile } = retainedLocation();
    independentFixture(backup);
    fs.linkSync(settingsFile, `${settingsFile}.prior`);
    restartLocation();
    expect(await api.listSaves(gameId)).toMatchObject({ ok: false, error: { recovery: { locationReview: "settings" } } });
    expect(await api.reviewSaveLocation!(gameId)).toMatchObject({ ok: false });
    await writeThroughHost(false);
});

it.each(["-journal", "-wal", "-shm", "-wal/-shm"])("protects a missing main with only %s on disk", async suffix => {
    registry.closeAll();
    fs.renameSync(main, path.join(root, "held"));
    for (const side of suffix.split("/")) fs.writeFileSync(main + side, Buffer.alloc(512));
    const before = inventory();
    for (let attempt = 0; attempt < 2; attempt++) {
        restartLocation();
        expect(await api.listSaves(gameId)).toMatchObject({ ok: false });
        expect(await api.reviewSaveLocation!(gameId)).toMatchObject({ ok: false });
        await writeThroughHost(false);
        expect(fs.existsSync(main)).toBe(false);
        expect(inventory()).toEqual(before);
    }
});

it.each(["-journal", "-wal", "-shm"])("preserves a reviewed group after losing its main with %s", async suffix => {
    const { backup, names } = retainedLocation();
    independentFixture(backup);
    const { id } = await review();
    fs.renameSync(main, path.join(root, "held"));
    fs.writeFileSync(main + suffix, Buffer.alloc(512));
    const before = inventory();
    expect(await api.confirmSaveLocation!(id)).toMatchObject({ ok: false });
    await writeThroughHost(false);
    restartLocation();
    expect(await api.listSaves(gameId)).toMatchObject({ ok: false, error: { details: expect.arrayContaining([...names, main + suffix]) } });
    expect(await api.reviewSaveLocation!(gameId)).toMatchObject({ ok: false });
    await writeThroughHost(false);
    expect(inventory()).toEqual(before);
    expect(fs.existsSync(main)).toBe(false);
});

it.each(["-journal", "-wal", "-shm"])("rejects companions on both retained names before and after review (%s)", async suffix => {
    const { backup, names } = retainedLocation();
    independentFixture(backup);
    for (const alias of [names[1]!, names[3]!]) {
        const { id } = await review();
        fs.writeFileSync(alias + suffix, Buffer.alloc(512));
        const before = inventory();
        expect(await api.confirmSaveLocation!(id)).toMatchObject({ ok: false });
        expect(await api.reviewSaveLocation!(gameId)).toMatchObject({ ok: false });
        await writeThroughHost(false);
        expect(inventory()).toEqual(before);
        fs.renameSync(alias + suffix, path.join(root, path.basename(alias) + suffix));
        expect(await api.confirmSaveLocation!(id)).toMatchObject({ ok: false });
    }
});

it.each([false, true])("keeps detached originals protected when registration disappears (confirmed=%s)", async confirmed => {
    const { backup } = retainedLocation();
    independentFixture(backup);
    const { id } = await review();
    if (confirmed) expect(await api.confirmSaveLocation!(id)).toMatchObject({ ok: true });
    registry.closeAll();
    fs.renameSync(path.join(root, "private"), path.join(root, "held"));
    restartLocation();
    expect(await api.confirmSaveLocation!(id)).toMatchObject({ ok: false });
    expect(await api.listSaves(gameId)).toMatchObject({ ok: false });
    await writeThroughHost(false);
});

it.each([0, 1, 2, 3])("checks name %i for new links even after a successful confirmation", async index => {
    const { backup, names } = retainedLocation();
    independentFixture(backup);
    expect(await api.confirmSaveLocation!((await review()).id)).toMatchObject({ ok: true });
    fs.linkSync(names[index]!, path.join(root, "extra"));
    restartLocation();
    await writeThroughHost(false);
});

it("keeps relocation and removal separate from a review decision", async () => {
    const { backup, settingsFile } = retainedLocation();
    independentFixture(backup);
    expect(await api.confirmSaveLocation!((await review()).id)).toMatchObject({ ok: true });
    expect(() => registry.checkRelocation(path.join(root, "other"))).toThrow();
    expect(() => registry.prepareRemoval(gameId)).toThrow();
    fs.linkSync(settingsFile, `${settingsFile}.prior`);
    await writeThroughHost(false);
    restartLocation();
    await writeThroughHost(false);
    expect(await api.listSaves(gameId)).toMatchObject({ ok: false, error: { recovery: { locationReview: "settings" } } });
});

it("keeps a detached recovery name with another link from becoming an empty slot", async () => {
    registry.closeAll();
    linkRecovery(main);
    fs.renameSync(main, path.join(root, "held"));
    restartLocation();
    await writeThroughHost(false);
    expect(fs.existsSync(main)).toBe(false);
});

it("retains a detached backup journal when the main name is absent", async () => {
    registry.closeAll();
    fs.mkdirSync(registry.backupsDirectory);
    const journal = path.join(registry.backupsDirectory, "studio__story-20261201.nlsave-journal");
    fs.writeFileSync(journal, Buffer.alloc(512));
    fs.renameSync(main, path.join(root, "held"));
    restartLocation();
    await writeThroughHost(false);
    expect(fs.existsSync(main)).toBe(false);
    expect(fs.readFileSync(journal)).toEqual(Buffer.alloc(512));
});
