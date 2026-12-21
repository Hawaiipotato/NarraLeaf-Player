import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SAVE_APPLICATION_ID, SAVE_SCHEMA_VERSION } from "./save-format";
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

const gameId = "@a/b";
const metaSchema = "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";
const slotColumns = [
    "id TEXT PRIMARY KEY",
    "header_json TEXT NOT NULL",
    "saved_game_json TEXT NOT NULL",
    "capture BLOB",
    "capture_mime TEXT",
    "updated_at INTEGER NOT NULL",
];
const persistenceSchema = "CREATE TABLE persistence (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)";

function createSave(options: {
    meta?: string;
    slots?: string;
    persistence?: string | null;
    version?: number;
} = {}): string {
    const filePath = path.join(root, "import.nlsave");
    const database = new Database(filePath);
    try {
        database.pragma(`application_id = ${SAVE_APPLICATION_ID}`);
        database.pragma(`user_version = ${options.version ?? SAVE_SCHEMA_VERSION}`);
        database.exec(options.meta ?? metaSchema);
        database.prepare("INSERT INTO meta (key, value) VALUES ('gameId', ?)").run(gameId);
        database.exec(options.slots ?? `CREATE TABLE slots (${slotColumns.join(", ")})`);
        if (options.persistence !== null) {
            database.exec(options.persistence ?? persistenceSchema);
        }
    } finally {
        database.close();
    }
    return filePath;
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
        const candidate = createSave();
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
            const candidate = createSave({ slots: `CREATE TABLE slots (${columns.join(", ")})` });
            expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "corrupt" }));
        },
    );

    it.each([
        ["meta", { meta: "CREATE TABLE meta (key TEXT, value TEXT NOT NULL)" }],
        ["slots", { slots: `CREATE TABLE slots (${slotColumns.join(", ").replace("id TEXT PRIMARY KEY", "id TEXT")})` }],
        ["persistence", { persistence: "CREATE TABLE persistence (key TEXT, value_json TEXT NOT NULL)" }],
    ])("rejects %s without a unique key", (_name, options) => {
        const candidate = createSave(options);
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
        const candidate = createSave(options);
        expect(() => validateSaveFile(candidate, gameId)).toThrowError(expect.objectContaining({ code: "corrupt" }));
    });

    it("imports a save whose extra column carries a default, and writes to it", () => {
        const candidate = createSave({
            slots: `CREATE TABLE slots (${slotColumns.join(", ")}, extra TEXT NOT NULL DEFAULT 'x')`,
        });
        const store = new SaveStore(gameId, path.join(root, "live.nlsave"), backupsDir, "0.0.0-test");
        store.open();
        expect(store.importFrom(candidate).count).toBe(0);
        store.write({
            id: "slot-1",
            savedGame: { meta: { lastSentence: "Hello" } },
            capture: null,
            metadata: null,
            compatibility: undefined,
            playtimeSeconds: undefined,
        });
        expect(store.listHeaders().map(header => header.id)).toEqual(["slot-1"]);
        store.close();
    });

    it.each([
        ["trigger", "CREATE TRIGGER reject_slot BEFORE INSERT ON slots BEGIN SELECT RAISE(ABORT, 'no'); END"],
        ["unique index", "CREATE UNIQUE INDEX unique_header ON slots(header_json)"],
        ["expression index", "CREATE INDEX expression_index ON slots(abs(-9223372036854775808))"],
        ["partial index", "CREATE INDEX partial_index ON slots(id) WHERE id = 'slot-1'"],
        ["conflicting index name", "CREATE TABLE slots_updated_at (id TEXT)"],
        ["incoming foreign key", "CREATE TABLE other (slot_id TEXT REFERENCES slots(id))"],
    ])("rejects an extra %s on a save table", (_name, sql) => {
        const candidate = createSave();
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
        const candidate = createSave({ persistence });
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
            const candidate = createSave({ slots: "CREATE TABLE slots (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL)" });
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

    it("removes the temporary copy when copying the selected save fails", () => {
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test").open();
        try {
            store.write({
                id: "slot-1",
                savedGame: { meta: { lastSentence: "Existing progress" } },
                capture: null,
                metadata: null,
                compatibility: undefined,
                playtimeSeconds: undefined,
            });
            const candidate = createSave();
            const realCopy = fs.copyFileSync;
            vi.spyOn(fs, "copyFileSync").mockImplementation((...args: Parameters<typeof fs.copyFileSync>) => {
                if (String(args[1]).includes(".import-")) {
                    fs.writeFileSync(args[1], "partial import");
                    throw new Error("copy interrupted");
                }
                return realCopy(...args);
            });

            expect(() => store.importFrom(candidate)).toThrow("copy interrupted");
            expect(fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(".import-"))).toEqual([]);
            expect(store.read("slot-1")?.savedGame).toEqual({ meta: { lastSentence: "Existing progress" } });
        } finally {
            store.close();
        }
    });

    it("imports an older save and creates its missing persistence table", () => {
        const candidate = createSave({
            version: 0,
            meta: "CREATE TABLE meta (key TEXT UNIQUE, value TEXT NOT NULL)",
            slots: `CREATE TABLE slots (${slotColumns.join(", ").replace("id TEXT PRIMARY KEY", "id TEXT UNIQUE")}, legacy TEXT, "check" TEXT)`,
            persistence: null,
        });
        const store = new SaveStore(gameId, path.join(root, SaveStore.fileNameFor(gameId)), backupsDir, "0.0.0-test").open();
        try {
            expect(validateSaveFile(candidate, gameId).count).toBe(0);
            expect(store.importFrom(candidate).count).toBe(0);
            store.write({
                id: "slot-1",
                savedGame: { chapter: 3 },
                capture: null,
                metadata: null,
                compatibility: undefined,
                playtimeSeconds: undefined,
            });
            expect(store.read("slot-1")?.savedGame).toEqual({ chapter: 3 });
            store.setPersistence("chapter", 3);
            expect(store.getPersistence("chapter")).toBe(3);
        } finally {
            store.close();
        }
    });

    it("imports the desktop Player fixture with its slots and persistence", () => {
        const fixtureGameId = "@narraleaf/fixture";
        const candidate = fileURLToPath(new URL("../../../../fixtures/saves/desktop.nlsave", import.meta.url));
        const store = new SaveStore(
            fixtureGameId,
            path.join(root, SaveStore.fileNameFor(fixtureGameId)),
            backupsDir,
            "0.0.0-test",
        ).open();
        try {
            expect(store.importFrom(candidate)).toMatchObject({
                count: 2,
                latestSaveId: "@autosave.0",
                latestLine: "Autosaved line",
            });
            expect(store.read("slot-1")).toMatchObject({
                metadata: { capture: expect.stringMatching(/^data:image\/png;base64,/) },
                savedGame: { state: { chapter: 2, flags: [true, false] } },
            });
            expect(store.getAllPersistence()).toEqual({ volume: 0.8, seen: { endings: ["a", "b"] } });
        } finally {
            store.close();
        }
    });

    it("preserves newer-version and wrong-game errors", () => {
        const candidate = createSave({ version: SAVE_SCHEMA_VERSION + 1 });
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
        const live = registry.filePathFor(gameId);
        const damaged = Buffer.from("not a sqlite save");
        fs.writeFileSync(live, damaged);
        const candidate = createSave();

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
    });

    it("restores a damaged live save when publishing the import fails", () => {
        const live = path.join(root, SaveStore.fileNameFor(gameId));
        const damaged = Buffer.from("not a sqlite save");
        fs.writeFileSync(live, damaged);
        const candidate = createSave();
        const store = new SaveStore(gameId, live, backupsDir, "0.0.0-test");
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[0]).endsWith(".tmp")) {
                throw new Error("publish failed");
            }
            return realRename(...args);
        });

        expect(() => store.importFrom(candidate)).toThrow("publish failed");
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

    it("exports over its own earlier export", () => {
        writeSave("@a/b");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const destination = path.join(root, "export.nlsave");
        store.exportTo(destination);
        expect(() => store.exportTo(destination)).not.toThrow();
        expect(isBackupOfGame(destination, "@a/b")).toBe(true);
        store.close();
    });

    it("exports over a file that is not a save", () => {
        writeSave("@a/b");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const destination = path.join(root, "notes.txt");
        fs.writeFileSync(destination, "not a save");
        expect(() => store.exportTo(destination)).not.toThrow();
        expect(isBackupOfGame(destination, "@a/b")).toBe(true);
        store.close();
    });

    it("preserves the previous export when VACUUM INTO fails with SQLITE_BUSY", () => {
        writeSave("@a/b");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const destination = path.join(root, "export.nlsave");
        const previous = Buffer.from("previous export");
        fs.writeFileSync(destination, previous);
        const realExec = Database.prototype.exec;
        vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, sql: string) {
            if (sql.startsWith("VACUUM INTO")) {
                throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
            }
            return realExec.call(this, sql);
        });

        expect(() => store.exportTo(destination)).toThrowError(expect.objectContaining({ code: "SQLITE_BUSY" }));
        expect(fs.readFileSync(destination).equals(previous)).toBe(true);
        expect(fs.readdirSync(root).filter(name => name.includes(".export.tmp"))).toEqual([]);
        store.close();
    });

    it("preserves the previous export when replacing it fails", () => {
        writeSave("@a/b");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const destination = path.join(root, "export.nlsave");
        const previous = Buffer.from("previous export");
        fs.writeFileSync(destination, previous);
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[0]).endsWith(".export.tmp")) {
                throw Object.assign(new Error("permission denied"), { code: "EACCES" });
            }
            return realRename(...args);
        });

        expect(() => store.exportTo(destination)).toThrowError(expect.objectContaining({ code: "EACCES" }));
        expect(fs.readFileSync(destination).equals(previous)).toBe(true);
        expect(fs.readdirSync(root).filter(name => name.includes(".export.tmp"))).toEqual([]);
        store.close();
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

    it("refuses writes while another process holds the backups directory lock and releases its partial locks", () => {
        writeSave(gameId);
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        externalLock(backupsDir);
        expect(() => store.write({ ...writeInput, id: "slot-2" })).toThrow(/Another NarraLeaf operation/);
        expect(fs.existsSync(path.join(root, ".nlplayer-lock"))).toBe(false);
        fs.unlinkSync(path.join(backupsDir, ".nlplayer-lock"));
        expect(store.listHeaders().map(header => header.id)).toEqual(["slot-1"]);
    });

    it("refuses import while locked and leaves the live save intact", () => {
        writeSave(gameId);
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const before = fs.readFileSync(file);
        const candidate = createSave();
        externalLock(root);
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        expect(() => store.importFrom(candidate)).toThrow(/Another NarraLeaf operation/);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(fs.readdirSync(root).filter(name => name.startsWith(".import-"))).toEqual([]);
    });

    it("locks export destinations and preserves an existing destination on contention", () => {
        writeSave(gameId);
        const file = path.join(root, SaveStore.fileNameFor(gameId));
        const exportDir = path.join(root, "exports");
        fs.mkdirSync(exportDir);
        const destination = path.join(exportDir, "export.nlsave");
        fs.writeFileSync(destination, "existing");
        externalLock(exportDir);
        const store = new SaveStore(gameId, file, backupsDir, "0.0.0-test");
        expect(() => store.exportTo(destination)).toThrow(/Another NarraLeaf operation/);
        expect(fs.readFileSync(destination, "utf8")).toBe("existing");
        expect(fs.existsSync(path.join(root, ".nlplayer-lock"))).toBe(false);
        expect(fs.existsSync(path.join(backupsDir, ".nlplayer-lock"))).toBe(false);
        fs.unlinkSync(path.join(exportDir, ".nlplayer-lock"));
        expect(() => store.exportTo(destination)).not.toThrow();
        expect(isBackupOfGame(destination, gameId)).toBe(true);
    });

    it("leaves no lock files after normal operations", () => {
        writeSave(gameId);
        const store = new SaveStore(gameId, path.join(root, SaveStore.fileNameFor(gameId)), backupsDir, "0.0.0-test");
        store.write(writeInput);
        store.setPersistence("seen", true);
        store.summary();
        store.exportTo(path.join(root, "export.nlsave"));
        expect(fs.existsSync(path.join(root, ".nlplayer-lock"))).toBe(false);
        expect(fs.existsSync(path.join(backupsDir, ".nlplayer-lock"))).toBe(false);
    });
});
