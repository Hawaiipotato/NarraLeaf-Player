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
    const reason = state === "absent" ? "save_import_atomic_create_unavailable" : "save_import_exclusive_replace_unavailable";
    for (let attempt = 0; attempt < 3; attempt++) {
        const consume = store.select("import");
        expect(() => consume().importFrom(source)).toThrowError(expect.objectContaining({
            code: "unsupported", reason, details: [],
        }));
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
    expect(() => store.importFrom(source)).toThrowError(expect.objectContaining({ reason }));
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

it("creates no copies across repeated imports after cold restarts", () => {
    const source = createSave(root);
    saves.get(gameId).setPersistence("score", 17);
    saves.closeAll();
    const before = inventory();
    for (let attempt = 0; attempt < 3; attempt++) {
        saves = new SaveStoreRegistry(path.join(root, "saves"), "test", path.join(root, "private"));
        const store = saves.get(gameId);
        expect(() => store.select("import")().importFrom(source)).toThrowError(expect.objectContaining({
            code: "unsupported", reason: "save_import_exclusive_replace_unavailable",
        }));
        expect(store.getPersistence("score")).toBe(17);
        saves.closeAll();
        expect(inventory()).toEqual(before);
    }
});

it("diagnoses damaged main data before reporting import capability", () => {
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
