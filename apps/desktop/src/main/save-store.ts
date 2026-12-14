import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { SaveFileState } from "@narraleaf/player-launcher-protocol";
import type { PlayerSaveHeader, PlayerSaveRecord } from "@narraleaf/player-protocol";
import {
    buildStoredRecord,
    MAX_PERSISTENCE_VALUE_BYTES,
    MAX_SAVED_GAME_JSON_BYTES,
    captureToDataUrl,
    headerToPublic,
    headerToSaveRecord,
    normalizeJsonValue,
    normalizePlaytimeSeconds,
    normalizeSaveId,
    normalizeUserMetadata,
    parseCaptureDataUrl,
    parseStoredHeader,
    readCompatibilityStamp,
    SAVE_APPLICATION_ID,
    SAVE_FILE_EXTENSION,
    SAVE_SCHEMA_VERSION,
    SaveInputError,
    type StoredSaveHeader,
} from "./save-format";
import { t } from "./i18n";
import { saveManifest } from "./save-manifest";
import { backupsDirFor, isDirectoryAvailable } from "./save-location";

/**
 * One `.nlsave` file: saves, screenshots and persistence for one gameId.
 *
 * The file is ordinary SQLite with a known `application_id`, so a reader can tell a wrong file
 * (`application_id` mismatch) from a damaged one (`integrity_check`). Journal mode is DELETE, not
 * WAL: the platform file browsers on iOS expose `Documents/Saves`, and a player who copies the
 * `.nlsave` away must not silently leave the last few autosaves behind in `-wal` sidecars.
 */

export type SaveStoreErrorCode = "corrupt" | "unsupported" | "io" | "conflict";

export class SaveStoreError extends Error {
    constructor(readonly code: SaveStoreErrorCode, message: string) {
        super(message);
        this.name = "SaveStoreError";
    }
}

export type SaveSummary = {
    count: number;
    latestUpdatedAt: string | null;
    latestSaveId: string | null;
    /** From the newest slot's header, for the live tile. */
    latestLine: string | null;
    latestSpeaker: string | null;
};

export class SaveStore {
    private database: Database.Database | null = null;

    constructor(
        readonly gameId: string,
        readonly filePath: string,
        private readonly backupsDir: string,
        private readonly playerVersion: string,
    ) {}

    static fileNameFor(gameId: string): string {
        const [publisher = "", game = ""] = gameId.replace(/^@/, "").split("/");
        return `${publisher}__${game}${SAVE_FILE_EXTENSION}`;
    }

    open(): this {
        if (!this.database) {
            this.mutate(() => undefined);
        }
        return this;
    }

    private mutate<T>(write: (database: Database.Database) => T, allowCreate = true): T {
        const isNew = !this.hasSource();
        if (this.database) {
            return this.database.transaction(write).immediate(this.database);
        }
        if (isNew && !allowCreate) {
            throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
        }
        let database: Database.Database;
        try {
            database = new Database(this.filePath, { fileMustExist: !isNew });
        } catch (error) {
            throw new SaveStoreError("io", `无法打开存档文件：${error instanceof Error ? error.message : String(error)}`);
        }
        try {
            if (!isNew) {
                verifyDatabaseIdentity(database, this.gameId);
                verifyImportSchema(database, database.pragma("user_version", { simple: true }) as number);
            }
            if (!isNew && database.pragma("journal_mode", { simple: true }) !== "delete") {
                throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
            }
            database.pragma("journal_mode = DELETE");
            database.pragma("synchronous = FULL");
            database.pragma("foreign_keys = ON");
            const result = database.transaction(() => {
                if (isNew) {
                    database.pragma(`application_id = ${SAVE_APPLICATION_ID}`);
                    database.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
                    initializeSchema(database);
                    writeMeta(database, "schemaVersion", String(SAVE_SCHEMA_VERSION));
                    writeMeta(database, "gameId", this.gameId);
                    writeMeta(database, "createdAt", new Date().toISOString());
                } else {
                    initializeSchema(database);
                }
                const currentVersion = database.pragma("user_version", { simple: true }) as number;
                if (currentVersion > SAVE_SCHEMA_VERSION) {
                    throw new SaveStoreError("unsupported", t("errors.saveNewer"));
                }
                if (currentVersion < SAVE_SCHEMA_VERSION) {
                    database.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
                    writeMeta(database, "schemaVersion", String(SAVE_SCHEMA_VERSION));
                }
                writeMeta(database, "lastPlayerVersion", this.playerVersion);
                return write(database);
            }).immediate();
            this.database = database;
            return result;
        } catch (error) {
            database.close();
            if (error instanceof SaveStoreError) {
                throw error;
            }
            throw new SaveStoreError("corrupt", `存档文件无法读取：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    close(): void {
        this.database?.close();
        this.database = null;
    }

    isOpen(): boolean {
        return this.database !== null;
    }

    summary(): SaveSummary {
        return this.readExisting({ count: 0, latestUpdatedAt: null, latestSaveId: null, latestLine: null, latestSpeaker: null }, (database) => {
            const row = database.prepare(
                "SELECT COUNT(*) AS count, MAX(updated_at) AS latest FROM slots NOT INDEXED",
            ).get() as { count: number; latest: number | null };
            let latestSaveId: string | null = null;
            let latestLine: string | null = null;
            let latestSpeaker: string | null = null;
            if (row.latest !== null) {
                const latest = database.prepare(
                    "SELECT id, header_json FROM slots NOT INDEXED ORDER BY updated_at DESC, id COLLATE BINARY LIMIT 1",
                ).get() as { id: string; header_json: string } | undefined;
                latestSaveId = latest?.id ?? null;
                if (latest) {
                    try {
                        const header = parseStoredHeader(JSON.parse(latest.header_json));
                        latestLine = header.line ?? null;
                        latestSpeaker = header.speaker ?? null;
                    } catch {
                        // A damaged header still leaves the slot loadable by id; the tile just shows less.
                    }
                }
            }
            return {
                count: row.count,
                latestUpdatedAt: row.latest === null ? null : new Date(row.latest).toISOString(),
                latestSaveId,
                latestLine,
                latestSpeaker,
            };
        });
    }

    listHeaders(): PlayerSaveHeader[] {
        return this.listForLauncher().headers;
    }

    listForLauncher(): { headers: PlayerSaveHeader[]; fileState: SaveFileState } {
        return this.readExisting<{ headers: PlayerSaveHeader[]; fileState: SaveFileState }>(
            { headers: [], fileState: "absent" },
            (database) => {
                const rows = database.prepare(`
                    SELECT id, CAST(header_json AS BLOB) AS header, CAST(saved_game_json AS BLOB) AS payload,
                        typeof(header_json) = 'text' AND typeof(saved_game_json) = 'text' AS textFields
                    FROM slots NOT INDEXED ORDER BY updated_at DESC, id COLLATE BINARY
                `).iterate() as Iterable<{ id: string; header: Buffer; payload: Buffer; textFields: number }>;
                const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
                const headers: PlayerSaveHeader[] = [];
                let incomplete = false;
                for (const row of rows) {
                    try {
                        if (!row.textFields || row.payload.length > MAX_SAVED_GAME_JSON_BYTES) {
                            incomplete = true;
                            continue;
                        }
                        const header = parseStoredHeader(JSON.parse(decoder.decode(row.header)));
                        JSON.parse(decoder.decode(row.payload));
                        if (header.id === row.id) {
                            headers.push(headerToPublic(header));
                        } else {
                            incomplete = true;
                        }
                    } catch {
                        incomplete = true;
                    }
                }
                const persistence = database.prepare(`
                    SELECT CAST(key AS BLOB) AS name, CAST(value_json AS BLOB) AS value,
                        typeof(key) = 'text' AND typeof(value_json) = 'text' AS textFields
                    FROM persistence NOT INDEXED
                `).iterate() as Iterable<{ name: Buffer; value: Buffer; textFields: number }>;
                let hasPersistence = false;
                for (const row of persistence) {
                    try {
                        if (!row.textFields || row.value.length > MAX_PERSISTENCE_VALUE_BYTES) {
                            incomplete = true;
                            continue;
                        }
                        requirePersistenceKey(decoder.decode(row.name));
                        JSON.parse(decoder.decode(row.value));
                        hasPersistence = true;
                    } catch {
                        incomplete = true;
                    }
                }
                const fileState = incomplete ? "incomplete" : headers.length ? "slots" : hasPersistence ? "persistence" : "empty";
                return { headers, fileState };
            },
        );
    }

    read(id: string): PlayerSaveRecord | null {
        const safeKey = normalizeSaveId(id);
        return this.readExisting(null, (database) => {
            const row = database.prepare(
                "SELECT header_json, saved_game_json, capture, capture_mime FROM slots WHERE id = ?",
            ).get(safeKey) as {
                header_json: string;
                saved_game_json: string;
                capture: Buffer | null;
                capture_mime: string | null;
            } | undefined;
            if (!row) {
                return null;
            }
            const header = parseStoredHeader(JSON.parse(row.header_json));
            if (header.id !== safeKey) {
                throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
            }
            let savedGame: unknown;
            try {
                savedGame = JSON.parse(row.saved_game_json);
            } catch {
                throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
            }
            const capture = row.capture && row.capture_mime
                ? { bytes: row.capture, mime: row.capture_mime }
                : null;
            return headerToSaveRecord(header, savedGame, capture);
        });
    }

    readPreviewDataUrl(id: string): string | null {
        const safeKey = normalizeSaveId(id);
        return this.readExisting(null, (database) => {
            const row = database.prepare(
                "SELECT capture, capture_mime FROM slots WHERE id = ?",
            ).get(safeKey) as { capture: Buffer | null; capture_mime: string | null } | undefined;
            if (!row?.capture || !row.capture_mime) {
                return null;
            }
            return captureToDataUrl({ bytes: row.capture, mime: row.capture_mime });
        });
    }

    write(input: {
        id: unknown;
        savedGame: unknown;
        capture: unknown;
        metadata: unknown;
        compatibility: unknown;
        playtimeSeconds: unknown;
    }): void {
        const id = normalizeSaveId(input.id);
        const capture = parseCaptureDataUrl(input.capture);
        const user = normalizeUserMetadata(input.metadata);
        const compatibility = readCompatibilityStamp(input.compatibility);
        const playtimeSeconds = normalizePlaytimeSeconds(input.playtimeSeconds);
        const record = buildStoredRecord({
            id,
            savedGame: input.savedGame,
            capture,
            user,
            compatibility,
            playtimeSeconds,
            now: new Date().toISOString(),
            previousCreatedAt: null,
        });
        this.mutate((database) => {
            const previous = database.prepare(
                "SELECT header_json FROM slots WHERE id = ?",
            ).get(id) as { header_json: string } | undefined;
            if (previous) {
                try {
                    record.header.createdAt = parseStoredHeader(JSON.parse(previous.header_json)).createdAt;
                } catch {
                    // Keep the new creation time when the previous header cannot be read.
                }
            }
            const statement = database.prepare(`
                INSERT INTO slots (id, header_json, saved_game_json, capture, capture_mime, updated_at)
                VALUES (@id, @header_json, @saved_game_json, @capture, @capture_mime, @updated_at)
                ON CONFLICT(id) DO UPDATE SET
                    header_json = excluded.header_json,
                    saved_game_json = excluded.saved_game_json,
                    capture = excluded.capture,
                    capture_mime = excluded.capture_mime,
                    updated_at = excluded.updated_at
            `);
            statement.run({
                id,
                header_json: JSON.stringify(record.header),
                saved_game_json: record.savedGameJson,
                capture: record.capture ? Buffer.from(record.capture.bytes) : null,
                capture_mime: record.capture?.mime ?? null,
                updated_at: record.updatedAtMs,
            });
        });
    }

    delete(id: string): boolean {
        const safeKey = normalizeSaveId(id);
        if (!this.hasSource()) {
            return false;
        }
        return this.mutate((database) => database.prepare("DELETE FROM slots WHERE id = ?").run(safeKey).changes > 0, false);
    }

    /**
     * Removes every save slot and every persistence value, keeping the file and its identity.
     *
     * Booth mode calls this between players so the next one starts from a clean title screen. The
     * file stays because the game window is about to reopen against the same registry entry.
     */
    clearAll(): { slots: number; persistence: number } {
        if (!this.hasSource()) {
            return { slots: 0, persistence: 0 };
        }
        return this.mutate((database) => {
            const slots = database.prepare("DELETE FROM slots").run().changes;
            const persistence = database.prepare("DELETE FROM persistence").run().changes;
            return { slots, persistence };
        }, false);
    }

    getAllPersistence(): Record<string, unknown> {
        return this.readExisting({}, (database) => {
            const rows = database.prepare("SELECT key, value_json FROM persistence").all() as {
                key: string;
                value_json: string;
            }[];
            const values: Record<string, unknown> = {};
            for (const row of rows) {
                try {
                    values[row.key] = JSON.parse(row.value_json);
                } catch {
                    // Same rule as headers: a damaged entry does not take its neighbours down.
                }
            }
            return values;
        });
    }

    getPersistence(key: string): unknown {
        const safeKey = requirePersistenceKey(key);
        return this.readExisting(null, (database) => {
            const row = database.prepare(
                "SELECT value_json FROM persistence WHERE key = ?",
            ).get(safeKey) as { value_json: string } | undefined;
            if (!row) {
                return null;
            }
            try {
                return JSON.parse(row.value_json);
            } catch {
                return null;
            }
        });
    }

    setPersistence(key: string, value: unknown): void {
        const safeKey = requirePersistenceKey(key);
        const normalized = normalizeJsonValue(value, "persistence value", MAX_PERSISTENCE_VALUE_BYTES);
        this.mutate((database) => {
            database.prepare(`
                INSERT INTO persistence (key, value_json) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
            `).run(safeKey, JSON.stringify(normalized));
        });
    }

    removePersistence(key: string): void {
        const safeKey = requirePersistenceKey(key);
        if (!this.hasSource()) {
            return;
        }
        this.mutate((database) => {
            database.prepare("DELETE FROM persistence WHERE key = ?").run(safeKey);
        }, false);
    }

    /** A consistent copy of the whole file, usable while the game is running. */
    exportTo(destination: string): void {
        const parent = fs.realpathSync(path.dirname(destination));
        const root = fs.realpathSync(path.dirname(this.filePath));
        const name = path.basename(destination).normalize("NFC").toLowerCase();
        const relative = path.relative(root, parent).normalize("NFC").toLowerCase();
        const reserved = relative === "" && (name.endsWith(SAVE_FILE_EXTENSION) || name.includes(".nlsave-")
            || name.endsWith(".tmp") || name.includes(".nlsave.old-"));
        if (reserved || relative.split(path.sep)[0] === "backups" || /[:. ]$/.test(name) || name.includes(":")) {
            throw new SaveStoreError("conflict", t("errors.saveChooseNew"));
        }
        this.copySnapshot(destination);
    }

    private copySnapshot(destination: string, pending?: string): string {
        if (!this.hasSource(pending)) {
            throw new SaveStoreError("io", t("errors.saveMissing"));
        }
        if (entry(destination) || hasCompanions(destination)) {
            throw new SaveStoreError("conflict", t("errors.saveChooseNew"));
        }
        let expected: string;
        const reader = new Database(this.filePath, { readonly: true, fileMustExist: true });
        try {
            expected = reader.transaction(() => {
                if (reader.pragma("journal_mode", { simple: true }) !== "delete") {
                    throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
                }
                const manifest = checkedManifest(reader, this.gameId);
                const database = new Database(this.filePath, { readonly: true, fileMustExist: true });
                try {
                    verifyDatabaseIdentity(database, this.gameId);
                    const literal = destination.replace(/'/g, "''");
                    database.exec(`VACUUM INTO '${literal}'`);
                } finally {
                    database.close();
                }
                return manifest;
            })();
        } finally {
            reader.close();
        }
        validateSaveFile(destination, this.gameId);
        if (fileManifest(destination, this.gameId) !== expected) {
            throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
        }
        return expected;
    }

    /**
     * Replace this game's save file with an imported one.
     *
     * Validation happens on a copy, never on the file the user picked. The live file is backed up
     * with `VACUUM INTO` before it is closed and replaced.
     */
    importFrom(sourcePath: string): SaveSummary {
        const temporary = path.join(path.dirname(this.filePath), `.import-${randomUUID()}.tmp`);
        const hadOld = this.hasSource();
        fs.copyFileSync(sourcePath, temporary, fs.constants.COPYFILE_EXCL);
        try {
            validateSaveFile(temporary, this.gameId);
            const candidate = fileManifest(temporary, this.gameId, "import");
            let backedUp: { path: string; digest: string } | undefined;
            if (hadOld) {
                fs.mkdirSync(this.backupsDir, { recursive: true });
                if (!entry(this.backupsDir)?.isDirectory()) {
                    throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
                }
                const backup = path.join(
                    this.backupsDir,
                    `${path.basename(this.filePath, SAVE_FILE_EXTENSION)}-${timestampForFileName()}-${randomUUID().slice(0, 6)}.nlsave`,
                );
                backedUp = { path: backup, digest: this.copySnapshot(backup, temporary) };
            }
            this.close();
            const oldPath = `${this.filePath}.old-${randomUUID()}`;
            if (this.hasSource(temporary) !== hadOld) {
                throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
            }
            if (fileManifest(temporary, this.gameId, "import") !== candidate) {
                throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
            }
            if (backedUp) {
                if (fileManifest(backedUp.path, this.gameId) !== backedUp.digest
                    || fileManifest(this.filePath, this.gameId) !== backedUp.digest) {
                    throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
                }
                fs.renameSync(this.filePath, oldPath);
            }
            try {
                fs.renameSync(temporary, this.filePath);
            } catch (error) {
                if (hadOld) {
                    fs.renameSync(oldPath, this.filePath);
                }
                throw error;
            }
            if (hadOld) {
                fs.rmSync(oldPath, { force: true });
            }
            this.open();
            return this.summary();
        } finally {
            fs.rmSync(temporary, { force: true });
        }
    }

    private hasSource(pending?: string): boolean {
        const stat = entry(this.filePath);
        const name = path.basename(this.filePath);
        const directory = path.dirname(this.filePath);
        const unresolved = fs.readdirSync(directory).some((item) =>
            item.startsWith(`${name}.old-`) || (item.startsWith(".import-") && item.endsWith(".tmp")
                && path.join(directory, item) !== pending));
        if (unresolved || hasCompanions(this.filePath) || (stat && (!stat.isFile() || stat.nlink !== 1 || !stat.size))
            || (!stat && this.database)) {
            throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
        }
        return !!stat;
    }

    private readExisting<T>(empty: T, read: (database: Database.Database) => T): T {
        if (!this.hasSource()) {
            return empty;
        }
        const database = this.database ?? new Database(this.filePath, { readonly: true, fileMustExist: true });
        try {
            return database.transaction(() => {
                verifyDatabaseIdentity(database, this.gameId);
                return read(database);
            })();
        } finally {
            if (database !== this.database) {
                database.close();
            }
        }
    }
}

function fileManifest(file: string, gameId: string, purpose: "snapshot" | "import" = "snapshot"): string {
    const stat = entry(file);
    if (!stat?.isFile() || stat.nlink !== 1 || hasCompanions(file)) {
        throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
    }
    const database = new Database(file, { readonly: true, fileMustExist: true });
    try {
        return database.transaction(() => checkedManifest(database, gameId, purpose))();
    } finally {
        database.close();
    }
}

function checkedManifest(database: Database.Database, gameId: string, purpose: "snapshot" | "import" = "snapshot"): string {
    try {
        verifyDatabaseIdentity(database, gameId);
        verifyImportSchema(database, database.pragma("user_version", { simple: true }) as number);
        return saveManifest(database, gameId, purpose);
    } catch {
        throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
    }
}

function entry(file: string): fs.Stats | undefined {
    return fs.lstatSync(file, { throwIfNoEntry: false });
}

function hasCompanions(file: string): boolean {
    return ["-wal", "-journal", "-shm"].some((suffix) => !!entry(file + suffix));
}

export class SaveStoreRegistry {
    private readonly stores = new Map<string, SaveStore>();
    private savesDir: string;

    constructor(
        savesDir: string,
        private readonly playerVersion: string,
    ) {
        this.savesDir = savesDir;
    }

    get directory(): string {
        return this.savesDir;
    }

    get backupsDirectory(): string {
        return backupsDirFor(this.savesDir);
    }

    /**
     * Whether the directory exists. A chosen directory on an unplugged drive is reported missing
     * rather than recreated, because a fresh empty folder in its place would quietly start a second
     * set of saves.
     */
    isAvailable(): boolean {
        return isDirectoryAvailable(this.savesDir);
    }

    /** Points at another directory. Closes every open file first; callers move the files. */
    setDirectory(savesDir: string): void {
        this.closeAll();
        this.savesDir = savesDir;
    }

    filePathFor(gameId: string): string {
        return path.join(this.savesDir, SaveStore.fileNameFor(gameId));
    }

    hasFile(gameId: string): boolean {
        return fs.existsSync(this.filePathFor(gameId));
    }

    get(gameId: string): SaveStore {
        const existing = this.stores.get(gameId);
        if (existing) {
            return existing;
        }
        if (!this.isAvailable()) {
            throw new SaveStoreError("io", t("errors.saveLocationUnavailable"));
        }
        const store = new SaveStore(
            gameId,
            this.filePathFor(gameId),
            this.backupsDirectory,
            this.playerVersion,
        );
        this.stores.set(gameId, store);
        return store;
    }

    /** A summary without creating a file for a game that has never saved. */
    peek(gameId: string): SaveSummary {
        return this.get(gameId).summary();
    }

    close(gameId: string): void {
        this.stores.get(gameId)?.close();
        this.stores.delete(gameId);
    }

    closeAll(): void {
        for (const store of this.stores.values()) {
            store.close();
        }
        this.stores.clear();
    }
}

function initializeSchema(database: Database.Database): void {
    database.exec(`
        CREATE TABLE IF NOT EXISTS meta (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS slots (
            id              TEXT PRIMARY KEY,
            header_json     TEXT NOT NULL,
            saved_game_json TEXT NOT NULL,
            capture         BLOB,
            capture_mime    TEXT,
            updated_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS slots_updated_at ON slots(updated_at DESC);
        CREATE TABLE IF NOT EXISTS persistence (
            key        TEXT PRIMARY KEY,
            value_json TEXT NOT NULL
        );
    `);
}

function verifyDatabaseIdentity(database: Database.Database, gameId: string): void {
    const applicationId = database.pragma("application_id", { simple: true }) as number;
    if (applicationId !== SAVE_APPLICATION_ID) {
        throw new SaveStoreError("corrupt", t("errors.saveNotSave"));
    }
    const version = database.pragma("user_version", { simple: true }) as number;
    if (version > SAVE_SCHEMA_VERSION) {
        throw new SaveStoreError("unsupported", t("errors.saveNewer"));
    }
    const tables = database.pragma("main.table_list") as { name: string; type: string }[];
    const required = version < SAVE_SCHEMA_VERSION ? ["meta", "slots"] : ["meta", "slots", "persistence"];
    if (required.some((name) => !tables.some((row) => row.name === name && row.type === "table"))) {
        throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
    }
    if (readMeta(database, "gameId") !== gameId) {
        throw new SaveStoreError("conflict", t("errors.saveWrongGame"));
    }
}

function writeMeta(database: Database.Database, key: string, value: string): void {
    database.prepare(`
        INSERT INTO meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
}

function readMeta(database: Database.Database, key: string): string | null {
    const rows = database.prepare(`
        SELECT CAST(key AS BLOB) AS k, CAST(value AS BLOB) AS v, typeof(key) AS kt, typeof(value) AS vt
        FROM meta NOT INDEXED WHERE rtrim(key) = ? COLLATE NOCASE LIMIT 2
    `).all(key) as { k: Buffer; v: Buffer; kt: string; vt: string }[];
    const row = rows[0];
    if (rows.length !== 1 || !row || row.kt !== "text" || row.vt !== "text" || !row.k.equals(Buffer.from(key))) {
        return null;
    }
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(row.v);
    const indexed = database.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return indexed?.value === value ? value : null;
}

function requirePersistenceKey(value: unknown): string {
    if (typeof value !== "string" || value.length === 0 || value.length > 512) {
        throw new SaveInputError("Invalid persistence key");
    }
    return value;
}

function verifyImportSchema(database: Database.Database, version: number): void {
    const tables = [
        { name: "meta", columns: [["key", "TEXT"], ["value", "TEXT"]] },
        {
            name: "slots",
            columns: [
                ["id", "TEXT"], ["header_json", "TEXT"], ["saved_game_json", "TEXT"],
                ["capture", "BLOB"], ["capture_mime", "TEXT"], ["updated_at", "INTEGER"],
            ],
        },
        { name: "persistence", columns: [["key", "TEXT"], ["value_json", "TEXT"]] },
    ];
    try {
        const otherTables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
        for (const other of otherTables.filter((entry) => !tables.some((table) => table.name === entry.name))) {
            const tableName = other.name.replace(/"/g, '""');
            const foreignKeys = database.pragma(`foreign_key_list("${tableName}")`) as { table: string }[];
            if (foreignKeys.some((key) => tables.some((table) => table.name === key.table.toLowerCase()))) {
                throw new Error("Another table refers to a save table");
            }
        }
        const index = database.prepare("SELECT type, tbl_name FROM sqlite_master WHERE name = 'slots_updated_at' COLLATE NOCASE").get() as
            | { type: string; tbl_name: string }
            | undefined;
        if (index && (index.type !== "index" || index.tbl_name !== "slots")) {
            throw new Error("Invalid save index");
        }
        for (const table of tables) {
            const existing = database.prepare("SELECT type, sql FROM sqlite_master WHERE name = ? COLLATE NOCASE").get(table.name) as
                | { type: string; sql: string | null }
                | undefined;
            if (!existing && table.name === "persistence" && version < SAVE_SCHEMA_VERSION) {
                continue;
            }
            if (existing?.type !== "table" || !existing.sql || !/^CREATE\s+TABLE\b/i.test(existing.sql)) {
                throw new Error("Missing save table");
            }
            // Quoted text and comments can contain CHECK without declaring a constraint.
            const tokens = existing.sql.match(
                /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_][A-Za-z_0-9$]*/g,
            ) ?? [];
            if (tokens.some((token) => token.toUpperCase() === "CHECK")
                || (database.pragma(`foreign_key_list(${table.name})`) as unknown[]).length > 0
                || database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE").get(table.name)) {
                throw new Error("Save table has extra constraints");
            }
            const columns = database.pragma(`table_xinfo(${table.name})`) as {
                name: string;
                type: string;
                notnull: number;
                hidden: number;
                dflt_value: string | null;
            }[];
            for (const [name, type] of table.columns) {
                const column = columns.find((item) => item.name === name);
                if (!column || column.hidden || column.type.toUpperCase() !== type
                    || (table.name === "slots" && (name === "capture" || name === "capture_mime") && column.notnull)) {
                    throw new Error("Invalid save column");
                }
            }
            // An extra column the store never writes is only a problem when a write would fail
            // without a value for it: NOT NULL with no default, or a generated column. One with a
            // default still takes every insert, so an older save that carries one stays importable.
            if (columns.some((column) => !table.columns.some(([name]) => name === column.name) && column.hidden)) {
                throw new Error("Save table has a generated column");
            }
            const names = table.columns.map(([name]) => name);
            const indexes = database.pragma(`index_list(${table.name})`) as { name: string; unique: number; partial: number }[];
            for (const item of indexes) {
                const indexName = item.name.replace(/"/g, '""');
                const keys = (database.pragma(`index_xinfo("${indexName}")`) as {
                    name: string | null;
                    coll: string;
                    key: number;
                }[]).filter((entry) => entry.key);
                if (item.partial || keys.some((key) => key.name === null)
                    || (item.unique && (keys.length !== 1 || keys[0]?.name !== names[0] || keys[0]?.coll !== "BINARY"))) {
                    throw new Error("Save table has an unsupported index");
                }
            }
            const updates = names.slice(1).map((name) => `${name} = excluded.${name}`).join(", ");
            database.prepare(
                `INSERT INTO ${table.name} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) `
                + `ON CONFLICT(${names[0]}) DO UPDATE SET ${updates}`,
            );
            for (const column of columns) {
                if (table.columns.some(([name]) => name === column.name)) {
                    continue;
                }
                // A nullable extra column with no default is left null by the store's inserts.
                // One that declares a default has it evaluated on every insert, so a default that
                // cannot be evaluated fails on the next save and must be refused here.
                if (column.dflt_value !== null && !isUsableDefault(database, column.dflt_value)) {
                    throw new Error("Save table has an unusable column default");
                }
                if (column.notnull && column.dflt_value === null) {
                    throw new Error("Save table has an extra required column");
                }
            }
        }
    } catch {
        throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
    }
}

/**
 * Whether an extra column's default can be evaluated, which is what decides if the store can
 * still insert without naming it. `SELECT` on the expression answers that without writing: a
 * default that overflows or divides by zero fails here, the way it would on the next save.
 */
function isUsableDefault(database: Database.Database, value: string | null): boolean {
    if (value === null) {
        return false;
    }
    try {
        database.prepare(`SELECT ${value.replace(/;\s*$/, "")}`).get();
        return true;
    } catch {
        return false;
    }
}

/** Validate a candidate `.nlsave` without modifying it. */
export function validateSaveFile(filePath: string, expectedGameId: string): SaveSummary {
    let database: Database.Database;
    try {
        database = new Database(filePath, { readonly: true, fileMustExist: true });
    } catch (error) {
        throw new SaveStoreError("corrupt", `无法打开存档文件：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        const applicationId = database.pragma("application_id", { simple: true }) as number;
        if (applicationId !== SAVE_APPLICATION_ID) {
            throw new SaveStoreError("corrupt", t("errors.saveNotSave"));
        }
        const version = database.pragma("user_version", { simple: true }) as number;
        if (version > SAVE_SCHEMA_VERSION) {
            throw new SaveStoreError("unsupported", t("errors.saveNewer"));
        }
        const integrity = database.prepare("PRAGMA integrity_check").pluck().all();
        if (integrity.length !== 1 || integrity[0] !== "ok") {
            throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
        }
        verifyImportSchema(database, version);
        const storedGameId = readMeta(database, "gameId");
        if (storedGameId !== expectedGameId) {
            throw new SaveStoreError("conflict", t("errors.saveWrongGame"));
        }
        const row = database.prepare(
            "SELECT COUNT(*) AS count, MAX(updated_at) AS latest FROM slots NOT INDEXED",
        ).get() as { count: number; latest: number | null };
        let latestSaveId: string | null = null;
        let latestLine: string | null = null;
        let latestSpeaker: string | null = null;
        if (row.latest !== null) {
            const latest = database.prepare(
                "SELECT id, header_json FROM slots NOT INDEXED ORDER BY updated_at DESC, id COLLATE BINARY LIMIT 1",
            ).get() as { id: string; header_json: string } | undefined;
            latestSaveId = latest?.id ?? null;
            if (latest) {
                try {
                    const header = parseStoredHeader(JSON.parse(latest.header_json));
                    latestLine = header.line ?? null;
                    latestSpeaker = header.speaker ?? null;
                } catch {
                    // A damaged header still leaves the slot loadable by id; the tile just shows less.
                }
            }
        }
        return {
            count: row.count,
            latestUpdatedAt: row.latest === null ? null : new Date(row.latest).toISOString(),
            latestSaveId,
            latestLine,
            latestSpeaker,
        };
    } finally {
        database.close();
    }
}

/**
 * Whether a file in the backups directory is a backup of `gameId`'s saves.
 *
 * Backup names start with the save file's stem, and game ids are not delimited inside that stem, so
 * `@a/b` and `@a/b-extra` share the prefix `a__b-`. Reading the `gameId` the backup itself records
 * keeps a game from deleting another game's backups along with its own.
 */
export function isBackupOfGame(filePath: string, gameId: string): boolean {
    return readSaveGameId(filePath) === gameId;
}

/** The gameId a `.nlsave` records, or `null` when the file is not a readable save. */
export function readSaveGameId(filePath: string): string | null {
    let database: Database.Database;
    try {
        database = new Database(filePath, { readonly: true, fileMustExist: true });
    } catch {
        return null;
    }
    try {
        return readMeta(database, "gameId");
    } catch {
        return null;
    } finally {
        database.close();
    }
}

function timestampForFileName(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
}
