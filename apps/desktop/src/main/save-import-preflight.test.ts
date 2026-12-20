import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "./i18n";
import { createSave, gameId } from "./save-import-fixtures";
import { SAVE_SCHEMA_VERSION } from "./save-format";
import { SaveOperations } from "./save-operations";
import { SaveStoreRegistry } from "./save-store";

let root: string;
let saves: SaveStoreRegistry;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "import-preflight-"));
    const directory = path.join(root, "saves");
    fs.mkdirSync(directory);
    saves = new SaveStoreRegistry(directory, "test", path.join(root, "private"));
});

afterEach(() => {
    vi.restoreAllMocks();
    saves.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
});

function inventory() {
    return ["", ...fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort()].map(name => {
        const file = path.join(root, name);
        const stat = fs.statSync(file, { bigint: true });
        const sha256 = stat.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
        return { name, ino: stat.ino, changed: stat.ctimeNs, sha256 };
    });
}

it.each(["absent", "empty", "persistence", "slots"])("checks import before any write with %s main", state => {
    const source = createSave(root);
    const store = saves.get(gameId);
    if (state === "empty") store.open();
    if (state === "persistence") store.setPersistence("chapter", 2);
    if (state === "slots") store.write({
        id: "slot-1", savedGame: { chapter: 2 }, capture: null, metadata: null,
        compatibility: undefined, playtimeSeconds: undefined,
    });
    const listing = store.listForLauncher();
    const before = inventory();
    const begin = vi.spyOn(SaveOperations.prototype, "begin");
    const initialize = vi.spyOn(SaveOperations.prototype, "initialize");
    const copy = vi.spyOn(fs, "copyFileSync");
    const mkdir = vi.spyOn(fs, "mkdirSync");
    for (let attempt = 0; attempt < 3; attempt++) {
        const consume = store.select("import");
        const { incoming, current } = consume().prepareImport(source);
        expect(incoming).toMatchObject({ path: source, slots: 0, persistence: 0 });
        if (state === "absent") expect(current).toBeNull();
        else expect(current).toMatchObject({ path: store.filePath, slots: Number(state === "slots"),
            persistence: Number(state === "persistence") });
        expect(consume).toThrowError(expect.objectContaining({ code: "conflict" }));
        expect(begin).not.toHaveBeenCalled();
        expect(initialize).not.toHaveBeenCalled();
        expect(copy).not.toHaveBeenCalled();
        expect(mkdir).not.toHaveBeenCalled();
        expect(inventory()).toEqual(before);
        expect(store.isOpen()).toBe(state !== "absent");
        expect(store.listForLauncher()).toEqual(listing);
    }
    const previous = store.select("import");
    expect(store.prepareImport(source).incoming.path).toBe(source);
    expect(previous).toThrowError(expect.objectContaining({ code: "conflict" }));
    expect(inventory()).toEqual(before);
    saves.closeAll();
    expect(saves.listForLauncher(gameId)).toEqual(listing);
    expect(inventory()).toEqual(before);
});

it("consumes a selection even when the source requires a newer player", () => {
    const file = createSave(root, { version: SAVE_SCHEMA_VERSION + 1 });
    const store = saves.get(gameId);
    const before = inventory();
    const consume = store.select("import");
    expect(() => consume().importFrom(file)).toThrowError(expect.objectContaining({
        code: "unsupported", message: t("errors.saveNewer"),
    }));
    expect(consume).toThrowError(expect.objectContaining({ code: "conflict" }));
    expect(inventory()).toEqual(before);
});

it("creates no copies across repeated import reviews after cold restarts", () => {
    const source = createSave(root);
    saves.get(gameId).setPersistence("score", 17);
    saves.closeAll();
    const before = inventory();
    for (let attempt = 0; attempt < 3; attempt++) {
        saves = new SaveStoreRegistry(path.join(root, "saves"), "test", path.join(root, "private"));
        const store = saves.get(gameId);
        expect(store.select("import")().prepareImport(source).current?.persistence).toBe(1);
        expect(store.getPersistence("score")).toBe(17);
        saves.closeAll();
        expect(inventory()).toEqual(before);
    }
});

it("diagnoses damaged main data before offering import", () => {
    const file = createSave(root);
    const store = saves.get(gameId);
    store.setPersistence("score", 17);
    store.close();
    const db = new Database(store.filePath, { fileMustExist: true });
    try { db.exec("UPDATE persistence SET value_json = '{'"); } finally { db.close(); }
    const before = inventory();
    const consume = store.select("import");
    expect(() => consume().importFrom(file)).toThrowError(expect.objectContaining({ code: "corrupt" }));
    expect(consume).toThrowError(expect.objectContaining({ code: "conflict" }));
    expect(store.listForLauncher().fileState).toBe("incomplete");
    expect(inventory()).toEqual(before);
});

it("keeps a newly arrived main when publishing to an absent destination", () => {
    const file = createSave(root);
    const store = saves.get(gameId);
    const { confirm } = store.prepareImport(file);
    const link = fs.linkSync;
    vi.spyOn(fs, "linkSync").mockImplementationOnce((candidate, destination) => {
        fs.writeFileSync(store.filePath, "arrived", { flag: "wx" });
        link(candidate, destination);
    });
    expect(confirm).toThrow();
    expect(fs.readFileSync(store.filePath, "utf8")).toBe("arrived");
    expect(fs.existsSync(saves.backupsDirectory)).toBe(false);
    expect(confirm).toThrowError(expect.objectContaining({ code: "conflict" }));
});

it.each(["backup", "switch"])("retains the original across a failed %s and cold restart", phase => {
    const file = createSave(root);
    const source = fs.readFileSync(file);
    const store = saves.get(gameId);
    store.setPersistence("score", 17);
    const original = fs.readFileSync(store.filePath);
    const copy = fs.copyFileSync;
    vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
        copy(from, to, mode);
        if (phase === "backup" && from === store.filePath) fs.appendFileSync(to, "changed");
    });
    const publish = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("switch failed"); });
    expect(() => store.importFrom(file)).toThrow();
    expect(publish).toHaveBeenCalledTimes(phase === "backup" ? 0 : 1);
    expect(fs.readFileSync(store.filePath)).toEqual(original);
    expect(fs.readFileSync(file)).toEqual(source);
    expect(fs.readdirSync(path.join(root, "private")).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(new SaveOperations(path.join(root, "private")).pending().filter(op => op.kind === "candidate")).toEqual([]);
    const backups = fs.readdirSync(saves.backupsDirectory);
    expect(backups).toHaveLength(1);
    const backup = path.join(saves.backupsDirectory, backups[0]!);
    expect(fs.statSync(backup).ino).not.toBe(fs.statSync(store.filePath).ino);
    if (phase === "switch") expect(fs.readFileSync(backup)).toEqual(original);
    saves.closeAll();
    saves = new SaveStoreRegistry(path.join(root, "saves"), "test", path.join(root, "private"));
    expect(saves.get(gameId).getPersistence("score")).toBe(17);
});

it("reports an unpublished candidate when publication and candidate cleanup both fail", () => {
    const file = createSave(root);
    const store = saves.get(gameId);
    store.setPersistence("score", 17);
    const rename = fs.renameSync;
    const unlink = fs.unlinkSync;
    let cleanupFailed = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to) === store.filePath && String(from).includes(".import-")) throw new Error("switch failed");
        rename(from, to);
    });
    vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
        if (String(file).includes(".import-")) {
            cleanupFailed = true;
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        unlink(file);
    });

    expect(() => store.importFrom(file)).toThrow();
    expect(cleanupFailed).toBe(true);
    const pending = new SaveOperations(path.join(root, "private")).pending();
    expect(pending).toEqual([expect.objectContaining({ kind: "candidate", phase: "synced" })]);
    const candidate = pending[0]!;
    expect(fs.existsSync(candidate.target)).toBe(true);
    saves.closeAll();
    saves = new SaveStoreRegistry(path.join(root, "saves"), "test", path.join(root, "private"));
    expect(() => saves.get(gameId).importFrom(file)).toThrowError(expect.objectContaining({
        code: "conflict", details: expect.arrayContaining([candidate.target]),
    }));
    expect(saves.get(gameId).getPersistence("score")).toBe(17);
});

it("requires a fresh confirmation after a denied backup copy and a cold restart", () => {
    const file = createSave(root);
    const store = saves.get(gameId);
    store.setPersistence("score", 17);
    const source = fs.readFileSync(file);
    const original = fs.readFileSync(store.filePath);
    const originalId = fs.statSync(store.filePath).ino;
    const backups = saves.backupsDirectory;
    fs.mkdirSync(backups);
    const { confirm } = store.prepareImport(file);
    const copyFile = fs.copyFileSync;
    const copy = vi.spyOn(fs, "copyFileSync");
    // Windows and privileged runners can write through a POSIX read-only mode.
    if (process.platform === "win32" || process.getuid?.() === 0) {
        copy.mockImplementation((from, to, mode) => {
            if (from === store.filePath) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
            copyFile(from, to, mode);
        });
    } else fs.chmodSync(backups, 0o500);
    try {
        expect(confirm).toThrowError(expect.objectContaining({ reason: "save_read_failed" }));
        expect(copy.mock.calls.at(-1)?.[0]).toBe(store.filePath);
        expect(copy.mock.results.at(-1)).toMatchObject({ type: "throw", value: { code: "EACCES" } });
        expect(fs.readdirSync(backups)).toEqual([]);
        expect(fs.readFileSync(store.filePath)).toEqual(original);
        expect(fs.statSync(store.filePath).ino).toBe(originalId);
        expect(fs.readFileSync(file)).toEqual(source);
    } finally {
        fs.chmodSync(backups, 0o700);
        copy.mockRestore();
    }
    expect(confirm).toThrowError(expect.objectContaining({ code: "conflict" }));
    saves.closeAll();
    saves = new SaveStoreRegistry(path.join(root, "saves"), "test", path.join(root, "private"));
    const reopened = saves.get(gameId);
    expect(reopened.getPersistence("score")).toBe(17);
    const retry = reopened.select("import")().prepareImport(file);
    expect(retry.current?.persistence).toBe(1);
    expect(fs.readdirSync(backups)).toEqual([]);
    expect(fs.readFileSync(reopened.filePath)).toEqual(original);
    retry.confirm();
    expect(fs.readFileSync(reopened.filePath)).toEqual(source);
    expect(fs.readFileSync(file)).toEqual(source);
    const names = fs.readdirSync(backups);
    expect(names).toHaveLength(1);
    const backup = path.join(backups, names[0]!);
    expect(fs.statSync(backup).ino).not.toBe(originalId);
    expect(fs.statSync(backup).nlink).toBe(1);
    expect(fs.readFileSync(backup)).toEqual(original);
    const db = new Database(backup, { readonly: true, fileMustExist: true });
    try { expect(db.prepare("SELECT value_json FROM persistence WHERE key='score'").pluck().get()).toBe("17"); }
    finally { db.close(); }
});

it.each(["unknown backup", "replaced source"])("keeps a failed copy pending on %s", risk => {
    const file = createSave(root);
    const store = saves.get(gameId);
    store.setPersistence("score", 17);
    const copy = fs.copyFileSync;
    vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
        if (from === store.filePath) {
            if (risk === "replaced source") {
                fs.renameSync(file, file + ".original");
                copy(file + ".original", file, fs.constants.COPYFILE_EXCL);
                throw Object.assign(new Error("permission denied"), { code: "EACCES" });
            }
            fs.writeFileSync(to, "unknown", { flag: "wx" });
        }
        copy(from, to, mode);
    });
    expect(() => store.importFrom(file)).toThrow();
    saves.closeAll();
    saves = new SaveStoreRegistry(path.join(root, "saves"), "test", path.join(root, "private"));
    expect(() => saves.get(gameId).prepareImport(file)).toThrowError(expect.objectContaining({ reason: "save_recovery_required" }));
    const [pending] = new SaveOperations(path.join(root, "private")).pending();
    expect(pending).toMatchObject({ kind: "backup", phase: "writing" });
    if (risk === "unknown backup") expect(fs.readFileSync(pending!.target, "utf8")).toBe("unknown");
    else {
        expect(fs.existsSync(pending!.target)).toBe(false);
        expect(fs.readFileSync(file)).toEqual(fs.readFileSync(file + ".original"));
        expect(fs.statSync(file).ino).not.toBe(fs.statSync(file + ".original").ino);
    }
    expect(saves.get(gameId).getPersistence("score")).toBe(17);
});
