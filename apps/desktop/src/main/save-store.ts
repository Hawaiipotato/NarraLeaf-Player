import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { PlayerSaveHeader, PlayerSaveRecord } from "@narraleaf/player-protocol";
import {
    buildStoredRecord,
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

import { removeUnderCooperativeLock, withDirectoryLocks } from "./directory-lock";
import { t } from "./i18n";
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
    /** Whether the file has been validated/opened; the SQLite handle itself is only held under a directory lock. */
    private initialized = false;

    constructor(
        readonly gameId: string,
        readonly filePath: string,
        private readonly backupsDir: string,
        private readonly playerVersion: string,
        private readonly checkLocation?: () => void,
    ) {}

    static fileNameFor(gameId: string): string {
        const [publisher = "", game = ""] = gameId.replace(/^@/, "").split("/");
        return `${publisher}__${game}${SAVE_FILE_EXTENSION}`;
    }

    private withStoreLocks<T>(extraDirectories: readonly string[], fn: () => T): T {
        this.checkLocation?.();
        const directories = [path.dirname(this.filePath), this.backupsDir, ...extraDirectories];
        for (const directory of directories) {
            fs.mkdirSync(directory, { recursive: true });
        }
        return withDirectoryLocks(directories, () => {
            this.checkLocation?.();
            return fn();
        });
    }

    private withDatabase<T>(fn: (database: Database.Database) => T, extraDirectories: readonly string[] = []): T {
        return this.withStoreLocks(extraDirectories, () => {
            const opened = this.database === null;
            if (opened) {
                this.openLocked();
            }
            try {
                return fn(this.database as Database.Database);
            } finally {
                if (opened) {
                    this.closeDatabase();
                }
            }
        });
    }

    private openLocked(): void {
        if (this.database) {
            return;
        }
        const existing = fs.statSync(this.filePath, { throwIfNoEntry: false });
        const isNew = !existing;
        if (!isNew && existing.size === 0) {
            throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
        }
        let database: Database.Database;
        try {
            database = new Database(this.filePath);
        } catch (error) {
            throw new SaveStoreError("io", `无法打开存档文件：${error instanceof Error ? error.message : String(error)}`);
        }
        try {
            database.pragma("journal_mode = DELETE");
            database.pragma("synchronous = NORMAL");
            database.pragma("foreign_keys = ON");
            if (!isNew && isEmptyDatabase(database)) {
                throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
            }
            if (isNew) {
                database.pragma(`application_id = ${SAVE_APPLICATION_ID}`);
                database.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
                initializeSchema(database);
                writeMeta(database, "schemaVersion", String(SAVE_SCHEMA_VERSION));
                writeMeta(database, "gameId", this.gameId);
                writeMeta(database, "createdAt", new Date().toISOString());
            } else {
                verifyDatabaseIdentity(database, this.gameId);
                initializeSchema(database);
            }
            const currentVersion = database.pragma("user_version", { simple: true }) as number;
            if (currentVersion > SAVE_SCHEMA_VERSION) {
                throw new SaveStoreError("unsupported", t("errors.saveNewer"));
            }
            if (currentVersion < SAVE_SCHEMA_VERSION) {
                database.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
            }
            writeMeta(database, "lastPlayerVersion", this.playerVersion);
            this.database = database;
            this.initialized = true;
        } catch (error) {
            database.close();
            if (error instanceof SaveStoreError) {
                throw error;
            }
            throw new SaveStoreError("corrupt", `存档文件无法读取：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** Validate or initialize the file. Disk connections are reopened only inside locked operations. */
    open(): this {
        return this.withDatabase(() => this);
    }

    private closeDatabase(): void {
        this.database?.close();
        this.database = null;
    }

    close(): void {
        this.closeDatabase();
        this.initialized = false;
    }

    isOpen(): boolean {
        return this.initialized;
    }

    summary(): SaveSummary {
        return this.withDatabase(database => {
            const row = database.prepare(
                "SELECT COUNT(*) AS count, MAX(updated_at) AS latest FROM slots",
            ).get() as { count: number; latest: number | null };
            let latestSaveId: string | null = null;
            let latestLine: string | null = null;
            let latestSpeaker: string | null = null;
            if (row.latest !== null) {
                const latest = database.prepare(
                    "SELECT id, header_json FROM slots ORDER BY updated_at DESC LIMIT 1",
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
        return this.withDatabase(database => {
            const rows = database.prepare(
                "SELECT header_json FROM slots ORDER BY updated_at DESC",
            ).all() as { header_json: string }[];
            const headers: PlayerSaveHeader[] = [];
            for (const row of rows) {
                try {
                    headers.push(headerToPublic(parseStoredHeader(JSON.parse(row.header_json))));
                } catch {
                    // One damaged row must not erase the rest of the save list from the UI.
                }
            }
            return headers;
        });
    }

    read(id: string): PlayerSaveRecord | null {
        return this.withDatabase(database => {
            const row = database.prepare(
                "SELECT header_json, saved_game_json, capture, capture_mime FROM slots WHERE id = ?",
            ).get(normalizeSaveId(id)) as {
                header_json: string;
                saved_game_json: string;
                capture: Buffer | null;
                capture_mime: string | null;
            } | undefined;
            if (!row) {
                return null;
            }
            const header = parseStoredHeader(JSON.parse(row.header_json));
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
        return this.withDatabase(database => {
            const row = database.prepare(
                "SELECT capture, capture_mime FROM slots WHERE id = ?",
            ).get(normalizeSaveId(id)) as { capture: Buffer | null; capture_mime: string | null } | undefined;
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
        this.withDatabase(database => {
            const id = normalizeSaveId(input.id);
            const capture = parseCaptureDataUrl(input.capture);
            const user = normalizeUserMetadata(input.metadata);
            const compatibility = readCompatibilityStamp(input.compatibility);
            const playtimeSeconds = normalizePlaytimeSeconds(input.playtimeSeconds);
            const previous = database.prepare(
                "SELECT header_json FROM slots WHERE id = ?",
            ).get(id) as { header_json: string } | undefined;
            let previousCreatedAt: string | null = null;
            if (previous) {
                try {
                    previousCreatedAt = parseStoredHeader(JSON.parse(previous.header_json)).createdAt;
                } catch {
                    previousCreatedAt = null;
                }
            }
            const record = buildStoredRecord({
                id,
                savedGame: input.savedGame,
                capture,
                user,
                compatibility,
                playtimeSeconds,
                now: new Date().toISOString(),
                previousCreatedAt,
            });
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
            database.transaction(() => {
                statement.run({
                    id,
                    header_json: JSON.stringify(record.header),
                    saved_game_json: record.savedGameJson,
                    capture: record.capture ? Buffer.from(record.capture.bytes) : null,
                    capture_mime: record.capture?.mime ?? null,
                    updated_at: record.updatedAtMs,
                });
            })();
        });
    }

    delete(id: string): boolean {
        return this.withDatabase(database => {
            const result = database.prepare("DELETE FROM slots WHERE id = ?").run(normalizeSaveId(id));
            return result.changes > 0;
        });
    }

    /**
     * Removes every save slot and every persistence value, keeping the file and its identity.
     *
     * Booth mode calls this between players so the next one starts from a clean title screen. The
     * file stays because the game window is about to reopen against the same registry entry.
     */
    clearAll(): { slots: number; persistence: number } {
        return this.withDatabase(database => database.transaction(() => {
            const slots = database.prepare("DELETE FROM slots").run().changes;
            const persistence = database.prepare("DELETE FROM persistence").run().changes;
            return { slots, persistence };
        })());
    }

    getAllPersistence(): Record<string, unknown> {
        return this.withDatabase(database => {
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
        return this.withDatabase(database => {
            const row = database.prepare(
                "SELECT value_json FROM persistence WHERE key = ?",
            ).get(requirePersistenceKey(key)) as { value_json: string } | undefined;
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
        this.withDatabase(database => {
            const safeKey = requirePersistenceKey(key);
            const normalized = normalizeJsonValue(value, "persistence value", 5 * 1024 * 1024);
            database.prepare(`
                INSERT INTO persistence (key, value_json) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
            `).run(safeKey, JSON.stringify(normalized));
        });
    }

    removePersistence(key: string): void {
        this.withDatabase(database => {
            database.prepare("DELETE FROM persistence WHERE key = ?").run(requirePersistenceKey(key));
        });
    }

    /** A consistent copy of the whole file, usable while the game is running. */
    exportTo(destination: string): void {
        if (path.resolve(destination) === path.resolve(this.filePath)) {
            throw new SaveStoreError("conflict", t("errors.savePathSelf"));
        }
        this.withDatabase(database => {
            // The save dialog lets a player pick any path, including another game's live save file.
            // Replacing that would destroy the other game's saves, so a destination that already
            // holds a different game's save is refused before anything is removed.
            const owner = readSaveGameId(destination);
            if (owner !== null && owner !== this.gameId) {
                throw new SaveStoreError("conflict", t("errors.saveWrongGame"));
            }
            const directory = path.dirname(destination);
            const temporary = path.join(directory, `.${path.basename(destination)}.${randomUUID()}.export.tmp`);
            try {
                const literal = temporary.replace(/'/g, "''");
                database.exec(`VACUUM INTO '${literal}'`);
                validateSaveFile(temporary, this.gameId);
                syncFile(temporary);
                fs.renameSync(temporary, destination);
                syncDirectory(directory);
            } finally {
                if (fs.lstatSync(temporary, { throwIfNoEntry: false })) {
                    removeUnderCooperativeLock(temporary);
                }
            }
        }, [path.dirname(destination)]);
    }

    /**
     * Replace this game's save file with an imported one.
     *
     * Validation happens on a copy, never on the file the user picked. A healthy live file is
     * backed up with `VACUUM INTO` before it is closed and replaced. A damaged live file cannot be
     * exported, so it is moved into the backups directory as a corrupt recovery copy instead.
     */
    importFrom(sourcePath: string): SaveSummary {
        return this.withStoreLocks([], () => {
            const temporary = path.join(path.dirname(this.filePath), `.import-${randomUUID()}.tmp`);
            try {
                fs.copyFileSync(sourcePath, temporary);
                validateSaveFile(temporary, this.gameId);
                let corruptCopy: string | null = null;
                if (fs.existsSync(this.filePath)) {
                    const stem = path.basename(this.filePath, SAVE_FILE_EXTENSION);
                    const suffix = `${timestampForFileName()}-${randomUUID().slice(0, 6)}`;
                    try {
                        validateSaveFile(this.filePath, this.gameId);
                        const backup = path.join(this.backupsDir, `${stem}-${suffix}.nlsave`);
                        this.exportTo(backup);
                    } catch (error) {
                        if (!(error instanceof SaveStoreError) || error.code !== "corrupt") {
                            throw error;
                        }
                        fs.mkdirSync(this.backupsDir, { recursive: true });
                        corruptCopy = path.join(this.backupsDir, `${stem}-corrupt-${suffix}.nlsave`);
                        this.close();
                        fs.renameSync(this.filePath, corruptCopy);
                    }
                }
                this.close();
                const oldPath = `${this.filePath}.old-${randomUUID()}`;
                const hadOld = fs.existsSync(this.filePath);
                if (hadOld) {
                    fs.renameSync(this.filePath, oldPath);
                }
                try {
                    fs.renameSync(temporary, this.filePath);
                } catch (error) {
                    if (hadOld || corruptCopy) {
                        const restoreFrom = hadOld ? oldPath : corruptCopy;
                        if (restoreFrom) {
                            fs.renameSync(restoreFrom, this.filePath);
                        }
                    }
                    throw error;
                }
                if (hadOld && fs.lstatSync(oldPath, { throwIfNoEntry: false })) {
                    removeUnderCooperativeLock(oldPath);
                }
                return this.summary();
            } finally {
                if (fs.lstatSync(temporary, { throwIfNoEntry: false })) {
                    removeUnderCooperativeLock(temporary);
                }
            }
        });
    }
}

export class SaveStoreRegistry {
    private readonly stores = new Map<string, SaveStore>();
    private savesDir: string;

    constructor(
        savesDir: string,
        private readonly playerVersion: string,
        private readonly resolveDirectory?: () => string | undefined,
    ) {
        this.savesDir = savesDir;
    }

    confirmDirectory(): boolean {
        if (!this.resolveDirectory) return true;
        const directory = this.resolveDirectory();
        if (directory === undefined) return false;
        if (directory !== this.savesDir) this.setDirectory(directory);
        return true;
    }

    get directory(): string {
        this.confirmDirectory();
        return this.savesDir;
    }

    get backupsDirectory(): string {
        return backupsDirFor(this.directory);
    }

    /**
     * Whether the directory exists. A chosen directory on an unplugged drive is reported missing
     * rather than recreated, because a fresh empty folder in its place would quietly start a second
     * set of saves.
     */
    isAvailable(): boolean {
        return this.confirmDirectory() && isDirectoryAvailable(this.savesDir);
    }

    /** Points at another directory. Closes every open file first; callers move the files. */
    setDirectory(savesDir: string): void {
        this.closeAll();
        this.savesDir = savesDir;
    }

    filePathFor(gameId: string): string {
        return path.join(this.directory, SaveStore.fileNameFor(gameId));
    }

    hasFile(gameId: string): boolean {
        return fs.existsSync(this.filePathFor(gameId));
    }

    get(gameId: string): SaveStore {
        if (!this.confirmDirectory()) throw new SaveStoreError("io", t("errors.savesPaused"));
        const directory = this.savesDir;
        const checkLocation = () => {
            if (!this.confirmDirectory()) throw new SaveStoreError("io", t("errors.savesPaused"));
            if (directory !== this.savesDir) throw new SaveStoreError("io", t("errors.saveLocationUnavailable"));
        };
        const existing = this.stores.get(gameId);
        if (existing) {
            return existing.open();
        }
        if (!this.isAvailable()) {
            throw new SaveStoreError("io", t("errors.saveLocationUnavailable"));
        }
        const store = new SaveStore(
            gameId,
            this.filePathFor(gameId),
            this.backupsDirectory,
            this.playerVersion,
            checkLocation,
        ).open();
        this.stores.set(gameId, store);
        return store;
    }

    /**
     * Import without opening the current live file first.
     *
     * `get()` validates the live save, which is the right default for reads and launches. Import is
     * also the recovery path when that file is corrupt, so it must let `SaveStore.importFrom()`
     * quarantine the damaged file and publish the already validated replacement.
     */
    importFrom(gameId: string, sourcePath: string): SaveSummary {
        if (!this.confirmDirectory()) throw new SaveStoreError("io", t("errors.savesPaused"));
        const directory = this.savesDir;
        const checkLocation = () => {
            if (!this.confirmDirectory()) throw new SaveStoreError("io", t("errors.savesPaused"));
            if (directory !== this.savesDir) throw new SaveStoreError("io", t("errors.saveLocationUnavailable"));
        };
        if (!this.isAvailable()) {
            throw new SaveStoreError("io", t("errors.saveLocationUnavailable"));
        }
        const store = this.stores.get(gameId) ?? new SaveStore(
            gameId,
            this.filePathFor(gameId),
            this.backupsDirectory,
            this.playerVersion,
            checkLocation,
        );
        const summary = store.importFrom(sourcePath);
        this.stores.set(gameId, store);
        return summary;
    }

    /** A summary without creating a file for a game that has never saved. */
    peek(gameId: string): SaveSummary {
        if (!this.hasFile(gameId)) {
            return { count: 0, latestUpdatedAt: null, latestSaveId: null, latestLine: null, latestSpeaker: null };
        }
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

function isEmptyDatabase(database: Database.Database): boolean {
    const row = database.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).get() as { count: number };
    return row.count === 0;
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
    const storedGameId = readMeta(database, "gameId");
    if (storedGameId !== null && storedGameId !== gameId) {
        throw new SaveStoreError("conflict", t("errors.saveWrongGame"));
    }
    if (!storedGameId) {
        writeMeta(database, "gameId", gameId);
    }
    writeMeta(database, "schemaVersion", String(SAVE_SCHEMA_VERSION));
}

function writeMeta(database: Database.Database, key: string, value: string): void {
    if (readMeta(database, key) === value) return;
    database.prepare(`
        INSERT INTO meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
}

function readMeta(database: Database.Database, key: string): string | null {
    const row = database.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
        | { value: string }
        | undefined;
    return row?.value ?? null;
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
        const integrity = database.pragma("integrity_check", { simple: true }) as string;
        if (integrity !== "ok") {
            throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
        }
        verifyImportSchema(database, version);
        const storedGameId = readMeta(database, "gameId");
        if (storedGameId !== expectedGameId) {
            throw new SaveStoreError("conflict", t("errors.saveWrongGame"));
        }
        const row = database.prepare(
            "SELECT COUNT(*) AS count, MAX(updated_at) AS latest FROM slots",
        ).get() as { count: number; latest: number | null };
        let latestSaveId: string | null = null;
        let latestLine: string | null = null;
        let latestSpeaker: string | null = null;
        if (row.latest !== null) {
            const latest = database.prepare(
                "SELECT id, header_json FROM slots ORDER BY updated_at DESC LIMIT 1",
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
    } catch (error) {
        if (error instanceof SaveStoreError) {
            throw error;
        }
        throw new SaveStoreError("corrupt", `存档文件无法读取：${error instanceof Error ? error.message : String(error)}`);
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

function syncFile(filePath: string): void {
    const descriptor = fs.openSync(filePath, "r+");
    try {
        fs.fsyncSync(descriptor);
    } finally {
        fs.closeSync(descriptor);
    }
}

function syncDirectory(directory: string): void {
    if (process.platform === "win32") {
        return;
    }
    try {
        const descriptor = fs.openSync(directory, "r");
        try {
            fs.fsyncSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
    } catch {
        // Directory fsync is a durability enhancement where the platform supports it.
    }
}
