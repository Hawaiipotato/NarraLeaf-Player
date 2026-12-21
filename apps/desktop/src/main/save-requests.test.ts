import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PlayerHostBridge } from "@narraleaf/player-protocol";
import { AppController } from "./app-controller";
import { HostApi } from "./host-api";
import { registerIpc } from "./index";
import { SaveStoreRegistry } from "./save-store";
import "../preload/game";

const ipc = vi.hoisted(() => ({
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    bridge: null as PlayerHostBridge | null,
    sender: 1, origin: "", loseReply: false,
}));
vi.mock("electron", () => ({
    app: { getPath: () => os.tmpdir(), setPath: vi.fn(), setName: vi.fn(), requestSingleInstanceLock: () => false,
        quit: vi.fn(), exit: vi.fn(), setAppUserModelId: vi.fn() },
    dialog: { showErrorBox: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn() },
    ipcMain: { on: vi.fn(), handle: (key: string, fn: (...args: unknown[]) => unknown) => ipc.handlers.set(key, fn) },
    ipcRenderer: {
        sendSync: () => ({ protocol: 1, capabilities: [], launchOptions: {} }),
        invoke: async (channel: string, payload: unknown) => {
            const event = { sender: { id: ipc.sender }, senderFrame: { url: ipc.origin + "/index.html" } };
            const response = await ipc.handlers.get(channel)!(event, structuredClone(payload));
            if (ipc.loseReply) throw new Error("Reply lost");
            return structuredClone(response);
        },
    },
    contextBridge: { exposeInMainWorld: (key: string, bridge: PlayerHostBridge) => {
        if (key === "__NL_PLAYER_HOST__") ipc.bridge = bridge;
    } },
}));

const gameId = "@studio/story";
const other = "@studio/other";
let root: string;
let registry: SaveStoreRegistry;
let installation: string;
let pages: Map<number, unknown>;
function page(sender: number, game = gameId) {
    ipc.sender = sender;
    if (!pages.has(sender)) pages.set(sender, { gameId: game, window: { isDestroyed: () => false },
        context: { gameId: game, installation } });
}
function start(origin: string) {
    registry = new SaveStoreRegistry(path.join(root, "saves"), "test", path.join(root, "registry"), () => installation);
    const hostApi = new HostApi({ saves: registry } as ConstructorParameters<typeof HostApi>[0]);
    pages = new Map();
    registerIpc(Object.assign(Object.create(AppController.prototype), { hostApi, runningByWebContents: pages,
        notifyLibraryChanged: vi.fn(), server: { originFor: () => origin } }));
    ipc.origin = origin;
    page(1);
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "save-requests-"));
    fs.mkdirSync(path.join(root, "saves"));
    installation = "a";
    start("http://localhost:35001");
});
afterEach(() => {
    registry.closeAll();
    ipc.handlers.clear();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true });
});
function restart() {
    registry.closeAll();
    start("http://localhost:45002");
}
const request = (method: string, params: unknown) => ipc.bridge!.request(method, params);
const write = (operationId: string, id = " slot ") => request("saves.write", { operationId, id, savedGame: { chapter: 2 } });
const set = (operationId: string, value = 3) => request("persistence.setValue", { operationId, key: " flag ", value });
const list = () => request("saves.listPendingWrites", {});
const status = (operationId: string) => request("saves.getWriteStatus", { operationId });
const close = (operationId: string) => request("saves.closeOperation", { operationId });
const ack = (operationId: string) => request("saves.acknowledgeWrite", { operationId });
const lookup = (operationId: string) => request("saves.getOperation", { operationId });
const ok = (result: unknown) => ({ ok: true, result });
const conflict = { ok: false, error: { code: "conflict" } };
function snapshot() {
    return fs.readdirSync(root, { recursive: true, encoding: "utf8" }).map(name => {
        const file = path.join(root, name);
        const stat = fs.statSync(file);
        return [name, stat.ino, stat.mtimeMs, stat.isFile() && fs.readFileSync(file)];
    });
}

it("leaves an empty installation untouched on status, history, list and business reads", async () => {
    const before = snapshot();
    expect(await status("probe")).toEqual(ok({ operationId: "probe", state: "unseen" }));
    expect(await lookup("probe")).toEqual(ok(null));
    expect(await list()).toEqual(ok([]));
    expect(await request("saves.read", { id: "slot" })).toEqual(ok(null));
    expect(await request("persistence.getValue", { key: "flag" })).toEqual(ok(null));
    expect(await request("saves.list", {})).toEqual(ok([]));
    expect(await request("persistence.getAll", {})).toEqual(ok({}));
    expect(snapshot()).toEqual(before);
});

it.each(["slot", "persistence"])("links the real %s first publication to its request and keeps its history", async kind => {
    const operationId = "first";
    expect(await (kind === "slot" ? write(operationId) : set(operationId))).toEqual(ok(kind === "slot" ? { written: true } : null));
    const receipt = { operationId, phase: "COMPLETE", current: "matches" };
    const before = snapshot();
    expect(await lookup(operationId)).toEqual(ok(receipt));
    expect(await status(operationId)).toEqual(ok({ operationId, state: "ended" }));
    expect(await list()).toEqual(ok([{ operationId, kind, target: kind === "slot" ? "slot" : " flag ", state: "ended" }]));
    expect(snapshot()).toEqual(before);
    expect(await close(operationId)).toEqual(ok({ operationId, state: "ended" }));
    expect(await ack(operationId)).toEqual(ok(null));
    expect(await ack(operationId)).toEqual(ok(null));
    expect(await list()).toEqual(ok([]));
    restart();
    expect(await lookup(operationId)).toEqual(ok(receipt));
    expect(await set("next", 4)).toEqual(ok(null));
    expect(await lookup(operationId)).toEqual(ok({ ...receipt, current: "changed" }));
    expect(await lookup("next")).toEqual(ok(null));
    expect(await write(operationId, "another")).toMatchObject(conflict);
    registry.closeAll();
    fs.renameSync(registry.filePathFor(gameId), path.join(root, "original"));
    expect(await lookup(operationId)).toEqual(ok({ ...receipt, current: "absent" }));
    expect(await set(operationId)).toMatchObject(conflict);
    expect(fs.existsSync(registry.filePathFor(gameId))).toBe(false);
});

it("recovers lost ordinary replies across origins and prevents replay after delete and acknowledgement", async () => {
    expect(await request("persistence.setValue", { key: "seed", value: 1 })).toEqual(ok(null));
    ipc.loseReply = true;
    try {
        expect(await write("one")).toMatchObject({ ok: false });
        expect(await set("two")).toMatchObject({ ok: false });
    } finally { ipc.loseReply = false; }
    restart();
    expect(await list()).toEqual(ok([
        { operationId: "one", kind: "slot", target: "slot", state: "ended" },
        { operationId: "two", kind: "persistence", target: " flag ", state: "ended" },
    ]));
    expect(await request("saves.read", { id: "slot" })).toMatchObject(ok({ savedGame: { chapter: 2 } }));
    expect(await request("persistence.getValue", { key: " flag " })).toEqual(ok(3));
    expect(await request("saves.delete", { id: "slot" })).toEqual(ok({ deleted: true }));
    expect(await request("persistence.removeValue", { key: " flag " })).toEqual(ok(null));
    for (const operationId of ["one", "two"]) {
        expect(await lookup(operationId)).toEqual(ok(null));
        expect(await close(operationId)).toEqual(ok({ operationId, state: "ended" }));
        expect(await ack(operationId)).toEqual(ok(null));
    }
    restart();
    expect(await list()).toEqual(ok([]));
    expect(await write("one")).toMatchObject(conflict);
    expect(await set("two")).toMatchObject(conflict);
    expect(await request("saves.read", { id: "slot" })).toEqual(ok(null));
    expect(await request("persistence.getValue", { key: " flag " })).toEqual(ok(null));
});

it("fences only a specified unseen request and never lists synthetic targets", async () => {
    expect(await ack("old")).toMatchObject(conflict);
    expect(await close("old")).toEqual(ok({ operationId: "old", state: "closed" }));
    expect(await list()).toEqual(ok([]));
    expect(await ack("old")).toEqual(ok(null));
    restart();
    expect(await status("old")).toEqual(ok({ operationId: "old", state: "closed" }));
    expect(await write("old")).toMatchObject(conflict);
    expect(await write("new")).toEqual(ok({ written: true }));
    page(2);
    expect(await close("new")).toEqual(ok({ operationId: "new", state: "ended" }));
    expect(await set("old")).toMatchObject(conflict);
    expect(await set("other")).toEqual(ok(null));
    page(1);
    expect(await set("new")).toMatchObject(conflict);
    expect(await set("still-active")).toEqual(ok(null));
    page(3, other);
    expect(await list()).toEqual(ok([]));
    expect(await set("old")).toEqual(ok(null));
});

it("isolates replacement installations and rejects stale windows before admission", async () => {
    expect(await write("a")).toEqual(ok({ written: true }));
    installation = "b";
    registry.lifecycleChanged(gameId);
    page(2);
    expect(await list()).toEqual(ok([]));
    expect(await lookup("a")).toEqual(ok(null));
    page(1);
    for (const call of [list, () => write("b"), () => close("b"), () => ack("a")]) {
        expect(await call()).toMatchObject({ ok: false, error: { code: "denied" } });
    }
    page(2);
    expect(await set("b")).toEqual(ok(null));
    expect(await status("a")).toEqual(ok({ operationId: "a", state: "unseen" }));
    expect(await set("a")).toEqual(ok(null));
    expect(await lookup("a")).toEqual(ok(null));
});

it("retains all IDs for a shared target and rejects malformed requests before admission", async () => {
    const before = snapshot();
    for (const operationId of [null, "", 1, "a/b", " a", "a\n", "z".repeat(129)]) {
        for (const method of ["saves.write", "persistence.setValue"]) {
            const params = method === "saves.write" ? { id: "a", savedGame: {} } : { key: "x", value: 2 };
            expect(await request(method, { ...params, operationId })).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        }
    }
    for (const method of ["getWriteStatus", "closeOperation", "acknowledgeWrite", "listPendingWrites"]) {
        expect(await request(`saves.${method}`, { operationId: "a", extra: true }))
            .toMatchObject({ ok: false, error: { code: "invalid_argument" } });
    }
    expect(snapshot()).toEqual(before);
    const ids = ["One", "one", "A".repeat(128)];
    for (const id of ids) expect(await write(id, "\uFEFF 序章 \t")).toEqual(ok({ written: true }));
    expect(await list()).toEqual(ok(ids.map(operationId => ({ operationId, kind: "slot", target: "序章", state: "ended" }))));
    expect(await ack("one")).toEqual(ok(null));
    expect(await set("one")).toMatchObject(conflict);
    expect(await list()).toEqual(ok([ids[0], ids[2]].map(operationId => ({ operationId, kind: "slot", target: "序章", state: "ended" }))));
});

it("keeps an interrupted first publication pending across close, acknowledgement and restart", async () => {
    registry["operations"].initialize();
    const db = new Database(registry["operations"].file);
    db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON operations WHEN NEW.phase = 'checked'
        BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    db.close();
    expect(await set("first")).toMatchObject({ ok: false, error: { code: "io_error" } });
    const before = snapshot();
    restart();
    expect(await status("first")).toEqual(ok({ operationId: "first", state: "pending" }));
    expect(await lookup("first")).toEqual(ok({ operationId: "first", phase: "SYNCED", current: "unknown" }));
    expect(await close("first")).toEqual(ok({ operationId: "first", state: "pending" }));
    expect(await ack("first")).toMatchObject(conflict);
    expect(await write("other")).toMatchObject(conflict);
    expect(await list()).toEqual(ok([{ operationId: "first", kind: "persistence", target: " flag ", state: "pending" }]));
    expect(snapshot()).toEqual(before);
});

it("fails closed on unavailable registration and preserves the original and later write eligibility", async () => {
    expect(await set("seed")).toEqual(ok(null));
    const main = registry.filePathFor(gameId);
    const original = fs.readFileSync(main);
    const db = new Database(registry["operations"].file);
    db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON write_requests BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    try {
        expect(await close("late")).toMatchObject({ ok: false, error: { code: "io_error" } });
        expect(await set("late", 5)).toMatchObject({ ok: false, error: { code: "io_error" } });
        expect(await status("late")).toEqual(ok({ operationId: "late", state: "unseen" }));
        expect(fs.readFileSync(main)).toEqual(original);
        db.exec("DROP TRIGGER interrupt");
    } finally { db.close(); }
    expect(await close("late")).toEqual(ok({ operationId: "late", state: "closed" }));
    expect(await set("later", 4)).toEqual(ok(null));
    expect(await set("late", 5)).toMatchObject(conflict);
    expect(await request("persistence.getValue", { key: " flag " })).toEqual(ok(4));
});

it("retains the ID without an outcome after ordinary admission failure and accepts a fresh write", async () => {
    expect(await set("seed")).toEqual(ok(null));
    const main = registry.filePathFor(gameId);
    const original = fs.readFileSync(main);
    const admission = registry["operations"].requests;
    const register = admission.register.bind(admission);
    let observed: string[] = [];
    let denied = false;
    vi.spyOn(admission, "register").mockImplementationOnce(request => {
        register(request);
        const reader = new SaveStoreRegistry(path.join(root, "saves"), "test", path.join(root, "registry"), () => installation);
        try {
            const scope = { gameId, installation };
            observed = [reader.getWriteStatus(scope, "failed").state, ...reader.listPendingWrites(scope).map(item => item.state)];
            try { reader.acknowledgeWrite(scope, "failed"); }
            catch (error) { denied = (error as { code?: string }).code === "conflict"; }
        } finally { reader.closeAll(); }
        throw new Error("Interrupted before mutation");
    });
    expect(await set("failed", 5)).toMatchObject({ ok: false, error: { code: "io_error" } });
    expect(observed).toEqual(["pending", "ended", "pending"]);
    expect(denied).toBe(true);
    expect(fs.readFileSync(main)).toEqual(original);
    restart();
    expect(await status("failed")).toEqual(ok({ operationId: "failed", state: "ended" }));
    expect(await lookup("failed")).toEqual(ok(null));
    expect(await set("failed", 7)).toMatchObject(conflict);
    expect(await set("fresh", 8)).toEqual(ok(null));
});

it("rediscovers a lost first reply and keeps its receipt after acknowledgement and elapsed time", async () => {
    ipc.loseReply = true;
    try { expect(await set("first")).toMatchObject({ ok: false }); }
    finally { ipc.loseReply = false; }
    restart();
    expect(await list()).toEqual(ok([{ operationId: "first", kind: "persistence", target: " flag ", state: "ended" }]));
    const receipt = ok({ operationId: "first", phase: "COMPLETE", current: "matches" });
    expect(await lookup("first")).toEqual(receipt);
    expect(await ack("first")).toEqual(ok(null));
    expect(await close("late")).toEqual(ok({ operationId: "late", state: "closed" }));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 365 * 24 * 60 * 60 * 1000);
    restart();
    expect(await write("late")).toMatchObject(conflict);
    expect(await set("first", 5)).toMatchObject(conflict);
    expect(await lookup("first")).toEqual(receipt);
    expect(await list()).toEqual(ok([]));
});

it("keeps the first intent and request atomic on a registration failure", async () => {
    registry["operations"].initialize();
    const db = new Database(registry["operations"].file);
    try {
        db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
        expect(await write("first")).toMatchObject({ ok: false, error: { code: "io_error" } });
        expect(await list()).toEqual(ok([]));
        expect(await status("first")).toEqual(ok({ operationId: "first", state: "unseen" }));
        expect(fs.existsSync(registry.filePathFor(gameId))).toBe(false);
        db.exec("DROP TRIGGER interrupt");
    } finally { db.close(); }
    expect(await close("first")).toEqual(ok({ operationId: "first", state: "closed" }));
    expect(await write("fresh")).toEqual(ok({ written: true }));
    expect(await write("first")).toMatchObject(conflict);
});

it("refuses to recreate a missing registry while the write locks survive", async () => {
    expect(await set("first")).toEqual(ok(null));
    registry.closeAll();
    const directory = path.join(root, "registry");
    const held = path.join(root, "held");
    fs.renameSync(directory, held);
    restart();
    const before = snapshot();
    for (const call of [list, () => status("first"), () => close("first"), () => set("first", 7)]) {
        expect(await call()).toMatchObject({ ok: false, error: { code: "io_error" } });
    }
    expect(snapshot()).toEqual(before);
    fs.renameSync(held, directory);
    restart();
    expect(await set("first", 8)).toMatchObject(conflict);
    expect(await set("fresh", 9)).toEqual(ok(null));
});

it("does not register a newly linked original during game reads", async () => {
    expect(await write("first")).toEqual(ok({ written: true }));
    registry.closeAll();
    fs.linkSync(registry.filePathFor(gameId), path.join(root, "saves", ".ce03342f-b728-4509-8238-5dc89030d435.recovery"));
    const before = snapshot();
    expect(await lookup("first")).toEqual(ok({ operationId: "first", phase: "COMPLETE", current: "unknown" }));
    expect(await request("saves.read", { id: "slot" })).toMatchObject(conflict);
    expect(await request("saves.list", {})).toMatchObject(conflict);
    expect(await request("persistence.getAll", {})).toMatchObject(conflict);
    expect(snapshot()).toEqual(before);
});
