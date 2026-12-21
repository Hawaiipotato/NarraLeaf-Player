import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSave, gameId, slotColumns } from "./save-import-fixtures";
import { saveManifest } from "./save-manifest";
import { SAVE_SCHEMA_VERSION } from "./save-format";
import { isBackupOfGame, SaveStore, SaveStoreError, SaveStoreRegistry, validateSaveFile } from "./save-store";

let root: string;
let backupsDir: string;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nlplayer-backups-"));
    backupsDir = path.join(root, "backups");
    fs.mkdirSync(backupsDir, { recursive: true });
});

afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

/** A store that wrote one slot, so its file carries the gameId the backup check reads. */
function writeSave(gameId: string): void {
    const store = new SaveStore(gameId, path.join(root, SaveStore.fileNameFor(gameId)), backupsDir, "0.0.0-test");
    store.open();
    store.write({
        id: "slot-1",
        savedGame: { meta: { lastSentence: "Hello", lastSpeaker: "Alice" } },
        capture: null,
        metadata: null,
        compatibility: undefined,
        playtimeSeconds: undefined,
    });
    store.close();
}


describe("open", () => {
    it("initializes a missing save file", () => {
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        expect(fs.existsSync(file)).toBe(false);
        store.open();
        expect(fs.existsSync(file)).toBe(true);
        expect(store.summary().count).toBe(0);
        store.close();
    });

    it.each([
        ["zero-byte", () => fs.writeFileSync(fileForTest(), "")],
        ["empty SQLite database", () => {
            const database = new Database(fileForTest());
            try {
                database.exec("CREATE TABLE seed (value TEXT); DROP TABLE seed;");
            } finally {
                database.close();
            }
        }],
    ])("rejects an existing %s without modifying it", (_label, writeFile) => {
        writeFile();
        const file = fileForTest();
        const before = fs.readFileSync(file);
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        expect(() => store.open()).toThrowError(expect.objectContaining({ code: "corrupt" }));
        expect(store.isOpen()).toBe(false);
        expect(fs.existsSync(file)).toBe(true);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
    });
});

function fileForTest(): string {
    return path.join(root, SaveStore.fileNameFor(gameId));
}

describe("save import validation", () => {
    it.each([
        ["key", "CREATE TABLE meta (value TEXT NOT NULL)"],
        ["value", "CREATE TABLE meta (key TEXT PRIMARY KEY)"],
    ])("rejects a meta table missing %s", (_name, schema) => {
        const candidate = createSave(root);
        const database = new Database(candidate);
        try {
            database.exec(`DROP TABLE meta; ${schema}`);
        } finally {
            database.close();
        }
        expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "corrupt" }));
    });

    it.each(slotColumns.map((column) => [column.split(" ")[0], column]))(
        "rejects an empty slots table missing %s",
        (_name, missingColumn) => {
            const columns = slotColumns.filter((column) => column !== missingColumn);
            const candidate = createSave(root, { slots: `CREATE TABLE slots (${columns.join(", ")})` });
            expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "corrupt" }));
        },
    );

    it.each([
        ["meta", { meta: "CREATE TABLE meta (key TEXT, value TEXT NOT NULL)" }],
        ["slots", { slots: `CREATE TABLE slots (${slotColumns.join(", ").replace("id TEXT PRIMARY KEY", "id TEXT")})` }],
        ["persistence", { persistence: "CREATE TABLE persistence (key TEXT, value_json TEXT NOT NULL)" }],
    ])("rejects %s without a unique key", (_name, options) => {
        const candidate = createSave(root, options);
        expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "corrupt" }));
    });

    it.each([
        ["an integer slot id", { slots: `CREATE TABLE slots (${slotColumns.join(", ").replace("id TEXT PRIMARY KEY", "id INTEGER PRIMARY KEY")})` }],
        ["a non-null capture", { slots: `CREATE TABLE slots (${slotColumns.join(", ").replace("capture BLOB", "capture BLOB NOT NULL")})` }],
        ["an extra required column", { slots: `CREATE TABLE slots (${slotColumns.join(", ")}, extra TEXT NOT NULL)` }],
        ["an extra column with a failing default", { slots: `CREATE TABLE slots (${slotColumns.join(", ")}, extra TEXT DEFAULT (abs(-9223372036854775808)))` }],
        ["an extra generated column", { slots: `CREATE TABLE slots (${slotColumns.join(", ")}, extra TEXT GENERATED ALWAYS AS (id) VIRTUAL)` }],
        ["a slot check constraint", { slots: `CREATE TABLE slots (${slotColumns.join(", ")}, CHECK (id <> 'slot-1'))` }],
        ["a slot foreign key", { slots: `CREATE TABLE slots (${slotColumns.join(", ").replace("id TEXT PRIMARY KEY", "id TEXT PRIMARY KEY REFERENCES meta(key)")})` }],
        ["a case-insensitive slot key", { slots: `CREATE TABLE slots (${slotColumns.join(", ").replace("id TEXT PRIMARY KEY", "id TEXT COLLATE NOCASE PRIMARY KEY")})` }],
        ["an integer persistence value", { persistence: "CREATE TABLE persistence (key TEXT PRIMARY KEY, value_json INTEGER NOT NULL)" }],
    ])("rejects a schema with %s", (_name, options) => {
        const candidate = createSave(root, options);
        expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "corrupt" }));
    });

    it.each([
        ["trigger", "CREATE TRIGGER reject_slot BEFORE INSERT ON slots BEGIN SELECT RAISE(ABORT, 'no'); END"],
        ["unique index", "CREATE UNIQUE INDEX unique_header ON slots(header_json)"],
        ["expression index", "CREATE INDEX expression_index ON slots(abs(-9223372036854775808))"],
        ["partial index", "CREATE INDEX partial_index ON slots(id) WHERE id = 'slot-1'"],
        ["conflicting index name", "CREATE TABLE slots_updated_at (id TEXT)"],
        ["incoming foreign key", "CREATE TABLE other (slot_id TEXT REFERENCES slots(id))"],
    ])("rejects an extra %s on a save table", (_name, sql) => {
        const candidate = createSave(root);
        const database = new Database(candidate);
        try {
            database.exec(sql);
        } finally {
            database.close();
        }
        expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "corrupt" }));
    });

    it.each([
        ["table", null],
        ["key", "CREATE TABLE persistence (value_json TEXT NOT NULL)"],
        ["value_json", "CREATE TABLE persistence (key TEXT PRIMARY KEY)"],
    ])("rejects a current save missing the persistence %s", (_name, persistence) => {
        const candidate = createSave(root, { persistence });
        expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "corrupt" }));
    });

    it("refuses an incomplete import and keeps the existing save intact", () => {
        const store = new SaveStore(gameId, path.join(root, SaveStore.fileNameFor(gameId)), backupsDir, "0.0.0-test").open();
        try {
            store.write({
                id: "slot-1",
                savedGame: { meta: { lastSentence: "Existing progress" } },
                capture: null,
                metadata: null,
                compatibility: undefined,
                playtimeSeconds: undefined,
            });
            store.setPersistence("chapter", 3);
            const candidate = createSave(root, { slots: "CREATE TABLE slots (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL)" });
            expect(() => store.importFrom(candidate)).toThrowError(expect.objectContaining({ code: "corrupt" }));
            expect(store.read("slot-1")?.savedGame).toEqual({ meta: { lastSentence: "Existing progress" } });
            expect(store.getPersistence("chapter")).toBe(3);
            expect(fs.readdirSync(backupsDir)).toEqual([]);
            store.close();
            store.open();
            expect(store.read("slot-1")?.savedGame).toEqual({ meta: { lastSentence: "Existing progress" } });
            expect(store.getPersistence("chapter")).toBe(3);
        } finally {
            store.close();
        }
    });

    it("identifies missing, persistence-only and empty files without assuming a slot exists", () => {
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const store = new SaveStore(gameId, file, backupsDir, "test");
        try {
            expect(store.listForLauncher()).toEqual({ headers: [], fileState: "absent" });
            expect(fs.existsSync(file)).toBe(false);
            store.setPersistence("seen", null);
            expect(store.listForLauncher()).toEqual({ headers: [], fileState: "persistence" });
            store.removePersistence("seen");
            expect(store.listForLauncher()).toEqual({ headers: [], fileState: "empty" });
        } finally {
            store.close();
        }
    });

    it("uses the same ID order for simultaneous saves in summaries and lists", () => {
        writeSave(gameId);
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const database = new Database(file);
        try {
            database.exec(`INSERT INTO slots SELECT 'a', json_set(header_json, '$.id', 'a'),
                saved_game_json, capture, capture_mime, updated_at FROM slots WHERE id = 'slot-1'`);
        } finally {
            database.close();
        }
        const store = new SaveStore(gameId, file, backupsDir, "version");
        expect(store.summary().latestSaveId).toBe("a");
        expect(validateSaveFile(file, gameId).latestSaveId).toBe("a");
        expect(store.listHeaders().map(header => header.id)).toEqual(["a", "slot-1"]);
    });

    it.each([true, false])("marks damaged persistence even with slots present (%s)", (withSlot) => {
        if (withSlot) writeSave(gameId);
        const store = new SaveStoreRegistry(root, "test").get(gameId);
        store.setPersistence("good", null);
        store.setPersistence("bad", 1);
        store.close();
        new Database(store.filePath).exec("UPDATE persistence SET value_json='{' WHERE key='bad'").close();
        const listing = store.listForLauncher();
        expect(listing.fileState).toBe("incomplete");
        expect(listing.headers.map(header => header.id)).toEqual(withSlot ? ["slot-1"] : []);
        expect(store.getAllPersistence()).toEqual({ good: null });
    });

    it("offers only readable slots when a neighbouring payload is damaged", () => {
        writeSave(gameId);
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const database = new Database(file);
        try {
            database.exec(`INSERT INTO slots SELECT 'a', json_set(header_json, '$.id', 'a'),
                '{', capture, capture_mime, updated_at FROM slots WHERE id = 'slot-1'`);
            database.exec("UPDATE slots SET saved_game_json = 'null' WHERE id = 'slot-1'");
        } finally {
            database.close();
        }
        const listing = new SaveStoreRegistry(root, "test").get(gameId).listForLauncher();
        expect(listing.fileState).toBe("incomplete");
        expect(listing.headers.map(header => header.id)).toEqual(["slot-1"]);
    });

    it("rejects an invalid candidate payload before creating a backup", () => {
        writeSave(gameId);
        const store = new SaveStore(gameId, path.join(root, "live.nlsave"), backupsDir, "version");
        store.setPersistence("existing", true);
        store.close();
        const candidate = path.join(root, SaveStore.fileNameFor(gameId));
        const database = new Database(candidate);
        try {
            database.exec("UPDATE slots SET saved_game_json = '{'");
        } finally {
            database.close();
        }
        expect(() => store.importFrom(candidate)).toThrowError(expect.objectContaining({ code: "corrupt" }));
        expect(fs.readdirSync(backupsDir)).toEqual([]);
        expect(store.getPersistence("existing")).toBe(true);
    });

    it("keeps persistence intact when the backup directory is blocked", () => {
        const blocked = path.join(root, "blocked");
        fs.writeFileSync(blocked, "keep");
        const store = new SaveStore(gameId, path.join(root, "live.nlsave"), blocked, "version");
        store.setPersistence("seen", true);
        store.close();
        const before = fs.readFileSync(store.filePath);
        const candidate = path.join(root, "candidate.nlsave");
        new SaveStore(gameId, candidate, backupsDir, "first").open().close();
        expect(() => store.importFrom(candidate)).toThrow();
        expect(fs.readFileSync(store.filePath)).toEqual(before);
        expect(store.getPersistence("seen")).toBe(true);
        expect(fs.readFileSync(blocked, "utf8")).toBe("keep");
    });

    it("preserves the player version if a new connection sees an unsupported index", () => {
        const file = path.join(root, "live.nlsave");
        new SaveStore(gameId, file, backupsDir, "old").open().close();
        const database = new Database(file);
        database.exec("ALTER TABLE persistence ADD COLUMN extra TEXT NOT NULL DEFAULT 'x'");
        database.exec("CREATE UNIQUE INDEX unique_extra ON persistence(extra)");
        database.close();
        const store = new SaveStore(gameId, file, backupsDir, "later");
        expect(() => store.setPersistence("bad", 1)).toThrow(SaveStoreError);
        const reader = new Database(file, { readonly: true });
        try {
            expect(reader.prepare("SELECT value FROM meta WHERE key='lastPlayerVersion'").pluck().get()).toBe("old");
            expect(reader.prepare("SELECT count(*) FROM persistence").pluck().get()).toBe(0);
        } finally {
            reader.close();
        }
    });

    it("preserves newer-version and wrong-game errors", () => {
        const candidate = createSave(root, { version: SAVE_SCHEMA_VERSION + 1 });
        expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "unsupported" }));
        const database = new Database(candidate);
        try {
            database.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
        } finally {
            database.close();
        }
        expect(() => validateSaveFile(candidate, "@a/other")).toThrowError(expect.objectContaining({ code: "conflict" }));
    });
});


describe("import recovery", () => {
    it("quarantines a corrupt live save and publishes a valid import", () => {
        const savesDir = path.join(root, "saves");
        fs.mkdirSync(savesDir, { recursive: true });
        const registry = new SaveStoreRegistry(savesDir, "0.0.0-test");
        try {
            const live = registry.filePathFor(gameId);
            const damaged = Buffer.from("not a sqlite save");
            fs.writeFileSync(live, damaged);
            const candidate = createSave(root);

            expect(registry.importFrom(gameId, candidate).count).toBe(0);
            const store = registry.get(gameId);
            store.write({
                id: "slot-1",
                savedGame: { recovered: true },
                capture: null,
                metadata: null,
                compatibility: undefined,
                playtimeSeconds: undefined,
            });
            expect(store.read("slot-1")?.savedGame).toEqual({ recovered: true });
            store.close();

            const preserved = fs.readdirSync(registry.backupsDirectory).filter(name => name.includes("-corrupt-"));
            expect(preserved).toHaveLength(1);
            expect(preserved[0]).toMatch(/^a__b-corrupt-.*\.nlsave$/);
            expect(fs.readFileSync(path.join(registry.backupsDirectory, preserved[0]!)).equals(damaged)).toBe(true);
            expect(fs.readdirSync(savesDir).filter(name => name.startsWith(".import-"))).toEqual([]);
        } finally {
            registry.closeAll();
        }
    });

    it("restores a damaged live save when publishing the import fails", () => {
        const live = path.join(root, SaveStore.fileNameFor(gameId));
        const damaged = Buffer.from("not a sqlite save");
        fs.writeFileSync(live, damaged);
        const candidate = createSave(root);
        const store = new SaveStore(gameId, live, backupsDir, "0.0.0-test");
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[0]).endsWith(".tmp")) {
                throw new Error("publish failed");
            }
            return realRename(...args);
        });

        expect(() => store.recoverImportFrom(candidate)).toThrow("publish failed");
        expect(fs.readFileSync(live).equals(damaged)).toBe(true);
        expect(fs.readdirSync(backupsDir)).toEqual([]);
        expect(fs.readdirSync(root).filter(name => name.startsWith(".import-"))).toEqual([]);
    });
});

describe("clearAll", () => {
    it("deletes every slot and persistence value but leaves the file usable", () => {
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        store.open();
        for (const id of ["slot-1", "slot-2"]) {
            store.write({
                id,
                savedGame: { meta: { lastSentence: "Hello" } },
                capture: null,
                metadata: null,
                compatibility: undefined,
                playtimeSeconds: undefined,
            });
        }
        store.setPersistence("seen", true);
        expect(store.clearAll()).toEqual({ slots: 2, persistence: 1 });
        expect(store.summary().count).toBe(0);
        expect(store.getAllPersistence()).toEqual({});
        store.close();

        const reopened = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        reopened.open();
        expect(reopened.listHeaders()).toEqual([]);
        reopened.close();
    });
});

describe("isBackupOfGame", () => {
    it("recognises a game's own backup", () => {
        writeSave("@a/b");
        const backup = path.join(backupsDir, "a__b-2026-12-05_00-00-00-000-abc123.nlsave");
        fs.copyFileSync(path.join(root, SaveStore.fileNameFor("@a/b")), backup);
        expect(isBackupOfGame(backup, "@a/b")).toBe(true);
    });

    it("keeps a backup whose name only shares the prefix", () => {
        writeSave("@a/b");
        writeSave("@a/b-extra");
        const other = path.join(backupsDir, "a__b-extra-2026-12-05_00-00-00-000-def456.nlsave");
        fs.copyFileSync(path.join(root, SaveStore.fileNameFor("@a/b-extra")), other);
        expect(isBackupOfGame(other, "@a/b")).toBe(false);
        expect(isBackupOfGame(other, "@a/b-extra")).toBe(true);
    });

    it("claims nothing for a file that is not a save", () => {
        const stray = path.join(backupsDir, "notes.txt");
        fs.writeFileSync(stray, "not a save");
        expect(isBackupOfGame(stray, "@a/b")).toBe(false);
        expect(isBackupOfGame(path.join(backupsDir, "missing.nlsave"), "@a/b")).toBe(false);
    });
});

describe("exportTo", () => {
    it("refuses to export over another game's save file", () => {
        writeSave("@a/b");
        writeSave("@a/b-extra");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const victim = path.join(root, SaveStore.fileNameFor("@a/b-extra"));
        const before = fs.readFileSync(victim);
        expect(() => store.exportTo(victim)).toThrow(SaveStoreError);
        expect(fs.readFileSync(victim).equals(before)).toBe(true);
        store.close();
    });

    it("keeps an earlier export intact when its name is reused", () => {
        writeSave("@a/b");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const directory = path.join(root, "out");
        fs.mkdirSync(directory);
        const destination = path.join(directory, "export.nlsave");
        store.exportTo(destination);
        const before = fs.readFileSync(destination);
        store.setPersistence("unlock", true);
        expect(() => store.exportTo(destination)).toThrow(SaveStoreError);
        expect(fs.readFileSync(destination)).toEqual(before);
        expect(validateSaveFile(destination, "@a/b").count).toBe(1);
        expect(isBackupOfGame(destination, "@a/b")).toBe(false);
        store.close();
    });

    it("preserves an existing ordinary file", () => {
        writeSave("@a/b");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const destination = path.join(root, "notes.txt");
        fs.writeFileSync(destination, "not a save");
        expect(() => store.exportTo(destination)).toThrow(SaveStoreError);
        expect(fs.readFileSync(destination, "utf8")).toBe("not a save");
        store.close();
    });
});

describe("save file lifecycle", () => {
    const gameId = "@a/b";

    it("leaves a missing game file absent across reads, polling, deletes and failed exports", () => {
        const registry = new SaveStoreRegistry(root, "test");
        const store = registry.get(gameId);
        expect(registry.peek(gameId).count).toBe(0);
        expect(store.listHeaders()).toEqual([]);
        expect(store.read("x")).toBeNull();
        expect(store.readPreviewDataUrl("x")).toBeNull();
        expect(store.getPersistence("seen")).toBeNull();
        expect(store.getAllPersistence()).toEqual({});
        expect(store.delete("x")).toBe(false);
        store.removePersistence("seen");
        expect(store.clearAll()).toEqual({ slots: 0, persistence: 0 });
        expect(() => store.exportTo(path.join(root, "out.txt"))).toThrow(SaveStoreError);
        expect(store.isOpen()).toBe(false);
        expect(fs.readdirSync(root)).toEqual(["backups"]);
    });

    it.each(["", "-wal", "-shm", "-journal", ".old-unique"])("preserves an empty file or pending companion %s", (suffix) => {
        const store = new SaveStoreRegistry(root, "test").get(gameId);
        fs.writeFileSync(store.filePath + suffix, "");
        expect(() => store.summary()).toThrow(SaveStoreError);
        expect(() => store.setPersistence("x", true)).toThrow(SaveStoreError);
        expect(fs.existsSync(store.filePath)).toBe(!suffix);
        expect(fs.statSync(store.filePath + suffix).size).toBe(0);
    });

    it.each(["DELETE FROM meta WHERE key='gameId'", "INSERT INTO meta VALUES ('gameId ', '@a/b')",
        "UPDATE meta SET value=CAST(value AS BLOB) WHERE key='gameId'", "DROP TABLE slots; CREATE VIEW slots AS SELECT 1"])(
        "keeps an ambiguous source unchanged after %s", (sql) => {
            writeSave(gameId);
            const store = new SaveStoreRegistry(root, "later").get(gameId);
            new Database(store.filePath).exec(sql).close();
            const before = fs.readFileSync(store.filePath);
            expect(() => store.summary()).toThrow(SaveStoreError);
            expect(() => store.setPersistence("key", true)).toThrow(SaveStoreError);
            expect(fs.readFileSync(store.filePath)).toEqual(before);
        },
    );

    it("exports complete empty and persistence-only files without rewriting their metadata", () => {
        const store = new SaveStoreRegistry(root, "first").get(gameId);
        store.open().close();
        const reader = new SaveStoreRegistry(root, "later").get(gameId);
        const out = path.join(root, "out");
        fs.mkdirSync(out);
        for (const name of ["empty", "persistence"]) {
            if (name === "persistence") {
                store.setPersistence("seen", null);
                store.close();
                expect(reader.getAllPersistence()).toEqual({ seen: null });
            }
            const before = fs.readFileSync(store.filePath);
            const destination = path.join(out, name + ".nlsave");
            reader.exportTo(destination);
            expect(validateSaveFile(destination, gameId).count).toBe(0);
            expect(reader.isOpen()).toBe(false);
            expect(fs.readFileSync(store.filePath)).toEqual(before);
        }
    });

    it("protects the full managed namespace, occupied aliases and sidecars", () => {
        writeSave(gameId);
        const store = new SaveStoreRegistry(root, "test").get(gameId);
        const alias = path.join(root, "alias");
        fs.symlinkSync(backupsDir, alias, "junction");
        fs.mkdirSync(path.join(backupsDir, "nested"));
        fs.writeFileSync(path.join(root, "file-journal"), "needed");
        fs.linkSync(store.filePath, path.join(root, "link"));
        expect(() => store.summary()).toThrow(SaveStoreError);
        fs.unlinkSync(path.join(root, "link"));
        for (const target of ["other.NLSAVE", "x.nlsave-wal", "alias/name", "backups/nested/name", "file"]) {
            const destination = path.join(root, target);
            expect(() => store.exportTo(destination)).toThrow(SaveStoreError);
            expect(fs.existsSync(destination)).toBe(false);
        }
    });
});


describe("snapshot manifests", () => {
    it.each([
        "UPDATE slots SET saved_game_json='{' WHERE id='slot-1'",
        "UPDATE slots SET updated_at=0 WHERE id='slot-1'",
        "UPDATE slots SET capture=x'00' WHERE id='slot-1'",
        "UPDATE persistence SET value_json='{'",
        "UPDATE persistence SET value_json=CAST(value_json AS BLOB)",
        "UPDATE meta SET value='2' WHERE key='schemaVersion'",
    ])("stops before output on %s", (sql) => {
        writeSave(gameId);
        const store = new SaveStoreRegistry(root, "test").get(gameId);
        store.write({ id: "newest", savedGame: {}, capture: null, metadata: null, compatibility: null, playtimeSeconds: null });
        store.setPersistence("key", null);
        store.close();
        new Database(store.filePath).exec(sql).close();
        const out = path.join(root, "out");
        fs.mkdirSync(out);
        expect(() => store.exportTo(path.join(out, "copy.nlsave"))).toThrow(SaveStoreError);
        expect(fs.readdirSync(out)).toEqual([]);
    });

    it("detects payload, screenshot and persistence changes with the same counts and timestamps", () => {
        writeSave(gameId);
        const database = new Database(path.join(root, SaveStore.fileNameFor(gameId)));
        try {
            const manifest = database.transaction(() => saveManifest(database, gameId));
            database.exec("INSERT INTO persistence VALUES ('key','1'); UPDATE slots SET capture=x'01', capture_mime='image/png'");
            const hashes = [manifest()];
            for (const sql of [
                "UPDATE slots SET capture=x'02'",
                "UPDATE slots SET saved_game_json=replace(saved_game_json, 'Hello', 'World')",
                "UPDATE persistence SET value_json='2'",
            ]) {
                database.exec(sql);
                hashes.push(manifest());
            }
            expect(new Set(hashes).size).toBe(4);
        } finally {
            database.close();
        }
    });
});


describe("save health in a pinned read view", () => {
    function fixture() {
        writeSave(gameId);
        const store = new SaveStore(gameId, path.join(root, SaveStore.fileNameFor(gameId)), backupsDir, "test");
        store.setPersistence("key", null);
        return store;
    }

    function change(store: SaveStore, sql: string) {
        const db = new Database(store.filePath);
        try { db.exec(sql); } finally { db.close(); }
    }

    it.each([
        ["bad header", "UPDATE slots SET header_json='{'", "payloadOnly"],
        ["bare slot", "UPDATE slots SET saved_game_json='!'", "damaged"],
        ["invalid slot bytes", "UPDATE slots SET saved_game_json=CAST(X'22FF22' AS TEXT)", "damaged"],
        ["bare value", "UPDATE persistence SET value_json='!'", "invalidPersistence"],
        ["invalid persistence bytes", "UPDATE persistence SET value_json=CAST(X'22FF22' AS TEXT)", "invalidPersistence"],
        ["capture pair", "UPDATE slots SET capture=X'01'", "captureIssues"],
        ["capture mime", "UPDATE slots SET capture=X'01', capture_mime='image/unknown'", "captureIssues"],
        ["timestamp", "UPDATE slots SET updated_at=updated_at+1", "payloadOnly"],
        ["missing header", "ALTER TABLE slots DROP COLUMN header_json", "payloadOnly"],
        ["missing time", "DELETE FROM meta WHERE key='createdAt'", "metadata"],
        ["negative", "PRAGMA user_version=-1", "version"],
        ["different version", "UPDATE meta SET value='2' WHERE key='schemaVersion'", "version"],
        ["wrong id", "UPDATE meta SET value='@other/game' WHERE key='gameId'", "identity"],
        ["missing id", "DELETE FROM meta WHERE key='gameId'", "identity"],
        ["binary id", "UPDATE meta SET value=CAST(value AS BLOB) WHERE key='gameId'", "identity"],
        ["no meta", "DROP TABLE meta", "identity"],
        ["no slots", "DROP TABLE slots", "slots"],
        ["no persistence", "DROP TABLE persistence", "persistence"],
        ["trigger", "CREATE TRIGGER extra AFTER INSERT ON persistence BEGIN DELETE FROM slots; END", "structure"],
        ["wrong column", "DROP INDEX slots_updated_at; CREATE INDEX slots_updated_at ON slots(id DESC)", "index"],
        ["ascending", "DROP INDEX slots_updated_at; CREATE INDEX slots_updated_at ON slots(updated_at ASC)", "index"],
        ["extra unique", "CREATE UNIQUE INDEX extra ON slots(header_json)", "index"],
        ["no primary key", "DROP TABLE persistence; CREATE TABLE persistence(key TEXT, value_json TEXT NOT NULL)", "structure"],
        ["nocase", "DROP TABLE persistence; CREATE TABLE persistence(key TEXT COLLATE NOCASE PRIMARY KEY, value_json TEXT NOT NULL)", "index"],
        ["constraint", "DROP TABLE persistence; CREATE TABLE persistence(key TEXT PRIMARY KEY, value_json TEXT NOT NULL CHECK(length(key)>0))", "structure"],
        ["SQL null", "ALTER TABLE slots RENAME TO old; CREATE TABLE slots AS SELECT id,header_json,NULL AS saved_game_json,capture,capture_mime,updated_at FROM old; DROP TABLE old", "damaged"],
    ])("preserves the original on %s even with an open store", (_, sql, issue) => {
        const store = fixture();
        const output = path.join(root, "export.db");
        try {
            change(store, sql);
            const original = fs.readFileSync(store.filePath);
            const { fileState, headers, evidence } = store.listForLauncher();
            expect(fileState).toBe("incomplete");
            if (["damaged", "payloadOnly", "captureIssues", "invalidPersistence"].includes(issue)) {
                expect(evidence).toMatchObject({ [issue]: 1 });
            } else expect(evidence?.issues).toContain(issue);
            if (issue === "identity" || issue === "version") {
                expect(headers).toEqual([]);
                expect(evidence).toMatchObject({ readable: 1, validPersistence: 1 });
                expect(() => store.read("slot-1")).toThrow(SaveStoreError);
            }
            if (issue === "slots") expect(evidence).toMatchObject({ slotsComplete: false, validPersistence: 1 });
            if (issue === "persistence") expect(evidence).toMatchObject({ persistenceComplete: false, readable: 1 });
            if (issue === "captureIssues") expect(store.read("slot-1")?.savedGame).toBeDefined();
            if (issue === "damaged" || issue === "payloadOnly") {
                expect(store.summary().count).toBe(0);
                expect(() => store.read("slot-1")).toThrow(SaveStoreError);
            }
            if (issue === "invalidPersistence") expect(() => store.getPersistence("key")).toThrow(SaveStoreError);
            expect(() => store.setPersistence("probe", 41)).toThrow(SaveStoreError);
            expect(() => store.clearAll()).toThrow(SaveStoreError);
            expect(() => store.exportTo(output)).toThrow(SaveStoreError);
            expect(fs.existsSync(output)).toBe(false);
            store.close();
            expect(() => store.open()).toThrow(SaveStoreError);
            expect(fs.readFileSync(store.filePath).equals(original)).toBe(true);
        } finally { store.close(); }
    });

    it.each([true, false])("verifies the secondary index page even when empty=%s", empty => {
        const store = fixture();
        if (empty) store.clearAll();
        store.close();
        const db = new Database(store.filePath);
        const page = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='slots_updated_at'").pluck().get() as number;
        const offset = (page - 1) * (db.pragma("page_size", { simple: true }) as number);
        db.close();
        const damaged = fs.readFileSync(store.filePath);
        damaged[offset] = 0;
        fs.writeFileSync(store.filePath, damaged);
        const listing = store.listForLauncher();
        expect(listing.fileState).toBe("incomplete");
        expect(listing.evidence?.issues).toContain("integrity");
        expect(listing.evidence?.readable).toBe(empty ? 0 : 1);
        expect(() => store.setPersistence("probe", 41)).toThrow(SaveStoreError);
        expect(fs.readFileSync(store.filePath).equals(damaged)).toBe(true);
    });

    it("keeps JSON null, quoted punctuation and a real replacement character without a secondary index", () => {
        const store = fixture();
        try {
            change(store, `DROP INDEX slots_updated_at; UPDATE slots SET saved_game_json='null';
                INSERT INTO persistence VALUES ('bang','"!"'), ('replacement', CAST(X'22EFBFBD22' AS TEXT))`);
            expect(store.read("slot-1")?.savedGame).toBeNull();
            expect(store.getAllPersistence()).toEqual({ key: null, bang: "!", replacement: "�" });
            store.setPersistence("probe", 41);
            store.exportTo(path.join(root, "ok.db"));
        } finally { store.close(); }
    });

    it("reports an exclusive lock and retries the same file after release", () => {
        const store = fixture();
        const db = new Database(store.filePath);
        try {
            db.exec("BEGIN EXCLUSIVE");
            expect(() => store.setPersistence("probe", 41)).toThrow(expect.objectContaining({ code: "busy" }));
            expect(() => store.listForLauncher()).toThrow(expect.objectContaining({ code: "busy" }));
            db.exec("ROLLBACK");
            store.setPersistence("probe", 41);
            store.exportTo(path.join(root, "ok.db"));
        } finally { db.close(); store.close(); }
    }, 20000);

    it("leaves a standalone WAL file without sidecars during inspection", () => {
        const store = fixture();
        store.close();
        change(store, "PRAGMA journal_mode=WAL");
        const before = fs.readFileSync(store.filePath);
        const names = fs.readdirSync(root);
        expect(() => store.listForLauncher()).toThrow(SaveStoreError);
        expect(() => validateSaveFile(store.filePath, gameId)).toThrow(SaveStoreError);
        expect(() => store.open()).toThrow(SaveStoreError);
        expect(fs.readdirSync(root)).toEqual(names);
        expect(fs.readFileSync(store.filePath).equals(before)).toBe(true);
    });

    it("keeps a lower bound when a later leaf page is unreadable", () => {
        const store = fixture();
        store.close();
        const db = new Database(store.filePath);
        db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<120)
            INSERT INTO persistence SELECT 'item-'||i, json_quote(hex(zeroblob(100))) FROM n`);
        const page = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='persistence'").pluck().get() as number;
        const size = db.pragma("page_size", { simple: true }) as number;
        db.close();
        const bytes = fs.readFileSync(store.filePath);
        const leaf = bytes.readUInt32BE((page - 1) * size + 8);
        bytes[(leaf - 1) * size] = 0;
        fs.writeFileSync(store.filePath, bytes);
        const listing = store.listForLauncher();
        expect(listing.evidence).toMatchObject({ readable: 1, persistenceComplete: false });
        expect(listing.evidence!.validPersistence).toBeGreaterThan(0);
        expect(listing.evidence!.validPersistence).toBeLessThan(121);
        expect(() => store.setPersistence("probe", 41)).toThrow(SaveStoreError);
        expect(fs.readFileSync(store.filePath).equals(bytes)).toBe(true);
    });
});

describe("managed save removal", () => {
    function setup() {
        writeSave(gameId);
        const registry = new SaveStoreRegistry(root, "1");
        const source = registry.filePathFor(gameId);
        const backup = path.join(backupsDir, "a__b-20240101.nlsave");
        fs.copyFileSync(source, backup);
        return { registry, source, backup };
    }

    it("removes official backups and keeps same-owner temporary files and copies", () => {
        const { registry, source, backup } = setup();
        const moved = path.join(backupsDir, "a__b-relocated-20260228-135959-2.nlsave");
        fs.copyFileSync(source, moved);
        const copies = [backup + ".tmp", backup + ".pending.nlsave", path.join(backupsDir, "a__b-20260229.nlsave"),
            path.join(backupsDir, "copy.nlsave")];
        for (const file of copies) {
            fs.copyFileSync(source, file);
            expect(isBackupOfGame(file, gameId)).toBe(false);
        }
        expect(isBackupOfGame(moved, gameId)).toBe(true);
        expect(registry.prepareRemoval(gameId)()).toBe(true);
        for (const file of [source, backup, moved]) expect(fs.existsSync(file)).toBe(false);
        for (const file of copies) expect(validateSaveFile(file, gameId).count).toBe(1);
    });

    it.each(["replace", "corrupt", "companion", "other", "linked", "added"])("preserves the set on %s", (change) => {
        const { registry, source, backup } = setup();
        const remove = registry.prepareRemoval(gameId);
        if (change === "replace") {
            fs.renameSync(backup, backup + ".tmp");
            fs.copyFileSync(source, backup);
        }
        if (change === "corrupt") fs.writeFileSync(backup, "broken");
        if (change === "companion") fs.writeFileSync(backup + "-journal", "pending");
        if (change === "other") {
            writeSave("@a/other");
            fs.copyFileSync(registry.filePathFor("@a/other"), backup);
        }
        if (change === "linked") fs.linkSync(backup, backup + ".link");
        if (change === "added") fs.copyFileSync(source, path.join(backupsDir, "a__b-20240102.nlsave"));
        const before = fs.readFileSync(backup);
        expect(remove).toThrow();
        if (change !== "replace" && change !== "added") {
            expect(isBackupOfGame(backup, gameId)).toBe(false);
            expect(() => registry.prepareRemoval(gameId)).toThrow();
        }
        expect(fs.readFileSync(backup)).toEqual(before);
        expect(validateSaveFile(source, gameId).count).toBe(1);
    });
});


describe("cooperative directory locks", () => {
    function externalLock(directory: string): void {
        fs.writeFileSync(path.join(directory, ".nlplayer-lock"), JSON.stringify({
            pid: 999999, token: "other-writer", startedAt: Date.now(),
        }));
    }

    const writeInput = {
        id: "slot-1",
        savedGame: { meta: { lastSentence: "Hello" } },
        capture: null,
        metadata: null,
        compatibility: undefined,
        playtimeSeconds: undefined,
    };

    it("refuses to open a save while another process holds the saves directory lock", () => {
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        externalLock(root);
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        expect(() => store.open()).toThrow(/Another NarraLeaf operation/);
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(path.join(backupsDir, ".nlplayer-lock"))).toBe(false);
    });

    it("refuses imports while another process holds the backups directory lock and releases its partial locks", () => {
        writeSave(gameId);
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        const candidate = createSave(root);
        const before = fs.readFileSync(file);
        externalLock(backupsDir);
        expect(() => store.importFrom(candidate)).toThrow(/Another NarraLeaf operation/);
        expect(fs.existsSync(path.join(root, ".nlplayer-lock"))).toBe(false);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(store.listHeaders().map(header => header.id)).toEqual(["slot-1"]);
        fs.unlinkSync(path.join(backupsDir, ".nlplayer-lock"));
        store.importFrom(candidate);
        expect(store.listHeaders()).toEqual([]);
    });

    it("refuses import while locked and leaves the live save intact", () => {
        writeSave(gameId);
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const before = fs.readFileSync(file);
        const candidate = createSave(root);
        externalLock(root);
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        expect(() => store.importFrom(candidate)).toThrow(/Another NarraLeaf operation/);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(fs.readdirSync(root).filter(name => name.startsWith(".import-"))).toEqual([]);
    });

    it("locks export destinations and preserves an absent destination on contention", () => {
        writeSave(gameId);
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const exportDir = path.join(root, "exports");
        fs.mkdirSync(exportDir);
        const destination = path.join(exportDir, "a__b-20261201.nlsave");
        externalLock(exportDir);
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        expect(() => store.exportTo(destination)).toThrow(/Another NarraLeaf operation/);
        expect(fs.existsSync(destination)).toBe(false);
        fs.unlinkSync(path.join(exportDir, ".nlplayer-lock"));
        store.exportTo(destination);
        expect(isBackupOfGame(destination, gameId)).toBe(true);
    });

    it("leaves no lock files after normal operations", () => {
        writeSave(gameId);
        const store = new SaveStore(gameId, path.join(root, SaveStore.fileNameFor(gameId)), backupsDir, "0.0.0-test");
        store.write(writeInput);
        store.setPersistence("seen", true);
        store.summary();
        const exportDir = path.join(root, "exports");
        fs.mkdirSync(exportDir);
        store.exportTo(path.join(exportDir, "export.nlsave"));
        expect(fs.existsSync(path.join(root, ".nlplayer-lock"))).toBe(false);
        expect(fs.existsSync(path.join(backupsDir, ".nlplayer-lock"))).toBe(false);
    });
});
