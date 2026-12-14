import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { SaveEvidence, SaveFileState } from "@narraleaf/player-launcher-protocol";
import type { PlayerSaveHeader, PlayerSaveRecord } from "@narraleaf/player-protocol";
import {
    buildStoredRecord,
    MAX_PERSISTENCE_VALUE_BYTES,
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
import { SaveOperations, type SaveVersion, type SaveProof } from "./save-operations";
import { t } from "./i18n";
import { columns, extraColumns, tables, type Table } from "./save-schema";
import { inspectSave, saveManifest, currentIdentity, readSlot, readPersistence } from "./save-manifest";
import { backupsDirFor, isDirectoryAvailable } from "./save-paths";

/**
 * One `.nlsave` file: saves, screenshots and persistence for one gameId.
 *
 * The file is ordinary SQLite with a known `application_id`, so a reader can tell a wrong file
 * (`application_id` mismatch) from a damaged one (`integrity_check`). Journal mode is DELETE, not
 * WAL: the platform file browsers on iOS expose `Documents/Saves`, and a player who copies the
 * `.nlsave` away must not silently leave the last few autosaves behind in `-wal` sidecars.
 */

export type SaveStoreErrorCode = "busy" | "corrupt" | "unsupported" | "io" | "conflict";

export class SaveStoreError extends Error {
    constructor(readonly code: SaveStoreErrorCode, message: string, readonly details: string[] = []) {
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

type GameState = { commits: number; lifecycle: number; selection: number; running?: boolean };

function conflict(): never {
    throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
}

function fileId(file: string): string {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) conflict();
    return `${stat.dev}:${stat.ino}`;
}

function syncPath(file: string): void {
    const fd = fs.openSync(file, process.platform === "win32" ? "r+" : "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Only for closed output files. Live SQLite connections own their file locks. */
function fingerprint(file: string): string {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const fd = fs.openSync(file, "r");
    try {
        for (;;) {
            const length = fs.readSync(fd, buffer);
            if (!length) return hash.digest("hex");
            hash.update(buffer.subarray(0, length));
        }
    } finally { fs.closeSync(fd); }
}

function outputProof(file: string, gameId: string, expected: string): SaveProof {
    const directory = objectKey(path.dirname(file), true);
    const identity = objectKey(file);
    const sha256 = fingerprint(file);
    const manifest = fileManifest(file, gameId);
    if (manifest !== expected || directory !== objectKey(path.dirname(file), true)
        || identity !== objectKey(file) || sha256 !== fingerprint(file)) conflict();
    return { directory, identity, sha256, manifest };
}

function checkOutput(file: string, gameId: string, proof: SaveProof): void {
    const actual = outputProof(file, gameId, proof.manifest);
    if (actual.directory !== proof.directory || actual.identity !== proof.identity || actual.sha256 !== proof.sha256) conflict();
}

function openWriter(file: string, create: boolean) {
    const db = new Database(file, { fileMustExist: !create });
    try {
        if (create) db.pragma("journal_mode = DELETE");
        db.pragma("synchronous = FULL");
        db.pragma("foreign_keys = ON");
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

export class SaveStore {
    private boundId: string | null = null;
    private readonly rootId: string;
    private database: Database.Database | null = null;

    constructor(
        readonly gameId: string,
        readonly filePath: string,
        private readonly backupsDir: string,
        private readonly playerVersion: string,
        private readonly operations = new SaveOperations(path.join(path.dirname(filePath), ".save-operations")),
        private readonly state: GameState = { commits: 0, lifecycle: 0, selection: 0 },
        private readonly installation: () => string | null = () => null,
        private readonly generation: () => number = () => 0,
        private readonly committed: () => void = () => {},
        private readonly openElsewhere: (id: string) => boolean = () => false,
    ) {
        this.rootId = objectKey(path.dirname(filePath), true);
        this.rootGeneration = generation();
        this.lifecycle = state.lifecycle;
        this.installedVersion = installation();
    }

    private readonly rootGeneration: number;
    private readonly lifecycle: number;
    private readonly installedVersion: string | null;

    private version(): SaveVersion {
        const present = this.hasSource();
        return {
            gameId: this.gameId, installation: this.installation(), lifecycle: this.state.lifecycle,
            root: path.dirname(this.filePath), rootId: this.rootId, rootGeneration: this.rootGeneration,
            main: this.filePath, fileId: present ? fileId(this.filePath) : null, commits: this.state.commits,
        };
    }

    /** Consume a dialog result once, even if the final checks fail. */
    select(purpose: "export" | "import") {
        if (purpose === "import" && this.state.running) conflict();
        const version = this.version();
        const request = ++this.state.selection;
        const previous = version.fileId && objectKey(this.filePath);
        return () => {
            if (request !== this.state.selection) conflict();
            this.state.selection++;
            const current = this.version();
            if (purpose === "export") version.commits = current.commits;
            if (JSON.stringify(current) !== JSON.stringify(version)
                || (purpose !== "export" && previous && previous !== objectKey(this.filePath))) conflict();
            return this;
        };
    }

    static fileNameFor(gameId: string): string {
        const [publisher = "", game = ""] = gameId.replace(/^@/, "").split("/");
        return `${publisher}__${game}${SAVE_FILE_EXTENSION}`;
    }

    open(): this {
        this.mutate(() => undefined);
        return this;
    }

    private mutate<T>(write: (database: Database.Database) => T, allowCreate = true): T {
        const isNew = !this.hasSource();
        if (isNew && !allowCreate) throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
        let database = this.database;
        try {
            const operation = isNew ? this.operations.begin({
                kind: "create", target: this.filePath, parent: this.rootId, version: this.version(),
            }) : undefined;
            operation?.writing();
            if (!database) {
                if (!isNew) validateCurrent(this.filePath, this.gameId);
                if (isNew && (entry(this.filePath) || hasCompanions(this.filePath))) conflict();
                database = openWriter(this.filePath, isNew);
            }
            const identity = fileId(this.filePath);
            operation?.identify(identity);
            let expected = "";
            const db = database;
            const result = db.transaction(() => {
                if (db.pragma("synchronous", { simple: true }) !== 2 || db.pragma("foreign_keys", { simple: true }) !== 1) {
                    throw new SaveStoreError("io", t("errors.saveReadFailed"));
                }
                if (isNew) {
                    db.pragma(`application_id = ${SAVE_APPLICATION_ID}`);
                    db.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
                    initializeSchema(db);
                    writeMeta(db, "gameId", this.gameId);
                    writeMeta(db, "schemaVersion", String(SAVE_SCHEMA_VERSION));
                    writeMeta(db, "createdAt", new Date().toISOString());
                } else {
                    requireComplete(inspectSave(db, this.gameId));
                }
                if (!this.database) writeMeta(db, "lastPlayerVersion", this.playerVersion);
                const value = write(db);
                requireComplete(inspectSave(db, this.gameId));
                if (operation) expected = checkedManifest(db, this.gameId);
                if (identity !== fileId(this.filePath)) conflict();
                return value;
            }).immediate();
            this.state.commits++;
            this.committed();
            if (operation) {
                db.close();
                database = null;
                operation.written(identity, expected);
                const proof = this.verifyOutput(this.filePath, identity, this.rootId, expected, operation);
                database = openWriter(this.filePath, false);
                if (objectKey(this.filePath) !== proof.identity) conflict();
                operation.checked(proof);
            }
            this.boundId = identity;
            this.database = database;
            return result;
        } catch (error) {
            if (database !== this.database) database?.close();
            throw storeError(error);
        }
    }

    close(): void {
        this.database?.close();
        this.database = null;
        this.boundId = null;
    }

    isOpen(): boolean {
        return this.database !== null;
    }

    summary(): SaveSummary {
        return this.readExisting(summarize([]), db => summarize(inspectSave(db, this.gameId).headers));
    }

    listHeaders(): PlayerSaveHeader[] {
        return this.readExisting([], db => inspectSave(db, this.gameId).headers.map(headerToPublic));
    }

    listForLauncher(): SaveListing {
        return this.readExisting<SaveListing>({ headers: [], fileState: "absent" }, db => {
            const { headers, evidence } = inspectSave(db, this.gameId);
            const visible = headers.map(headerToPublic);
            if (evidence.issues.length) return { headers: visible, fileState: "incomplete", evidence };
            return { headers: visible, fileState: visible.length ? "slots" : evidence.validPersistence ? "persistence" : "empty" };
        }, true);
    }

    read(id: string): PlayerSaveRecord | null {
        const safeKey = normalizeSaveId(id);
        return this.readExisting(null, db => {
            const slot = readSlot(db, safeKey);
            return slot ? headerToSaveRecord(slot.header, slot.payload, slot.capture) : null;
        });
    }

    readPreviewDataUrl(id: string): string | null {
        const safeKey = normalizeSaveId(id);
        return this.readExisting(null, db => {
            const capture = readSlot(db, safeKey)?.capture;
            return capture ? captureToDataUrl(capture) : null;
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
            if (previous) record.header.createdAt = parseStoredHeader(JSON.parse(previous.header_json)).createdAt;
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
        return this.readExisting({}, db => Object.fromEntries(readPersistence(db)));
    }

    getPersistence(key: string): unknown {
        const safeKey = requirePersistenceKey(key);
        return this.readExisting(null, db => readPersistence(db, safeKey).get(safeKey) ?? null);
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
        try {
            const privateDir = this.operations.directory;
            if (entry(privateDir) && within(parent, fs.realpathSync(privateDir))) conflict();
            this.createSnapshot(destination, this.version());
        } catch (error) {
            throw storeError(error);
        }
    }

    private verifyOutput(file: string, id: string, parent: string, expected: string,
        operation: ReturnType<SaveOperations["begin"]>): SaveProof {
        if (parent !== objectKey(path.dirname(file), true) || id !== fileId(file) || hasCompanions(file)) conflict();
        syncPath(file);
        if (process.platform !== "win32") syncPath(path.dirname(file));
        operation.synced();
        const proof = outputProof(file, this.gameId, expected);
        if (proof.directory !== parent || id !== fileId(file)) conflict();
        return proof;
    }

    private createSnapshot(destination: string, version: SaveVersion, candidateId?: string) {
        if (!version.fileId) throw new SaveStoreError("io", t("errors.saveMissing"));
        if (this.operations.pending().some(op => op.target === destination)) throw recoveryConflict([destination]);
        if (entry(destination) || hasCompanions(destination)) {
            throw new SaveStoreError("conflict", t("errors.saveChooseNew"));
        }
        const parent = objectKey(path.dirname(destination), true);
        const reader = new Database(this.filePath, { readonly: true, fileMustExist: true });
        const take = reader.transaction(() => {
            // DELETE mode holds the read view across both the manifest scan and the copier's read.
            if (reader.pragma("journal_mode", { simple: true }) !== "delete") conflict();
            const manifest = checkedManifest(reader, this.gameId);
            const operation = this.operations.begin({
                ...(candidateId ? { kind: "backup", candidateId } : { kind: "export" }),
                version, parent, target: destination, sourceManifest: manifest,
            });
            operation.writing();
            if (fileId(this.filePath) !== version.fileId || entry(destination) || hasCompanions(destination)
                || objectKey(path.dirname(destination), true) !== parent) conflict();
            const copier = new Database(this.filePath, { readonly: true, fileMustExist: true });
            try {
                verifyDatabaseIdentity(copier, this.gameId);
                copier.prepare("VACUUM INTO ?").run(destination);
                if (fileId(this.filePath) !== version.fileId) conflict();
            } finally { copier.close(); }
            return { manifest, operation, id: fileId(destination) };
        });
        const result = (() => {
            try { return take(); } finally { reader.close(); }
        })();
        const { manifest, operation, id } = result;
        operation.written(id, manifest);
        const proof = this.verifyOutput(destination, id, parent, manifest, operation);
        operation.checked(proof);
        return { path: destination, proof };
    }

    /** Inspect a private copy so that a legacy upgrade never writes to the selected source. */
    private inspectCandidate(source: string, version: SaveVersion) {
        const pending = this.operations.pending().filter(op => op.target === source
            || (op.version.gameId === this.gameId && (op.kind === "candidate" || op.kind === "backup")));
        const unresolved = [...pending.map(op => op.target), ...this.operations.interruptedCopies()];
        if (unresolved.length) throw recoveryConflict(unresolved);
        if (within(source, this.operations.directory) || /\.tmp$|\.nlsave\.old-|\.relocating$/i.test(source)) conflict();
        const sourceKey = objectKey(source);
        if (version.fileId === fileId(source)) conflict();
        if (this.openElsewhere(fileId(source))) conflict();
        validateSaveFile(source, this.gameId);
        const sha256 = fingerprint(source);
        const expected = fileManifest(source, this.gameId, "import");
        const directory = this.operations.directory;
        this.operations.initialize();
        const temporary = path.join(directory, `.import-${randomUUID()}.tmp`);
        const parent = objectKey(directory, true);
        const operation = this.operations.begin({
            kind: "candidate", target: temporary, parent, version, sourceManifest: expected,
            source: { path: source, identity: sourceKey, sha256 },
        });
        operation.writing();
        fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
        const id = fileId(temporary);
        operation.identify(id);
        if (sourceKey !== objectKey(source) || sha256 !== fingerprint(temporary)
            || fileManifest(temporary, this.gameId, "import") !== expected) conflict();
        upgradeLegacyCopy(temporary, this.gameId, this.playerVersion);
        const manifest = fileManifest(temporary, this.gameId);
        operation.written(id, manifest);
        const proof = this.verifyOutput(temporary, id, parent, manifest, operation);
        operation.checked(proof);
        return { path: temporary, proof, id: operation.id };
    }

    /** Backups are independently useful. Switching the main name requires continuous exclusion. */
    importFrom(sourcePath: string): never {
        try {
            if (this.state.running) conflict();
            const request = ++this.state.selection;
            const version = this.version();
            const candidate = this.inspectCandidate(sourcePath, version);
            const checkVersion = () => {
                if (request !== this.state.selection || JSON.stringify(version) !== JSON.stringify(this.version())) conflict();
            };
            checkVersion();
            let backup;
            if (version.fileId) {
                if (!entry(this.backupsDir)) {
                    fs.mkdirSync(this.backupsDir);
                    if (process.platform !== "win32") syncPath(path.dirname(this.backupsDir));
                }
                checkBackupDirectory(this.backupsDir);
                const name = `${path.basename(this.filePath, SAVE_FILE_EXTENSION)}-${timestampForFileName()}-${randomUUID().slice(0, 6)}.nlsave`;
                backup = this.createSnapshot(path.join(this.backupsDir, name), version, candidate.id);
            }
            checkVersion();
            this.close();
            checkVersion();
            checkOutput(candidate.path, this.gameId, candidate.proof);
            if (backup) {
                checkOutput(backup.path, this.gameId, backup.proof);
                if (fileManifest(this.filePath, this.gameId) !== backup.proof.manifest) conflict();
            }
            checkVersion();
            throw new SaveStoreError("unsupported", t("errors.importFailed"),
                backup ? [candidate.path, backup.path] : [candidate.path]);
        } catch (error) {
            throw storeError(error);
        }
    }

    hasManagedSource(): boolean {
        return this.hasSource();
    }

    private hasSource(): boolean {
        if (this.generation() !== this.rootGeneration || this.state.lifecycle !== this.lifecycle
            || this.installation() !== this.installedVersion) conflict();
        const stat = entry(this.filePath);
        const directory = path.dirname(this.filePath);
        if (this.rootId !== objectKey(directory, true)) conflict();
        const leftovers = legacyFiles(directory, path.basename(this.filePath));
        let pending;
        try {
            pending = this.operations.pending().filter(op => op.target === this.filePath
                || (!stat && (op.kind === "backup" || op.kind === "candidate") && op.version.main === this.filePath));
        } catch {
            throw recoveryConflict([this.filePath, this.operations.directory,
                ...leftovers.map(name => path.join(directory, name))]);
        }
        if (!stat && entry(this.backupsDir)?.isDirectory()) {
            const stem = path.parse(this.filePath).name;
            const backups = fs.readdirSync(this.backupsDir).filter(name => backupStem(name) === stem)
                .map(name => path.join(this.backupsDir, name));
            if (backups.length) {
                const copies = this.operations.candidatesFor(this.filePath, backups);
                if (copies.length) throw recoveryConflict([this.filePath, ...backups, ...copies,
                    ...pending.map(op => op.target), ...leftovers.map(name => path.join(directory, name))]);
            }
        }
        if (pending.length || leftovers.length || hasCompanions(this.filePath)) {
            throw recoveryConflict([this.filePath, ...companions(this.filePath), ...pending.map(op => op.target),
                ...leftovers.map(name => path.join(directory, name))]);
        }
        if ((stat && (!stat.isFile() || stat.nlink !== 1 || !stat.size))
            || (this.database && (!stat || this.boundId !== fileId(this.filePath)))) throw recoveryConflict([this.filePath]);
        if (stat && !this.database) {
            try { checkJournalHeader(this.filePath); }
            catch { throw recoveryConflict([this.filePath]); }
        }
        return !!stat;
    }

    private readExisting<T>(empty: T, read: (database: Database.Database) => T, diagnostics = false): T {
        if (!this.hasSource()) {
            return empty;
        }
        try {
            const database = this.database ?? new Database(this.filePath, { readonly: true, fileMustExist: true });
            try {
                // A damaged index can make COMMIT fail even after a successful table scan.
                database.exec("BEGIN");
                try {
                    if (!diagnostics) verifyDatabaseIdentity(database, this.gameId);
                    return read(database);
                } finally {
                    if (database.inTransaction) database.exec("ROLLBACK");
                }
            } finally {
                if (database !== this.database) database.close();
            }
        } catch (error) {
            throw storeError(error);
        }
    }
}

function fileManifest(file: string, gameId: string, purpose: "snapshot" | "import" = "snapshot"): string {
    const stat = entry(file);
    if (!stat?.isFile() || stat.nlink !== 1 || hasCompanions(file)) {
        throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
    }
    checkJournalHeader(file);
    const database = new Database(file, { readonly: true, fileMustExist: true });
    try {
        return database.transaction(() => checkedManifest(database, gameId, purpose))();
    } finally {
        database.close();
    }
}

function checkedManifest(database: Database.Database, gameId: string, purpose: "snapshot" | "import" = "snapshot"): string {
    try {
        if (purpose !== "import") verifyDatabaseIdentity(database, gameId);
        return saveManifest(database, gameId, purpose);
    } catch (error) {
        throw storeError(error);
    }
}

type SaveListing = { headers: PlayerSaveHeader[]; fileState: SaveFileState; evidence?: SaveEvidence };

function summarize(headers: StoredSaveHeader[]): SaveSummary {
    const latest = headers[0];
    return { count: headers.length, latestUpdatedAt: latest?.updatedAt ?? null, latestSaveId: latest?.id ?? null,
        latestLine: latest?.line ?? null, latestSpeaker: latest?.speaker ?? null };
}

function storeError(error: unknown): SaveStoreError {
    if (error instanceof SaveStoreError) return error;
    const code = String((error as { code?: string })?.code);
    if (/^SQLITE_(BUSY|LOCKED)/.test(code)) return new SaveStoreError("busy", t("errors.saveBusy"));
    if (/^SQLITE_(IOERR|CANTOPEN|FULL|READONLY|PERM)|^E[A-Z]+$/.test(code)) return new SaveStoreError("io", t("errors.saveReadFailed"));
    return new SaveStoreError("corrupt", t("errors.saveCorrupt"));
}

function requireComplete(result: ReturnType<typeof inspectSave>): void {
    const { issues, owner } = result.evidence;
    if (issues.includes("format")) throw new SaveStoreError("corrupt", t("errors.saveNotSave"));
    if (result.version > SAVE_SCHEMA_VERSION) throw new SaveStoreError("unsupported", t("errors.saveNewer"));
    if (issues.includes("version")) throw new SaveStoreError("unsupported", t("errors.saveVersion"));
    if (owner && issues.includes("identity")) throw new SaveStoreError("conflict", t("errors.saveWrongGame"));
    if (issues.length) throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
}

function recoveryConflict(files: string[]): SaveStoreError {
    return new SaveStoreError("conflict", t("saves.checkRequired"), [...new Set(files)]);
}

function recoveryFiles(root: string): string[] {
    objectKey(root, true);
    const paths = legacyFiles(root).map(name => path.join(root, name));
    for (const directory of [root, backupsDirFor(root)]) {
        if (!checkBackupDirectory(directory)) continue;
        for (const name of fs.readdirSync(directory)) {
            const file = path.join(directory, name);
            if (/\.nlsave-(journal|wal|shm)$|\.relocating$|\.tmp$/.test(name)) paths.push(file);
            if (name.endsWith(SAVE_FILE_EXTENSION)) {
                const stat = entry(file);
                if (!stat?.isFile() || stat.nlink !== 1 || !stat.size) paths.push(file);
            }
        }
    }
    return paths;
}

function within(file: string, directory: string): boolean {
    const relative = path.relative(directory, file);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function legacyFiles(directory: string, name?: string): string[] {
    return fs.readdirSync(directory).filter(item => (name && (item === `${name}.old` || item.startsWith(`${name}.old-`)))
        || (!name && /\.nlsave\.old(?:-|$)/.test(item)) || /^\.import-.*\.tmp(?:-journal|-wal|-shm)?$/.test(item));
}

function entry(file: string): fs.Stats | undefined {
    return fs.lstatSync(file, { throwIfNoEntry: false });
}

// Even a read-only SQLite open of a WAL database can create sidecars.
function checkJournalHeader(file: string): void {
    try {
        const fd = fs.openSync(file, "r");
        try {
            const header = Buffer.alloc(20);
            if (fs.readSync(fd, header, 0, header.length, 0) === header.length && (header[18] === 2 || header[19] === 2)) {
                throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
            }
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        throw storeError(error);
    }
}

function companions(file: string): string[] {
    return ["-wal", "-journal", "-shm"].map(suffix => file + suffix).filter(name => entry(name));
}

function hasCompanions(file: string): boolean {
    return ["-wal", "-journal", "-shm"].some((suffix) => !!entry(file + suffix));
}

export class SaveStoreRegistry {
    private readonly stores = new Map<string, SaveStore>();
    private savesDir: string;
    private readonly states = new Map<string, GameState>();
    private readonly operations: SaveOperations;
    private rootGeneration = 0;
    private activity = 0;
    private interrupted: string[] = [];
    private readonly active = new Set<string>();

    constructor(
        savesDir: string,
        private readonly playerVersion: string,
        operationDirectory = path.join(savesDir, ".save-operations"),
        private readonly installed: (gameId: string) => string | null = () => null,
    ) {
        this.savesDir = savesDir;
        this.operations = new SaveOperations(operationDirectory);
        this.scanRecovery();
    }

    private state(gameId: string): GameState {
        let state = this.states.get(gameId);
        if (!state) {
            state = { commits: 0, lifecycle: 0, selection: 0 };
            this.states.set(gameId, state);
        }
        return state;
    }

    lifecycleChanged(gameId: string): void {
        this.activity++;
        this.state(gameId).lifecycle++;
        this.close(gameId);
    }

    setRunning(gameId: string, running: boolean): void {
        this.state(gameId).running = running;
        if (running) this.active.add(gameId);
        else this.active.delete(gameId);
        this.lifecycleChanged(gameId);
    }

    /** Capture the decision before showing the uninstall prompt, including keep-save uninstalls. */
    removalDecision(gameId: string) {
        const state = this.state(gameId);
        const generation = this.rootGeneration;
        const lifecycle = state.lifecycle;
        const installation = this.installed(gameId);
        const commits = state.commits;
        const selection = ++state.selection;
        const observe = () => {
            const main = this.filePathFor(gameId);
            const backups = this.backupsDirectory;
            const stem = path.parse(main).name;
            const files = checkBackupDirectory(backups)
                ? fs.readdirSync(backups).filter(name => backupStem(name) === stem).sort()
                    .map(name => [name, objectKey(path.join(backups, name))]) : [];
            return JSON.stringify([objectKey(this.directory, true), entry(main) && objectKey(main),
                entry(backups) && objectKey(backups, true), files]);
        };
        // A missing or inaccessible root still permits keeping all saves.
        let original: string | undefined;
        try { original = observe(); } catch { original = undefined; }
        return (deleteSaves: boolean) => {
            if (selection !== state.selection) conflict();
            state.selection++;
            if (lifecycle !== state.lifecycle || installation !== this.installed(gameId)
                || (deleteSaves && (generation !== this.rootGeneration || commits !== state.commits
                    || !original || original !== observe()))) conflict();
        };
    }

    locationDecision() {
        const activity = this.activity;
        const root = this.directory;
        const identity = this.isAvailable() ? objectKey(root, true) : null;
        return () => {
            if (this.active.size || activity !== this.activity || root !== this.directory
                || identity !== (this.isAvailable() ? objectKey(root, true) : null)) conflict();
        };
    }

    private scanRecovery(): void {
        this.interrupted = [];
        try {
            this.interrupted.push(...this.operations.pending().map(op => op.target));
            this.interrupted.push(...this.operations.interruptedCopies());
        } catch {
            this.interrupted.push(this.operations.directory);
        }
        try {
            if (this.isAvailable()) this.interrupted.push(...recoveryFiles(this.directory));
        } catch {
            this.interrupted.push(this.directory);
        }
    }

    /** Revisit interrupted saves on each explicit launcher listing. Keep diagnostics out of the game API. */
    listForLauncher(gameId: string): SaveListing {
        const store = this.get(gameId);
        try {
            return store.listForLauncher();
        } catch (error) {
            if (!(error instanceof SaveStoreError && error.details.length)) throw error;
            const files = new Set(error.details);
            const backups = this.backupsDirectory;
            try {
                if (checkBackupDirectory(backups)) {
                    for (const name of fs.readdirSync(backups)) {
                        if (backupStem(name) === path.parse(store.filePath).name) files.add(path.join(backups, name));
                    }
                }
            } catch { files.add(backups); }
            const details: string[] = [];
            for (const file of files) {
                details.push(file);
                try {
                    if (/-journal$|-wal$|-shm$/.test(file)) continue;
                    if (!entry(file)) {
                        details.push(t("errors.saveReadFailed"));
                        continue;
                    }
                    const group = companions(file);
                    if (group.length) {
                        for (const sidecar of group) files.add(sidecar);
                        continue;
                    }
                    const identity = objectKey(file);
                    if ([...this.stores.values()].some(s => s.isOpen() && fileId(s.filePath) === fileId(file))) continue;
                    checkJournalHeader(file);
                    const db = new Database(file, { readonly: true, fileMustExist: true });
                    try {
                        const { evidence: e } = db.transaction(() => inspectSave(db, gameId, false, true))();
                        if (identity !== objectKey(file)) changed();
                        details.push(e.owner ? JSON.stringify(e.owner) : t("saves.ownerUnknown"),
                            t(e.slotsComplete ? "saves.slotResults" : "saves.partialSlots",
                                { readable: e.readable, payloadOnly: e.payloadOnly, damaged: e.damaged }),
                            t(e.persistenceComplete ? "saves.keyResults" : "saves.partialKeys",
                                { validPersistence: e.validPersistence, invalidPersistence: e.invalidPersistence }));
                        if (e.issues.length) details.push(t("saves.incomplete"));
                    } finally { db.close(); }
                } catch { details.push(t("errors.saveReadFailed")); }
            }
            throw new SaveStoreError("conflict", error.message, details);
        }
    }

    /** Recheck both roots before migration. Orphans remain at their original paths. */
    checkRelocation(target: string): void {
        this.scanRecovery();
        if (this.interrupted.includes(this.operations.directory)) throw recoveryConflict(this.interrupted);
        const paths = this.interrupted.filter(file => within(file, this.directory) || within(file, target));
        if (paths.length) throw recoveryConflict(paths);
        if (within(target, this.operations.directory)) conflict();
        const unresolvedCopies = this.operations.pending().filter(op => op.kind === "candidate"
            && (within(op.version.main, this.directory) || within(op.version.main, target)));
        if (unresolvedCopies.length) throw recoveryConflict(unresolvedCopies.map(op => op.target));
        if (entry(target)) {
            const unresolved = recoveryFiles(target);
            if (unresolved.length) throw recoveryConflict(unresolved);
        }
    }

    private checkPending(gameId: string): void {
        const main = this.filePathFor(gameId);
        const pending = this.operations.pending().filter(op => op.target === main ||
            (op.kind === "candidate" && op.version.main === main) ||
            (op.kind === "backup" && op.version.gameId === gameId && within(op.target, this.backupsDirectory)));
        if (pending.length) throw recoveryConflict(pending.map(op => op.target));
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
        this.activity++;
        this.rootGeneration++;
        this.savesDir = savesDir;
        this.scanRecovery();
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
            this.operations,
            this.state(gameId),
            () => this.installed(gameId),
            () => this.rootGeneration,
            () => { this.activity++; },
            id => Array.from(this.stores.values()).some(store => store.isOpen() && fileId(store.filePath) === id),
        );
        this.stores.set(gameId, store);
        return store;
    }

    /** A summary without creating a file for a game that has never saved. */
    peek(gameId: string): SaveSummary {
        return this.get(gameId).summary();
    }

    /** Bind the removal decision before uninstall. Validate the entire set again before the first unlink. */
    prepareRemoval(gameId: string): () => boolean {
        this.close(gameId);
        const main = this.filePathFor(gameId);
        const backups = this.backupsDirectory;
        const rootKey = objectKey(this.directory, true);
        const backupKey = () => entry(backups) ? objectKey(backups, true) : undefined;
        const original = backupKey();
        const stem = path.parse(main).name;
        const checkDirectories = () => {
            this.checkPending(gameId);
            if (main !== this.filePathFor(gameId) || rootKey !== objectKey(this.directory, true)
                || original !== backupKey() || this.stores.get(gameId)?.isOpen()) changed();
        };
        const enumerate = () => {
            checkDirectories();
            const files = new Map<string, string>();
            let retained = false;
            for (const name of original ? fs.readdirSync(backups) : []) {
                const ownerStem = backupStem(name);
                if (!ownerStem) retained = true;
                if (ownerStem !== stem) continue;
                const file = path.join(backups, name);
                files.set(file, checkedObject(file, gameId));
            }
            if (this.get(gameId).hasManagedSource()) files.set(main, checkedObject(main, gameId));
            return { files, retained };
        };
        const plan = enumerate();
        return () => {
            const current = enumerate();
            if (plan.files.size !== current.files.size) changed();
            for (const [file, key] of plan.files) if (current.files.get(file) !== key) changed();
            for (const [file, key] of plan.files) {
                checkDirectories();
                if (file === main && !this.get(gameId).hasManagedSource()) changed();
                if (checkedObject(file, gameId) !== key) changed();
                fs.unlinkSync(file);
            }
            const remaining = enumerate();
            if (remaining.files.size) changed();
            return current.retained || remaining.retained;
        };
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
    if (version !== SAVE_SCHEMA_VERSION) throw new SaveStoreError("unsupported", t("errors.saveVersion"));
    if (!columns(database, "slots").length || !columns(database, "persistence").length) {
        throw new SaveStoreError("corrupt", t("errors.saveCorrupt"));
    }
    const identity = currentIdentity(database);
    if (identity.owner !== gameId) throw new SaveStoreError("conflict", t("errors.saveWrongGame"));
    if (identity.version !== String(version)) throw new SaveStoreError("unsupported", t("errors.saveVersion"));
}

function writeMeta(database: Database.Database, key: string, value: string): void {
    database.prepare(`
        INSERT INTO meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
}

function requirePersistenceKey(value: unknown): string {
    if (typeof value !== "string" || value.length === 0 || value.length > 512) {
        throw new SaveInputError("Invalid persistence key");
    }
    return value;
}

function validateCurrent(file: string, gameId: string, allowLegacy = false): SaveSummary {
    if (!entry(file)?.isFile() || hasCompanions(file)) throw new SaveStoreError("conflict", t("errors.saveReadFailed"));
    checkJournalHeader(file);
    try {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
            return db.transaction(() => {
                const result = inspectSave(db, gameId, false, allowLegacy);
                requireComplete(result);
                return summarize(result.headers);
            })();
        } finally {
            db.close();
        }
    } catch (error) {
        throw storeError(error);
    }
}

export function validateSaveFile(filePath: string, expectedGameId: string): SaveSummary {
    return validateCurrent(filePath, expectedGameId, true);
}

/** Only an explicit v0 import may carry UNIQUE keys and omit persistence. Upgrade the private copy. */
function upgradeLegacyCopy(file: string, gameId: string, playerVersion: string): void {
    const db = new Database(file, { fileMustExist: true });
    try {
        if (db.pragma("user_version", { simple: true }) !== 0) return;
        db.transaction(() => {
            requireComplete(inspectSave(db, gameId, false, true));
            for (const name of Object.keys(tables) as Table[]) {
                const layout = columns(db, name);
                if (!layout.length || layout.some(c => c.pk)) continue;
                db.exec(`ALTER TABLE ${name} RENAME TO old_${name}`);
                initializeSchema(db);
                for (const col of extraColumns(layout, name)) {
                    const fallback = col.dflt_value === null ? "" : ` DEFAULT ${col.dflt_value}`;
                    db.exec(`ALTER TABLE ${name} ADD COLUMN "${col.name}" TEXT${col.notnull ? " NOT NULL" : ""}${fallback}`);
                }
                const names = layout.map(col => `"${col.name}"`).join(", ");
                db.exec(`INSERT INTO ${name} (${names}) SELECT ${names} FROM old_${name}; DROP TABLE old_${name}`);
            }
            initializeSchema(db);
            db.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
            writeMeta(db, "schemaVersion", String(SAVE_SCHEMA_VERSION));
            db.prepare("INSERT OR IGNORE INTO meta (key,value) VALUES ('createdAt', ?)").run(new Date().toISOString());
            writeMeta(db, "lastPlayerVersion", playerVersion);
            requireComplete(inspectSave(db, gameId));
        }).immediate();
    } finally {
        db.close();
    }
}

// Automatic backups, date-only legacy backups and collision-renamed relocation backups.
function backupStem(name: string): string | undefined {
    const match = /^(.+?)-(\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-\d{3}-[a-f0-9]{6}|(?:relocated|replaced)-\d{8}-\d{6}|\d{8})(?:-(?:[2-9]|[1-9]\d+))?\.nlsave$/.exec(name);
    if (!match || match[0] !== name) return;
    const stamp = match[2]!.replace(/^(?:relocated|replaced)-/, "").replace(/[-_]/g, "");
    const date = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
    const time = stamp.length === 8 ? "00:00:00" : `${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}`;
    const iso = `${date}T${time}.000Z`;
    const parsed = new Date(iso);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString() === iso) return match[1];
}

function changed(): never {
    throw new SaveStoreError("conflict", t("errors.saveCleanupChanged"));
}

function objectKey(file: string, directory = false): string {
    const s = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!s || !s.ino) changed();
    if (directory) return s.isDirectory() ? `${s.dev}:${s.ino}` : changed();
    if (!s.isFile() || s.nlink !== 1n || hasCompanions(file)) changed();
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

function checkedObject(file: string, gameId: string): string {
    const key = objectKey(file);
    validateCurrent(file, gameId, true);
    return objectKey(file) === key ? key : changed();
}

export function checkBackupDirectory(directory: string): boolean {
    if (!entry(directory)) return false;
    objectKey(directory, true);
    return true;
}

export function backupIdentity(file: string): string {
    const directory = objectKey(path.dirname(file), true);
    const stem = backupStem(path.basename(file));
    if (!stem) changed();
    const gameId = `@${stem.replace("__", "/")}`;
    if (path.parse(SaveStore.fileNameFor(gameId)).name !== stem) changed();
    return `${directory}:${checkedObject(file, gameId)}`;
}

export function verifyBackup(file: string, identity: string): void {
    if (backupIdentity(file) !== identity) changed();
}

export function isBackupOfGame(file: string, gameId: string): boolean {
    if (backupStem(path.basename(file)) !== path.parse(SaveStore.fileNameFor(gameId)).name) return false;
    try {
        objectKey(path.dirname(file), true);
        checkedObject(file, gameId);
        return true;
    } catch (error) {
        if (error instanceof SaveStoreError) return false;
        throw error;
    }
}

function timestampForFileName(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
}
