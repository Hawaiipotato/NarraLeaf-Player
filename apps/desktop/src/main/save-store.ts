import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { SaveEvidence, SaveFileState, SaveLocationReview } from "@narraleaf/player-launcher-protocol";
import { isValidGameId, type PlayerSaveHeader, type PlayerSaveRecord, type PlayerSaveOperation } from "@narraleaf/player-protocol";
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
import { requireOperationId, StaleInstallationError, type NumberedWrite, type WriteScope, type WriteTarget } from "./save-requests";
import { SaveOperations, type RetainedGroup, type SaveVersion, type SaveProof, type SaveOperation } from "./save-operations";
import { SaveStoreError, saveError, restrictedStatus, storeError, type RecoveryFile, type SaveReason } from "./save-errors";
export { SaveImportUnavailableError, SaveStoreError, type SaveStoreErrorCode } from "./save-errors";
import { columns, extraColumns, tables, type Table } from "./save-schema";
import { inspectSave, currentIdentity, readSlot, readPersistence } from "./save-manifest";
import { migrationLinkNotice, t } from "./i18n";
import { backupsDirFor, isDirectoryAvailable } from "./save-paths";
import { withDirectoryLocks } from "./directory-lock";

/**
 * One `.nlsave` file: saves, screenshots and persistence for one gameId.
 *
 * The file is ordinary SQLite with a known `application_id`, so a reader can tell a wrong file
 * (`application_id` mismatch) from a damaged one (`integrity_check`). Journal mode is DELETE, not
 * WAL: the platform file browsers on iOS expose `Documents/Saves`, and a player who copies the
 * `.nlsave` away must not silently leave the last few autosaves behind in `-wal` sidecars.
 */

function unwritableLock(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EACCES" || code === "EPERM" || code === "EROFS";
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
    throw new SaveStoreError("save_changed");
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

/** Only outside SQLite transactions. Closing a descriptor can release process-wide SQLite locks. */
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
        private readonly checkGroup: (observe: boolean) => void = () => {},
        private readonly openElsewhere: (id: string) => boolean = () => false,
        private readonly checkLocation: () => void = () => {},
    ) {
        this.rootId = objectKey(path.dirname(filePath), true);
        this.rootGeneration = generation();
        this.lifecycle = state.lifecycle;
        this.installedVersion = installation();
    }

    private readonly rootGeneration: number;
    private readonly lifecycle: number;
    private readonly installedVersion: string | null;

    private version(candidate?: string): SaveVersion {
        const present = this.hasSource(true, candidate);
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

    private withStoreLocks<T>(extraDirectories: readonly string[], fn: () => T, includeBackups = true): T {
        this.checkLocation?.();
        const directories = [...new Set([
            path.dirname(this.filePath),
            ...(includeBackups ? [this.backupsDir] : []),
            ...extraDirectories,
        ].map(directory => path.resolve(directory)))]
            .filter(directory => entry(directory)?.isDirectory());
        const run = () => {
            this.checkLocation?.();
            return fn();
        };
        const lock = (targets: readonly string[]) => targets.length ? withDirectoryLocks(targets, run) : run();
        try {
            try {
                return lock(directories);
            } catch (error) {
                // A read-only directory cannot hold a lock file, but no cooperative writer can
                // mutate it either. Let the real filesystem operation surface the EACCES instead
                // of reporting a lock failure before the write is attempted.
                if (!unwritableLock(error)) throw error;
                const writable = directories.filter(directory => {
                    try { fs.accessSync(directory, fs.constants.W_OK); return true; } catch { return false; }
                });
                if (writable.length === directories.length) throw error;
                return lock(writable);
            }
        } catch (error) {
            if (error instanceof SaveStoreError || (error as { name?: string })?.name === "DirectoryLockedError") throw error;
            throw storeError(error, this.filePath);
        }
    }

    static fileNameFor(gameId: string): string {
        const [publisher = "", game = ""] = gameId.replace(/^@/, "").split("/");
        return `${publisher}__${game}${SAVE_FILE_EXTENSION}`;
    }

    open(): this {
        this.mutate(() => undefined);
        return this;
    }

    private mutate<T>(write: (database: Database.Database) => T, allowCreate = true,
        target?: WriteTarget & { operationId: string }): T {
        // Reject an ineligible write before acquiring a directory lock. Creating and removing
        // the lock file would otherwise change the directory's mtime even though no save changed.
        this.checkLocation?.();
        try {
            if (!entry(this.operations.directory) && entry(`${this.operations.directory}.locks`)) {
                throw new SaveStoreError("save_read_failed");
            }
            if (!target) {
                if (!this.hasSource(false) && !allowCreate) throw new SaveStoreError("save_changed");
            } else {
                const installation = this.installedVersion;
                if (!installation) conflict();
                requireOperationId(target.operationId);
                this.hasSource(false);
            }
        } catch (error) {
            throw storeError(error, this.filePath);
        }
        // Live-file mutations do not touch the backups directory. Keeping its lock file out of
        // ordinary saves avoids changing backup directory metadata on every autosave.
        return this.withStoreLocks([], () => {
            try {
                if (!target) return this.applyMutation(write, allowCreate);
                const installation = this.installedVersion;
                if (!installation) conflict();
                requireOperationId(target.operationId);
                return this.operations.requests.exclusive(this.gameId, () =>
                    this.applyMutation(write, allowCreate, { ...target, gameId: this.gameId, installation }));
            } catch (error) {
                throw storeError(error, this.filePath);
            }
        }, false);
    }

    private applyMutation<T>(write: (database: Database.Database) => T, allowCreate: boolean,
        request?: NumberedWrite): T {
        const isNew = !this.hasSource();
        if (isNew && !allowCreate) throw new SaveStoreError("save_changed");
        let database = this.database;
        try {
            const operation = isNew ? this.operations.begin({
                kind: "create", target: this.filePath, parent: this.rootId, version: this.version(),
            }, request) : undefined;
            if (!isNew && request) this.operations.requests.register(request);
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
                    throw new SaveStoreError("save_read_failed");
                }
                if (isNew) {
                    db.pragma(`application_id = ${SAVE_APPLICATION_ID}`);
                    db.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
                    initializeSchema(db);
                    writeMeta(db, "gameId", this.gameId);
                    writeMeta(db, "schemaVersion", String(SAVE_SCHEMA_VERSION));
                    writeMeta(db, "createdAt", new Date().toISOString());
                } else {
                    requireComplete(inspectSave(db, this.gameId), this.filePath);
                }
                if (!this.database) writeMeta(db, "lastPlayerVersion", this.playerVersion);
                const value = write(db);
                requireComplete(inspectSave(db, this.gameId), this.filePath);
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
            throw storeError(error, this.filePath);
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
        return this.readExisting([], db => inspectSave(db, this.gameId).headers.map(headerToPublic), "game");
    }

    listForLauncher(): SaveListing {
        return this.readExisting<SaveListing>({ headers: [], fileState: "absent" }, db => {
            const result = inspectSave(db, this.gameId);
            const { headers, evidence } = result;
            const visible = headers.map(headerToPublic);
            if (evidence.issues.length) return { headers: visible, fileState: "incomplete", evidence, reason: inspectionFailure(result)! };
            return { headers: visible, fileState: visible.length ? "slots" : evidence.validPersistence ? "persistence" : "empty" };
        }, "diagnostics");
    }

    read(id: string): PlayerSaveRecord | null {
        const safeKey = normalizeSaveId(id);
        return this.readExisting(null, db => {
            const slot = readSlot(db, safeKey);
            return slot ? headerToSaveRecord(slot.header, slot.payload, slot.capture) : null;
        }, "game");
    }

    readPreviewDataUrl(id: string): string | null {
        const safeKey = normalizeSaveId(id);
        return this.readExisting(null, db => {
            const capture = readSlot(db, safeKey)?.capture;
            return capture ? captureToDataUrl(capture) : null;
        }, "game");
    }

    write(input: {
        id: unknown;
        savedGame: unknown;
        capture: unknown;
        metadata: unknown;
        compatibility: unknown;
        playtimeSeconds: unknown;
    }, operationId?: string): void {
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
        }, true, operationId === undefined ? undefined : { operationId, kind: "slot", target: id });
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
        return this.readExisting({}, db => Object.fromEntries(readPersistence(db)), "game");
    }

    getPersistence(key: string): unknown {
        const safeKey = requirePersistenceKey(key);
        return this.readExisting(null, db => readPersistence(db, safeKey).get(safeKey) ?? null, "game");
    }

    setPersistence(key: string, value: unknown, operationId?: string): void {
        const safeKey = requirePersistenceKey(key);
        const normalized = normalizeJsonValue(value, "persistence value", MAX_PERSISTENCE_VALUE_BYTES);
        this.mutate((database) => {
            database.prepare(`
                INSERT INTO persistence (key, value_json) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
            `).run(safeKey, JSON.stringify(normalized));
        }, true, operationId === undefined ? undefined : { operationId, kind: "persistence", target: safeKey });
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
        this.withStoreLocks([path.dirname(destination)], () => this.exportToLocked(destination), false);
    }

    private exportToLocked(destination: string): void {
        const parent = fs.realpathSync(path.dirname(destination));
        const root = fs.realpathSync(path.dirname(this.filePath));
        const name = path.basename(destination).normalize("NFC").toLowerCase();
        const relative = path.relative(root, parent).normalize("NFC").toLowerCase();
        const reserved = relative === "" && (name.endsWith(SAVE_FILE_EXTENSION) || name.includes(".nlsave-")
            || name.endsWith(".tmp") || name.includes(".nlsave.old-"));
        if (reserved || relative.split(path.sep)[0] === "backups" || /[:. ]$/.test(name) || name.includes(":")) {
            throw new SaveStoreError("save_choose_new", [destination]);
        }
        try {
            const privateDir = this.operations.directory;
            if (entry(privateDir) && within(parent, fs.realpathSync(privateDir))) conflict();
            this.createSnapshot(destination, this.version());
        } catch (error) {
            throw storeError(error, this.filePath);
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

    private createSnapshot(destination: string, version: SaveVersion): void {
        if (!version.fileId) throw new SaveStoreError("save_missing", [this.filePath]);
        if (this.operations.pending().some(op => op.target === destination)) throw recoveryConflict([destination], this.gameId);
        if (entry(destination) || hasCompanions(destination)) {
            throw new SaveStoreError("save_choose_new", [destination]);
        }
        const parent = objectKey(path.dirname(destination), true);
        const reader = new Database(this.filePath, { readonly: true, fileMustExist: true });
        const take = reader.transaction(() => {
            // DELETE mode holds the read view across both the manifest scan and the copier's read.
            if (reader.pragma("journal_mode", { simple: true }) !== "delete") conflict();
            const manifest = checkedManifest(reader, this.gameId);
            const operation = this.operations.begin({
                kind: "export", version, parent, target: destination, sourceManifest: manifest,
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
    }

    /** Bind the native dialog to one selection and both inspected files. */
    prepareImport(source: string) {
        const consume = this.select("import");
        const version = this.version();
        this.checkImport(source, version);
        const incoming = inspectImport(source, this.gameId, true);
        const current = version.fileId ? inspectImport(this.filePath, this.gameId, false) : null;
        const recheck = (candidate?: string) => {
            if (JSON.stringify(this.version(candidate)) !== JSON.stringify(version)) conflict();
            this.checkImport(source, version, candidate);
            verifyImportFile(incoming);
            if (current) verifyImportFile(current);
        };
        return {
            incoming, current,
            confirm: () => {
                consume();
                return this.withStoreLocks([], () => this.operations.requests.exclusive(this.gameId, () => {
                    recheck();
                    this.close();
                    recheck();
                    return this.publishImport(version, incoming, current, recheck);
                }));
            },
        };
    }

    importFrom(source: string): SaveSummary {
        return this.prepareImport(source).confirm();
    }

    /** Explicit recovery path used by the registry when the current live save is unreadable. */
    recoverImportFrom(source: string): SaveSummary {
        return this.withStoreLocks([], () => this.shouldRecoverCorruptLive()
            ? this.recoverCorruptImport(source)
            : this.importFrom(source));
    }

    private shouldRecoverCorruptLive(): boolean {
        const stat = entry(this.filePath);
        if (!stat) return false;
        if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0) return true;
        try {
            validateCurrent(this.filePath, this.gameId, false);
            return false;
        } catch (error) {
            return storeError(error, this.filePath).code === "corrupt";
        }
    }

    private recoveryVersion(): SaveVersion {
        if (this.generation() !== this.rootGeneration || this.state.lifecycle !== this.lifecycle
            || this.installation() !== this.installedVersion) conflict();
        const root = path.dirname(this.filePath);
        if (objectKey(root, true) !== this.rootId) conflict();
        const stat = entry(this.filePath);
        return {
            gameId: this.gameId, installation: this.installation(), lifecycle: this.state.lifecycle,
            root, rootId: this.rootId, rootGeneration: this.rootGeneration, main: this.filePath,
            fileId: stat?.isFile() && stat.nlink === 1 ? fileId(this.filePath) : null, commits: this.state.commits,
        };
    }

    /** Direct import is also a recovery path for a damaged live file; the dialog path stays strict. */
    private recoverCorruptImport(source: string): SaveSummary {
        const version = this.recoveryVersion();
        this.checkImport(source, version);
        const incoming = inspectImport(source, this.gameId, true);
        const root = path.dirname(this.filePath);
        const staging = path.join(root, `.import-${randomUUID()}.tmp`);
        let copied = false;
        let quarantined: string | null = null;
        try {
            fs.copyFileSync(source, staging, fs.constants.COPYFILE_EXCL);
            copied = true;
            const candidate = inspectImport(staging, this.gameId, true);
            verifyImportFile(incoming);
            verifyImportFile(candidate);
            fs.mkdirSync(this.backupsDir, { recursive: true });
            const stamp = new Date().toISOString().slice(0, -1).replace("T", "_").replace(/[:.]/g, "-");
            quarantined = path.join(this.backupsDir,
                `${path.parse(this.filePath).name}-corrupt-${stamp}-${randomUUID().slice(0, 6)}${SAVE_FILE_EXTENSION}`);
            fs.renameSync(this.filePath, quarantined);
            try {
                fs.renameSync(staging, this.filePath);
                copied = false;
            } catch (error) {
                fs.renameSync(quarantined, this.filePath);
                quarantined = null;
                throw error;
            }
            this.state.commits++;
            this.committed();
            return validateCurrent(this.filePath, this.gameId);
        } catch (error) {
            if (quarantined && entry(quarantined) && !entry(this.filePath)) {
                try { fs.renameSync(quarantined, this.filePath); quarantined = null; } catch { /* retain both */ }
            }
            const failure = storeError(error, this.filePath);
            if (!(error instanceof SaveStoreError) && error instanceof Error) failure.message = error.message;
            throw failure;
        } finally {
            if (copied && entry(staging)) {
                try { fs.unlinkSync(staging); } catch { /* retain for recovery */ }
            }
        }
    }

    private checkImport(source: string, version: SaveVersion, candidate?: string) {
        try {
            if (this.state.running || !path.isAbsolute(source) || path.resolve(source) !== source
                || path.extname(source).toLowerCase() !== SAVE_FILE_EXTENSION || /\.nlsave\.old-/i.test(source)
                || path.basename(source).includes(":")) conflict();
            const id = fileId(source);
            if (version.fileId === id || this.openElsewhere(id)) conflict();
            const real = fs.realpathSync(source);
            const registry = this.operations.directory;
            if (within(source, registry) || (entry(registry) && within(real, fs.realpathSync(registry)))) conflict();
            const pending = this.operations.pending().filter(op => op.target !== candidate && (op.target === source
                || (entry(op.target) && fs.realpathSync(op.target) === real)
                || (op.version.gameId === this.gameId && (op.kind === "candidate" || op.kind === "backup"))));
            const unresolved = [...pending.map(op => op.target),
                ...this.operations.interruptedCopies().filter(file => file !== candidate)];
            if (unresolved.length) throw recoveryConflict(unresolved, this.gameId, new Map(pending.map(op => [op.target, op])));
            if (this.operations.retained(version.root, true).some(group => group.gameId === this.gameId)) conflict();
            if (version.fileId) checkBackupDirectory(this.backupsDir);
        } catch (error) {
            throw storeError(error, source);
        }
    }

    private importCopy(version: SaveVersion, input: ImportFile, target: string,
        onUnwritten: () => void, candidateId?: string): ImportCopy {
        const directory = path.dirname(target);
        if (!entry(directory)) fs.mkdirSync(directory, { mode: 0o700 });
        const parent = objectKey(directory, true);
        if (entry(target) || hasCompanions(target)) conflict();
        const operation = this.operations.begin({
            kind: candidateId ? "backup" : "candidate", ...(candidateId ? { candidateId } : {}), target, parent, version,
            sourceManifest: input.manifest, source: { path: input.path, identity: input.identity, sha256: input.sha256 },
        });
        operation.writing();
        verifyImportFile(input);
        try {
            fs.copyFileSync(input.path, target, fs.constants.COPYFILE_EXCL);
        } catch (error) {
            // A missing path alone cannot resolve an interrupted write after restart.
            if (parent === objectKey(directory, true) && !entry(target) && !hasCompanions(target)) {
                onUnwritten();
                operation.cancelUnwrittenImport();
            }
            throw error;
        }
        const id = fileId(target);
        operation.identify(id);
        if (parent !== objectKey(directory, true) || hasCompanions(target) || fingerprint(target) !== input.sha256) conflict();
        fs.chmodSync(target, 0o600);
        const manifest = input.version === 0 ? upgradeImport(target, this.gameId, this.playerVersion) : input.manifest;
        operation.written(id, manifest);
        const proof = this.verifyOutput(target, id, parent, manifest, operation);
        if (input.version !== 0 && proof.sha256 !== input.sha256) conflict();
        // A candidate becomes checked only after publication succeeds or its verified copy is
        // removed on abort. Until then it remains pending and recovery reports it.
        return { ...proof, path: target, id: operation.id, fileId: id, proof, operation };
    }

    private discardImportCopy(copy: ImportCopy): void {
        try {
            if (entry(copy.path) || hasCompanions(copy.path)) {
                verifyImportFile(copy);
                if (hasCompanions(copy.path)) conflict();
                fs.unlinkSync(copy.path);
                if (entry(copy.path) || hasCompanions(copy.path)) conflict();
                if (process.platform !== "win32") syncPath(path.dirname(copy.path));
            }
            copy.operation.checked(copy.proof);
        } catch {
            // Keep the pending receipt so recovery surfaces the unpublished copy instead of hiding it.
        }
    }

    private publishImport(version: SaveVersion, incoming: ImportFile, current: ImportFile | null, recheck: (candidate: string) => void) {
        // An external save volume needs its own staging name. Recovery already recognizes these files.
        const registry = this.operations.directory;
        const staging = entry(registry)?.dev === entry(version.root)?.dev ? registry : version.root;
        const verifyOriginals = () => {
            if (version.rootId !== objectKey(version.root, true) || version.installation !== this.installation()
                || version.lifecycle !== this.state.lifecycle || version.rootGeneration !== this.generation()
                || this.state.running || version.commits !== this.state.commits) conflict();
            verifyImportFile(incoming);
            if (current) verifyImportFile(current);
            else if (entry(version.main) || hasCompanions(version.main)) conflict();
        };
        const candidate = this.importCopy(version, incoming, path.join(staging, `.import-${randomUUID()}.tmp`), verifyOriginals);
        let published = false;
        try {
            const stamp = new Date().toISOString().slice(0, -1).replace("T", "_").replace(/[:.]/g, "-");
            const name = `${path.parse(this.filePath).name}-${stamp}-${randomUUID().slice(0, 6)}${SAVE_FILE_EXTENSION}`;
            const backup = current && this.importCopy(version, current, path.join(this.backupsDir, name), () => {
                verifyOriginals();
                // A staging file on the save volume would itself block a fresh selection.
                verifyImportFile(candidate);
                fs.unlinkSync(candidate.path);
            }, candidate.id);
            if (backup) {
                backup.operation.checked(backup.proof);
                verifyImportFile(backup);
            }
            if (process.platform !== "win32") syncPath(version.root);
            verifyImportFile(candidate);
            recheck(candidate.path);
            if (current) {
                fs.renameSync(candidate.path, this.filePath);
                published = true;
            } else {
                // Claim an absent name atomically. Only the private candidate has a second name here.
                fs.linkSync(candidate.path, this.filePath);
                published = true;
                fs.unlinkSync(candidate.path);
            }
            this.state.commits++;
            this.committed();
            if (process.platform !== "win32") {
                syncPath(version.root);
                if (staging !== version.root) syncPath(staging);
            }
            if (fileId(this.filePath) !== candidate.fileId || fingerprint(this.filePath) !== candidate.sha256) conflict();
            const summary = validateCurrent(this.filePath, this.gameId);
            candidate.operation.checked(candidate.proof);
            return summary;
        } catch (error) {
            if (!published) this.discardImportCopy(candidate);
            throw error;
        }
    }

    checkLaunch(): void {
        this.readExisting(undefined, () => undefined);
    }

    hasManagedSource(): boolean {
        return this.hasSource();
    }

    private hasSource(observe = true, candidate?: string): boolean {
        if (this.generation() !== this.rootGeneration || this.state.lifecycle !== this.lifecycle
            || this.installation() !== this.installedVersion) conflict();
        const stat = entry(this.filePath);
        const directory = path.dirname(this.filePath);
        if (this.rootId !== objectKey(directory, true)) conflict();
        const leftovers = legacyFiles(directory, path.basename(this.filePath)).filter(name => path.join(directory, name) !== candidate);
        let pending: SaveOperation[];
        try {
            pending = this.operations.pending().filter(op => op.target !== candidate && (op.target === this.filePath
                || (!stat && (op.kind === "backup" || op.kind === "candidate") && op.version.main === this.filePath)));
            if (!stat) {
                const recovery = linkedRecovery(this.operations, directory, this.filePath);
                if (recovery) {
                    const paths = [...recovery.details, ...pending.map(op => op.target), ...leftovers.map(name => path.join(directory, name))];
                    throw new SaveStoreError(recovery.reason, [...new Set(paths)], undefined, recovery.recovery);
                }
            }
        } catch (error) {
            if (error instanceof SaveStoreError) throw error;
            throw recoveryConflict([this.filePath, this.operations.directory,
                ...leftovers.map(name => path.join(directory, name))], this.gameId);
        }
        if (pending.length || leftovers.length || hasCompanions(this.filePath)) {
            throw recoveryConflict([this.filePath, ...companions(this.filePath), ...pending.map(op => op.target),
                ...leftovers.map(name => path.join(directory, name))], this.gameId, new Map(pending.map(op => [op.target, op])));
        }
        this.checkGroup(observe);
        if (stat?.isFile() && stat.nlink === 1 && stat.size === 0) {
            throw new SaveStoreError("save_corrupt", [this.filePath]);
        }
        if ((stat && (!stat.isFile() || stat.nlink !== 1 || !stat.size))
            || (this.database && (!stat || this.boundId !== fileId(this.filePath)))) throw recoveryConflict([this.filePath], this.gameId);
        if (stat && !this.database) {
            try { checkJournalHeader(this.filePath); }
            catch { throw recoveryConflict([this.filePath], this.gameId); }
        }
        return !!stat;
    }

    private readExisting<T>(empty: T, read: (database: Database.Database) => T,
        mode: "game" | "diagnostics" | "managed" = "managed"): T {
        // Directory locks create and remove a lock file, which mutates directory metadata and
        // makes read-only inspection observable. Reads use SQLite's own locking instead.
        this.checkLocation?.();
        try {
            if (!this.hasSource(mode !== "game")) return empty;
            const database = this.database ?? new Database(this.filePath, { readonly: true, fileMustExist: true });
            try {
                // A damaged index can make COMMIT fail even after a successful table scan.
                database.exec("BEGIN");
                try {
                    if (mode !== "diagnostics") verifyDatabaseIdentity(database, this.gameId);
                    return read(database);
                } finally {
                    if (database.inTransaction) database.exec("ROLLBACK");
                }
            } finally {
                if (database !== this.database) database.close();
            }
        } catch (error) {
            throw storeError(error, this.filePath);
        }
    }
}

type ImportFile = SaveProof & { path: string; version: number; slots: number; persistence: number };
type ImportCopy = SaveProof & {
    path: string;
    id: string;
    fileId: string;
    proof: SaveProof;
    operation: ReturnType<SaveOperations["begin"]>;
};

function verifyImportFile(file: SaveProof & { path: string }) {
    if (file.directory !== objectKey(path.dirname(file.path), true) || file.identity !== objectKey(file.path)
        || file.sha256 !== fingerprint(file.path) || file.identity !== objectKey(file.path)) conflict();
}

function inspectImport(file: string, gameId: string, allowLegacy: boolean): ImportFile {
    try {
        const directory = objectKey(path.dirname(file), true);
        const identity = objectKey(file);
        checkJournalHeader(file);
        const sha256 = fingerprint(file);
        const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
        try {
            const result = db.transaction(() => inspectSave(db, gameId, true, allowLegacy))();
            requireComplete(result, file);
            const review = { path: file, identity, directory, sha256, manifest: result.digest!, version: result.version,
                slots: result.headers.length, persistence: result.evidence.validPersistence };
            verifyImportFile(review);
            return Object.freeze(review);
        } finally { db.close(); }
    } catch (error) {
        throw storeError(error, file);
    }
}

/** Rebuild legacy UNIQUE keys and preserve supported extra columns on the independent copy. */
function upgradeImport(file: string, gameId: string, playerVersion: string) {
    const db = openWriter(file, false);
    try {
        return db.transaction(() => {
            requireComplete(inspectSave(db, gameId, false, true), file);
            const layouts = (Object.keys(tables) as Table[]).map(table => ({ table, layout: columns(db, table) }));
            db.exec("DROP INDEX IF EXISTS slots_updated_at");
            for (const { table, layout } of layouts) {
                if (layout.length) db.exec(`ALTER TABLE ${table} RENAME TO old_${table}`);
            }
            initializeSchema(db);
            for (const { table, layout } of layouts) {
                if (!layout.length) continue;
                for (const column of extraColumns(layout, table)) {
                    const required = column.notnull ? " NOT NULL" : "";
                    const fallback = column.dflt_value === null ? "" : ` DEFAULT ${column.dflt_value}`;
                    db.exec(`ALTER TABLE ${table} ADD COLUMN "${column.name}" TEXT${required}${fallback}`);
                }
                const names = layout.map(c => `"${c.name}"`).join(", ");
                db.exec(`INSERT INTO ${table} (${names}) SELECT ${names} FROM old_${table}; DROP TABLE old_${table}`);
            }
            db.pragma(`user_version = ${SAVE_SCHEMA_VERSION}`);
            writeMeta(db, "schemaVersion", String(SAVE_SCHEMA_VERSION));
            writeMeta(db, "lastPlayerVersion", playerVersion);
            db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('createdAt', ?)").run(new Date().toISOString());
            return checkedManifest(db, gameId);
        }).immediate();
    } finally { db.close(); }
}

function fileManifest(file: string, gameId: string): string {
    const stat = entry(file);
    if (!stat?.isFile() || stat.nlink !== 1 || hasCompanions(file)) {
        throw new SaveStoreError("save_changed");
    }
    checkJournalHeader(file);
    const database = new Database(file, { readonly: true, fileMustExist: true });
    try {
        return database.transaction(() => checkedManifest(database, gameId))();
    } finally {
        database.close();
    }
}

function checkedManifest(database: Database.Database, gameId: string): string {
    try {
        const result = inspectSave(database, gameId, true);
        requireComplete(result, database.name);
        return result.digest!;
    } catch (error) {
        throw storeError(error, database.name);
    }
}

type SaveListing = { headers: PlayerSaveHeader[]; fileState: SaveFileState; evidence?: SaveEvidence; reason?: SaveReason };

function summarize(headers: PlayerSaveHeader[]): SaveSummary {
    const latest = headers[0];
    return { count: headers.length, latestUpdatedAt: latest?.updatedAt ?? null, latestSaveId: latest?.id ?? null,
        latestLine: latest?.line ?? null, latestSpeaker: latest?.speaker ?? null };
}

function inspectionFailure({ evidence, version }: ReturnType<typeof inspectSave>) {
    const { issues, owner } = evidence;
    if (!issues.length) return;
    return issues.includes("format") ? "save_not_save"
        : version > SAVE_SCHEMA_VERSION ? "save_newer"
        : issues.includes("version") ? "save_version"
        : issues.includes("identity") ? (owner ? "save_wrong_game" : "save_owner_unknown")
        : "save_corrupt";
}

function requireComplete(result: ReturnType<typeof inspectSave>, file: string): void {
    const reason = inspectionFailure(result);
    if (reason) throw new SaveStoreError(reason, [file], result.evidence);
}

function recoveryConflict(paths: string[], gameId?: string, records = new Map<string, SaveOperation>()): SaveStoreError {
    const details = [...new Set(paths)];
    const files = details.map((file): RecoveryFile => {
        const op = records.get(file);
        const role = /-(journal|wal|shm)$/.test(file) ? "companion"
            : op?.kind === "candidate" || /^\.import-.*\.tmp$/.test(path.basename(file)) ? "candidate"
            : op?.kind === "backup" || backupStem(path.basename(file)) && path.basename(path.dirname(file)) === "backups" ? "backup"
            : /\.nlsave\.old(?:-|$)/.test(file) ? "original"
            : op?.kind === "export" ? "export" : file.endsWith(SAVE_FILE_EXTENSION) ? "main" : "temporary";
        return { path: file, role, status: "unchecked",
            ...(op && { operationId: op.id, phase: op.phase, recordedPath: op.target }),
            ...(op?.candidateId && { candidateId: op.candidateId }) };
    });
    return new SaveStoreError("save_recovery_required", details, undefined, { ...(gameId && { gameId }), files });
}

/** An actual backup plus the paired receipts explains a missing main. Receipts alone survive uninstall. */
function linkedRecovery(operations: SaveOperations, root: string, main?: string): SaveStoreError | undefined {
    const directory = backupsDirFor(root);
    if (!checkBackupDirectory(directory)) return;
    const missing = new Map<string, string[]>();
    for (const name of fs.readdirSync(directory)) {
        const stem = backupStem(name);
        if (!stem) continue;
        const file = path.join(root, stem + SAVE_FILE_EXTENSION);
        if ((main && main !== file) || entry(file)) continue;
        const backups = missing.get(file) ?? [];
        backups.push(path.join(directory, name));
        missing.set(file, backups);
    }
    if (!missing.size) return;
    const links = operations.linkedBackups();
    for (const [file, backups] of missing) {
        const records = new Map<string, SaveOperation>();
        let gameId: string | undefined;
        for (const { backup, candidate } of links) {
            if (SaveStore.fileNameFor(backup.version.gameId) !== path.basename(file)) continue;
            // Older relocations could move just the backup, renaming it on collision.
            const name = path.parse(backup.target).name;
            for (const actual of backups) {
                const stem = path.parse(actual).name;
                if (records.has(actual) || !(stem === name || (stem.startsWith(name + "-")
                    && /^\d+$/.test(stem.slice(name.length + 1))))) continue;
                if (actual !== backup.target) {
                    if (!entry(candidate.target)) continue;
                    // A matching name in another root can also be an independent backup.
                    // Exclude it only when its bytes differ and the recorded backup still exists.
                    if (entry(backup.target) && backup.proof && entry(actual)?.isFile()
                        && fingerprint(actual) !== backup.proof.sha256) continue;
                }
                records.set(actual, backup);
                records.set(candidate.target, candidate);
                gameId = backup.version.gameId;
            }
        }
        if (records.size) return recoveryConflict([file, ...backups, ...records.keys()], gameId, records);
    }
}

function recoveryFiles(root: string): string[] {
    objectKey(root, true);
    const paths = legacyFiles(root).map(name => path.join(root, name));
    for (const directory of [root, backupsDirFor(root)]) {
        if (!checkBackupDirectory(directory)) continue;
        for (const name of fs.readdirSync(directory)) {
            const file = path.join(directory, name);
            if (/\.(?:nlsave|recovery)-(journal|wal|shm)$|\.relocating$|\.tmp$/.test(name)) paths.push(file);
            if (name.endsWith(SAVE_FILE_EXTENSION)) {
                const stat = entry(file);
                if (!stat?.isFile() || stat.nlink !== 1 || !stat.size) paths.push(file);
            }
        }
    }
    return paths;
}

// A link key identifies names to preserve. It cannot establish the content of a save.
const migrationName = /^\.[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.recovery$/;

function migrationLink(file: string) {
    try {
        const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (stat?.isFile() && stat.ino && stat.nlink > 1n) {
            return { key: `${stat.dev}:${stat.ino}:${stat.nlink}:${stat.ctimeNs}`, bytes: Number(stat.size), links: stat.nlink };
        }
    } catch { /* Keep the original diagnostic if a name cannot be checked. */ }
}

function migrationPeers(directory: string) {
    const peers = new Map<string, RecoveryFile[]>();
    for (const name of fs.readdirSync(directory).sort()) {
        if (!migrationName.test(name)) continue;
        const file = path.join(directory, name);
        const link = migrationLink(file);
        if (!link) continue;
        const group = peers.get(link.key) ?? [];
        group.push({ path: file, role: "original", status: "unchecked", bytes: link.bytes });
        peers.set(link.key, group);
    }
    return peers;
}

function migrationGame(file: RecoveryFile, root: string) {
    if (file.status !== "unchecked") return;
    const directory = path.dirname(file.path);
    const name = path.basename(file.path);
    const stem = file.role === "main" && directory === root ? path.basename(name, SAVE_FILE_EXTENSION)
        : file.role === "backup" && directory === backupsDirFor(root) ? backupStem(name) : undefined;
    if (!stem) return;
    const id = `@${stem.replace("__", "/")}`;
    if (isValidGameId(id) && (file.role === "backup" || SaveStore.fileNameFor(id) === name)) return id;
}

/** Rebuild pairs for each review. Never open either link in SQLite or infer ownership from bytes. */
function migrationPairs(root: string, files: RecoveryFile[], gameId?: string) {
    const pairs = new Map<RecoveryFile, { id: string; aliases: RecoveryFile[] }>();
    const directories = new Map<string, ReturnType<typeof migrationPeers>>();
    for (const file of files) {
        const id = migrationGame(file, root);
        if (!id || (gameId && gameId !== id)) continue;
        try {
            const directory = path.dirname(file.path);
            const parent = objectKey(directory, true);
            const link = migrationLink(file.path);
            if (!link) continue;
            let peers = directories.get(directory);
            if (!peers) {
                peers = migrationPeers(directory);
                directories.set(directory, peers);
            }
            const aliases = peers.get(link.key);
            // Another public name could belong to a different game. Require the whole link set.
            if (!aliases || link.links !== BigInt(aliases.length + 1)) continue;
            if (aliases.some(alias => migrationLink(alias.path)?.key !== link.key)
                || migrationLink(file.path)?.key !== link.key || objectKey(directory, true) !== parent) continue;
            file.bytes = link.bytes;
            if (file.reason === "save_cleanup_changed") delete file.reason;
            pairs.set(file, { id, aliases });
        } catch { /* Leave the existing conflict in place when the directory cannot be checked. */ }
    }
    return pairs;
}

function recoveryReport(root: string, error: SaveStoreError, files: RecoveryFile[], gameId?: string) {
    const pairs = error.reason === "save_recovery_required" ? migrationPairs(root, files, gameId) : undefined;
    if (!gameId && !pairs?.size) return saveError(error);
    // Keep a mixed directory report ungrouped instead of assigning its entries to one game.
    if (!gameId && pairs && pairs.size === files.length) {
        const ids = new Set([...pairs.values()].map(pair => pair.id));
        if (ids.size === 1) gameId = [...ids][0];
    }
    const entries = files.flatMap(file => [file, ...(pairs?.get(file)?.aliases ?? [])]);
    return saveError(new SaveStoreError(error.reason, entries.map(item => item.path), error.evidence,
        { ...(gameId && { gameId }), files: entries }), pairs?.size ? migrationLinkNotice() : undefined);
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
                throw new SaveStoreError("save_changed");
            }
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        throw storeError(error, file);
    }
}

function companions(file: string): string[] {
    return ["-wal", "-journal", "-shm"].map(suffix => file + suffix).filter(name => entry(name));
}

function hasCompanions(file: string): boolean {
    return ["-wal", "-journal", "-shm"].some((suffix) => !!entry(file + suffix));
}

/** Only official public names and the original, pinned preservation names may participate. */
function retainedGroup(root: string, gameId: string, installation: string) {
    const main = path.join(root, SaveStore.fileNameFor(gameId));
    const backups = backupsDirFor(root);
    const backupId = checkBackupDirectory(backups) ? objectKey(backups, true) : null;
    const files: RecoveryFile[] = [{ path: main, role: "main", status: "unchecked" }];
    if (backupId) for (const name of fs.readdirSync(backups).sort()) {
        if (backupStem(name) === path.parse(main).name) files.push({ path: path.join(backups, name), role: "backup", status: "unchecked" });
    }
    const pairs = migrationPairs(root, files, gameId);
    if (!pairs.size) return;
    const originals = files.map(file => {
        const link = migrationLink(file.path);
        const aliases = pairs.get(file)?.aliases.map(item => item.path) ?? [];
        if (link && aliases.length !== 1) conflict();
        return { file: file.path, alias: aliases[0] ?? null, object: link?.key.split(":", 2).join(":") ?? fileId(file.path) };
    });
    return { root, gameId, installation, rootId: objectKey(root, true), backupId, originals };
}

// A detached recovery name loses its public identity. Only a complete registration accounts for it.
function unassignedNames(root: string, reviewed: RetainedGroup[]) {
    const known = new Set(reviewed.flatMap(group => group.originals.map(item => item.alias)));
    return [root, backupsDirFor(root)].flatMap(dir => !checkBackupDirectory(dir) ? [] : fs.readdirSync(dir)
        .filter(name => migrationName.test(name.replace(/-(journal|wal|shm)$/, "")))
        .map(name => path.join(dir, name))
        .filter(file => !known.has(file)));
}

function reviewDirectory(directory: string) {
    if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) conflict();
    const identities: string[] = [];
    for (let dir = directory; ; dir = path.dirname(dir)) {
        identities.push(objectKey(dir, true));
        if (dir === path.dirname(dir)) break;
    }
    return identities;
}

function reviewFile(file: string, gameId: string, role: SaveLocationReview["files"][number]["role"]) {
    const key = objectKey(file);
    checkJournalHeader(file);
    const sha256 = fingerprint(file);
    if (key !== objectKey(file)) conflict();
    const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
    try {
        const result = db.transaction(() => inspectSave(db, gameId, true))();
        requireComplete(result, file);
        if (!result.digest || result.evidence.owner !== gameId || key !== objectKey(file)) conflict();
        return { key, manifest: result.digest, info: { path: file, role, version: result.version, sha256,
            latest: result.headers[0]?.updatedAt ?? null, evidence: result.evidence } };
    } finally { db.close(); }
}

function reviewRoot(root: string, gameId: string, group: RetainedGroup) {
    const directory = reviewDirectory(root);
    const backups = backupsDirFor(root);
    const backupDirectory = group.backupId ? reviewDirectory(backups) : [];
    if (group.rootId !== directory[0] || group.backupId !== (backupDirectory[0] ?? null) || !!group.backupId !== !!entry(backups)) changed();
    const main = path.join(root, SaveStore.fileNameFor(gameId));
    const names = new Set<string>();
    const entries: Pick<SaveLocationReview["files"][number], "path" | "role">[] = [];
    const add = (file: string, role: SaveLocationReview["files"][number]["role"]) => {
        if (names.has(file) || hasCompanions(file)) changed();
        names.add(file);
        objectKey(file);
        entries.push({ path: file, role });
    };
    for (const { file, alias, object: original } of group.originals) {
        if (file !== main && (path.dirname(file) !== backups || backupStem(path.basename(file)) !== path.parse(main).name)) changed();
        if (alias) {
            if (path.dirname(alias) !== path.dirname(file) || !migrationName.test(path.basename(alias))
                || fileId(alias) !== original) changed();
            add(alias, "original");
        } else if (fileId(file) !== original) changed();
        add(file, file === main ? "main" : "backup");
    }
    if (!names.has(main) || !group.originals.some(item => item.alias)) changed();
    for (const dir of group.backupId ? [root, backups] : [root]) {
        for (const name of fs.readdirSync(dir)) {
            const file = path.join(dir, name);
            if (file !== backups && !names.has(file)) changed();
        }
    }
    const versions = entries.map(item => reviewFile(item.path, gameId, item.role));
    for (const { info, key } of versions) if (key !== objectKey(info.path)) changed();
    return { directory, backupDirectory, versions };
}

export class SaveStoreRegistry {
    private readonly stores = new Map<string, SaveStore>();
    private savesDir: string;
    private readonly states = new Map<string, GameState>();
    private readonly operations: SaveOperations;
    private rootGeneration = 0;
    private activity = 0;
    private interrupted: SaveStoreError | undefined;
    private readonly active = new Set<string>();

    private readonly resolveDirectory: (() => string | undefined) | undefined;

    constructor(
        savesDir: string,
        private readonly playerVersion: string,
        operationDirectoryOrResolver: string | (() => string | undefined) = path.join(savesDir, ".save-operations"),
        private readonly installed: (gameId: string) => string | null = () => null,
        private readonly checkSetting?: (root: string) => void,
        resolveDirectory?: () => string | undefined,
    ) {
        this.savesDir = savesDir;
        if (typeof operationDirectoryOrResolver === "function") {
            this.resolveDirectory = operationDirectoryOrResolver;
            this.operations = new SaveOperations(path.join(savesDir, ".save-operations"));
        } else {
            this.operations = new SaveOperations(operationDirectoryOrResolver);
            this.resolveDirectory = resolveDirectory;
        }
        this.scanRecovery();
    }

    confirmDirectory(): boolean {
        if (!this.resolveDirectory) return true;
        const directory = this.resolveDirectory();
        if (directory === undefined) return false;
        if (directory !== this.savesDir) this.bindDirectory(directory);
        return true;
    }

    assertInstalled(scope: WriteScope) {
        if (!scope.installation || this.installed(scope.gameId) !== scope.installation) throw new StaleInstallationError();
    }

    private request(scope: WriteScope, operationId: string) {
        this.assertInstalled(scope);
        return { gameId: scope.gameId, installation: scope.installation, operationId: requireOperationId(operationId) };
    }

    getWriteStatus(scope: WriteScope, operationId: string) {
        return this.operations.requests.status(this.request(scope, operationId));
    }

    listPendingWrites(scope: WriteScope) {
        this.assertInstalled(scope);
        return this.operations.requests.list(scope);
    }

    closeOperation(scope: WriteScope, operationId: string) {
        return this.operations.requests.close(this.request(scope, operationId), () => this.assertInstalled(scope));
    }

    acknowledgeWrite(scope: WriteScope, operationId: string) {
        return this.operations.requests.acknowledge(this.request(scope, operationId), () => this.assertInstalled(scope));
    }

    getOperation(scope: WriteScope, operationId: string): PlayerSaveOperation | null {
        const op = this.operations.requests.operation(this.request(scope, operationId));
        if (!op) return null;
        const phases = { registered: "INTENT", writing: "WRITING", written: "SWITCHED", synced: "SYNCED", checked: "COMPLETE" } as const;
        return { operationId, phase: phases[op.phase], current: this.observePublication(op) };
    }

    private observePublication(op: SaveOperation): PlayerSaveOperation["current"] {
        const file = this.filePathFor(op.version.gameId);
        try {
            if (op.target !== file || objectKey(this.directory, true) !== op.parent || hasCompanions(file)) return "unknown";
            const stat = entry(file);
            if (!stat) return "absent";
            if (!stat.isFile() || stat.nlink !== 1) return "unknown";
            const proof = op.proof;
            if (!proof) return "unknown";
            checkJournalHeader(file);
            const before = objectKey(file);
            const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
            try {
                const matches = db.transaction(() => checkedManifest(db, op.version.gameId) === proof.manifest
                    && createHash("sha256").update(db.serialize()).digest("hex") === proof.sha256)();
                if (hasCompanions(file) || objectKey(file) !== before || objectKey(this.directory, true) !== proof.directory) return "unknown";
                return matches && before === proof.identity ? "matches" : "changed";
            } finally { db.close(); }
        } catch { return "unknown"; }
    }

    private review?: { id: string; expires: number; deadline: number; gameId: string; proof: string };

    private observeLinks(gameId: string) {
        const installation = this.installed(gameId);
        if (!installation || this.operations.retained(this.directory).some(item => item.gameId === gameId)) return;
        const group = retainedGroup(this.directory, gameId, installation);
        if (group) this.operations.retain(group);
    }

    private checkRetained(gameId: string, observe: boolean) {
        const main = this.filePathFor(gameId);
        const backups = this.backupsDirectory;
        try {
            const pending = this.operations.retained(this.directory).find(group => group.gameId === gameId);
            const entries = checkBackupDirectory(backups) ? fs.readdirSync(backups) : [];
            const stem = path.parse(main).name;
            const related = entries.filter(name => backupStem(name) === stem).map(name => path.join(backups, name));
            const detached = entries.filter(name => /-(journal|wal|shm)$/.test(name)
                && backupStem(name.replace(/-(journal|wal|shm)$/, "")) === stem);
            if (detached.length) throw recoveryConflict([main, ...detached.map(name => path.join(backups, name))], gameId);
            if (observe && !pending && [main, ...related].some(file => migrationLink(file))) this.observeLinks(gameId);
            if (pending || related.some(file => entry(file)?.nlink !== 1 || hasCompanions(file))) throw recoveryConflict([main], gameId);
            const reviewed = this.operations.retained(this.directory, true);
            const group = reviewed.find(item => item.gameId === gameId);
            if (group) {
                this.checkSetting?.(this.directory);
                const blocked = () => recoveryConflict(group.originals.flatMap(item => item.alias ? [item.file, item.alias] : [item.file]), gameId);
                if (group.rootId !== objectKey(this.directory, true) || group.installation !== this.installed(gameId)
                    || (group.backupId && group.backupId !== objectKey(backups, true))) throw blocked();
                for (const { file, alias, object, bound } of group.originals) {
                    if (fileId(file) !== bound || hasCompanions(file)
                        || (alias && (fileId(alias) !== object || hasCompanions(alias)))) throw blocked();
                }
            }
            if (!migrationLink(main) && unassignedNames(this.directory, reviewed).length) throw recoveryConflict([main], gameId);
        } catch (cause) {
            if (cause instanceof SaveStoreError && cause.reason === "save_recovery_required") throw cause;
            throw recoveryConflict([main], gameId);
        }
    }

    cancelReview(id?: string) {
        if (id === undefined || this.review?.id === id) {
            delete this.review;
        }
    }

    private inspectLocation(gameId: string) {
        const current = this.directory;
        if (!isValidGameId(gameId) || this.active.size || [...this.stores.values()].some(s => s.isOpen())) conflict();
        const operations = this.operations;
        const parents = reviewDirectory(operations.directory);
        const registry = objectKey(operations.file);
        const installation = this.installed(gameId);
        const groups = operations.retained(current);
        const group = groups.find(item => item.gameId === gameId);
        if (!group || groups.length !== 1 || !installation || group.installation !== installation
            || group.root !== current || operations.pending().length || operations.interruptedCopies().length
            || operations.linkedBackups().some(({ backup }) => backup.version.gameId === gameId)
            || fs.readdirSync(operations.directory).some(name => name !== path.basename(operations.file))) conflict();
        const working = reviewRoot(current, gameId, group);
        const main = working.versions.find(file => file.info.role === "main");
        if (!main || registry !== objectKey(operations.file)) conflict();
        fs.accessSync(main.info.path, fs.constants.W_OK);
        fs.accessSync(current, fs.constants.W_OK);
        const evidence = { working, parents, registry, digest: fingerprint(operations.file), group };
        const proof = JSON.stringify([evidence, this.activity, this.rootGeneration, this.state(gameId)]);
        return { evidence, proof, main, files: working.versions.map(file => file.info) };
    }

    beginReview(gameId: string, settings: string): SaveLocationReview {
        this.cancelReview();
        const { proof, files } = this.inspectLocation(gameId);
        const id = randomUUID();
        this.review = { id, expires: Date.now() + 120_000, deadline: performance.now() + 120_000, gameId, proof: JSON.stringify([proof, settings]) };
        return { id, destination: this.directory, gameId, files };
    }

    confirmReview(id: string, settings: () => string) {
        const review = this.review;
        this.cancelReview();
        if (!review || review.id !== id || Date.now() >= review.expires || performance.now() >= review.deadline) conflict();
        const { gameId } = review;
        const result = this.inspectLocation(gameId);
        const setting = settings();
        if (JSON.stringify([result.proof, setting]) !== review.proof || Date.now() >= review.expires || performance.now() >= review.deadline) conflict();
        // The pending record protects all ordinary access through the rebind and second inspection.
        this.bindDirectory(this.directory);
        const bound = this.inspectLocation(gameId);
        if (JSON.stringify(bound.evidence) !== JSON.stringify(result.evidence) || settings() !== setting
            || Date.now() >= review.expires || performance.now() >= review.deadline) conflict();
        const group = result.evidence.group;
        const versions = new Map(bound.evidence.working.versions.map(({ info, key }) => [info.path, key]));
        for (const [file, key] of versions) if (objectKey(file) !== key) changed();
        if (objectKey(this.operations.file) !== bound.evidence.registry || objectKey(group.root, true) !== group.rootId
            || (group.backupId && objectKey(this.backupsDirectory, true) !== group.backupId)) changed();
        this.operations.resolve(group, group.originals.map(({ file }) => versions.get(file)!.split(":", 2).join(":")));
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
            if (deleteSaves) this.checkPending(gameId);
            if (lifecycle !== state.lifecycle || installation !== this.installed(gameId)
                || (deleteSaves && (generation !== this.rootGeneration || commits !== state.commits
                    || !original || original !== observe()))) conflict();
        };
    }

    locationDecision() {
        this.cancelReview();
        const activity = this.activity;
        const root = this.directory;
        const identity = this.isAvailable() ? objectKey(root, true) : null;
        return () => {
            if (this.active.size || activity !== this.activity || root !== this.directory
                || identity !== (this.isAvailable() ? objectKey(root, true) : null)) conflict();
        };
    }

    private scanRecovery(target?: string): void {
        this.interrupted = undefined;
        const roots = target ? [this.directory, target] : [this.directory];
        let copies: string[];
        let pending: SaveOperation[];
        try {
            copies = this.operations.interruptedCopies().filter(file => roots.some(root => within(file, root)));
            pending = this.operations.pending().filter(op => roots.some(root => within(op.target, root)
                || ((op.kind === "candidate" || op.kind === "backup") && within(op.version.main, root))));
        } catch (error) {
            this.interrupted = error instanceof SaveStoreError ? error : recoveryConflict([this.operations.directory]);
            return;
        }
        try {
            for (const root of roots) {
                const reviewed = this.operations.retained(root, true);
                const registered = this.operations.retained(root);
                if ((target && reviewed.length) || (!entry(root) && registered.length)) {
                    this.interrupted = recoveryConflict([...registered, ...reviewed].flatMap(group =>
                        group.originals.flatMap(item => item.alias ? [item.file, item.alias] : [item.file])));
                    return;
                }
                if (!entry(root)) continue;
                this.interrupted = linkedRecovery(this.operations, root);
                if (this.interrupted) return;
                const paths = recoveryFiles(root);
                if (root === this.directory) {
                    for (const file of paths) {
                        if (!migrationLink(file)) continue;
                        const role = path.dirname(file) === root ? "main" : "backup";
                        const id = migrationGame({ role, path: file, status: "unchecked" }, root);
                        if (id) this.observeLinks(id);
                    }
                }
                const retained = this.operations.retained(root);
                if (retained.length) {
                    this.interrupted = recoveryConflict(retained.flatMap(group => group.originals.map(item => item.file)),
                        retained.length === 1 && root === this.directory ? retained[0]!.gameId : undefined);
                    return;
                }
                if (!paths.length) paths.push(...unassignedNames(root, reviewed));
                if (paths.length) {
                    const previous = paths.find(file => /\.nlsave(?:\.old(?:-|$)|-(?:journal|wal|shm)$)/.test(file));
                    const main = previous?.slice(0, previous.lastIndexOf(SAVE_FILE_EXTENSION) + SAVE_FILE_EXTENSION.length);
                    const gameId = main && path.dirname(main) === root ? `@${path.parse(main).name.replace("__", "/")}` : undefined;
                    const group = main ? [main, ...paths.filter(file => file.startsWith(main + ".old")
                        || file.startsWith(main + "-") || /^\.import-/.test(path.basename(file)))] : paths;
                    this.interrupted = recoveryConflict(group, gameId);
                    return;
                }
            }
            const first = pending[0];
            if (first) {
                const { gameId, main } = first.version;
                const group = pending.filter(op => op.version.main === main);
                this.interrupted = recoveryConflict([main, ...group.map(op => op.target), ...copies], gameId,
                    new Map(group.map(op => [op.target, op])));
            } else if (copies.length) this.interrupted = recoveryConflict(copies);
        } catch (error) {
            if (error instanceof SaveStoreError) this.interrupted = error;
            else throw error;
        }
    }

    listForLauncher(gameId: string) {
        const { headers, reason, ...status } = this.get(gameId).listForLauncher();
        if (!reason) return { headers, ...status };
        const error = this.launcherError(new SaveStoreError(reason, [this.filePathFor(gameId)], status.evidence), gameId);
        return { headers, ...restrictedStatus(error, headers.length > 0), ...status };
    }

    /** Enrich only explicit launcher failures. No SQLite inspection of live files or journal groups. */
    launcherError(cause: unknown, expectedGame?: string) {
        const error = storeError(cause);
        const gameId = error.recovery?.gameId ?? expectedGame;
        if (!error.details.length || error.reason === "save_location_unavailable") return saveError(error);
        const files: RecoveryFile[] = error.recovery?.files.map(file => ({ ...file })) ?? [];
        if (!gameId) return recoveryReport(this.savesDir, error, files);
        const add = (file: string, role: RecoveryFile["role"]) => {
            if (!files.some(item => item.path === file)) files.push({ path: file, role, status: "unchecked" });
        };
        if (files.some(item => item.operationId)) add(this.operations.file, "registry");
        for (const file of error.details) if (!files.some(item => item.path === file)) {
            const role = file === this.filePathFor(gameId) ? "main"
                : within(file, this.backupsDirectory) ? "backup"
                : error.reason === "save_choose_new" ? "export" : "original";
            if (error.recovery) files.push(...recoveryConflict([file]).recovery!.files);
            else add(file, role);
        }
        if (files.some(f => f.path === this.filePathFor(gameId))) {
            const stem = path.parse(this.filePathFor(gameId)).name;
            try {
                if (checkBackupDirectory(this.backupsDirectory)) {
                    for (const name of fs.readdirSync(this.backupsDirectory)) {
                        if (backupStem(name) === stem) add(path.join(this.backupsDirectory, name), "backup");
                    }
                }
            } catch { add(this.backupsDirectory, "temporary"); }
        }
        for (const item of files) {
            const file = item.path;
            if (file === this.operations.directory) item.role = "registry";
            if (item.role === "companion" || item.role === "registry") continue;
            try {
                const group = companions(file);
                if (group.length) item.companions = group;
                for (const sidecar of group) add(sidecar, "companion");
                const stat = entry(file);
                if (!stat) {
                    item.status = "missing";
                    continue;
                }
                item.bytes = stat.size;
                if (error.evidence && file === error.details[0]) {
                    item.evidence = error.evidence;
                    item.status = "inspected";
                    item.reason = error.reason;
                    continue;
                }
                if (group.length || !error.recovery || migrationName.test(path.basename(file))) continue;
                const identity = objectKey(file);
                if ([...this.stores.values()].some(s => s.isOpen() && fileId(s.filePath) === fileId(file))) {
                    item.reason = "save_busy";
                    continue;
                }
                checkJournalHeader(file);
                const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
                try {
                    const result = db.transaction(() => inspectSave(db, gameId, false, true))();
                    if (identity !== objectKey(file)) changed();
                    item.evidence = result.evidence;
                    const reason = inspectionFailure(result);
                    if (reason) item.reason = reason;
                    item.status = "inspected";
                } finally { db.close(); }
            } catch (cause) { item.reason = storeError(cause).reason; }
        }
        let review: "linked" | "current" | "settings" | undefined;
        if (error.reason === "save_recovery_required") {
            try {
                const group = this.operations.retained(this.directory).find(item => item.gameId === gameId);
                if (!group && this.operations.retained(this.directory, true).some(item => item.gameId === gameId)) {
                    try { this.checkSetting?.(this.directory); } catch { review = "settings"; }
                }
                if (group) {
                    review = "current";
                    for (const { file, alias } of group.originals) {
                        add(file, file === this.filePathFor(gameId) ? "main" : "backup");
                        if (!alias) continue;
                        if (migrationLink(file) || migrationLink(alias)) review = "linked";
                        if (!migrationLink(alias)) add(alias, "original");
                        for (const side of companions(alias)) add(side, "companion");
                    }
                }
            } catch { /* Keep the file diagnostics when the registry is unavailable. */ }
        }
        const report = recoveryReport(this.savesDir, error, files, gameId);
        if (review && report.recovery) Object.assign(report.recovery, { locationReview: review });
        return report;
    }

    /** Recheck both roots before migration. Orphans remain at their original paths. */
    checkRelocation(target: string): void {
        this.cancelReview();
        this.scanRecovery(target);
        if (this.interrupted) throw this.interrupted;
        if (within(target, this.operations.directory)) conflict();
    }

    private checkPending(gameId: string): void {
        const main = this.filePathFor(gameId);
        this.get(gameId).hasManagedSource();
        const reviewed = this.operations.retained(this.directory, true).find(group => group.gameId === gameId);
        if (reviewed) throw recoveryConflict(reviewed.originals.map(item => item.file), gameId);
        const pending = this.operations.pending().filter(op => op.target === main ||
            (op.kind === "candidate" && op.version.main === main) ||
            (op.kind === "backup" && op.version.gameId === gameId && within(op.target, this.backupsDirectory)));
        if (pending.length) throw recoveryConflict(pending.map(op => op.target), gameId, new Map(pending.map(op => [op.target, op])));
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
        return this.confirmDirectory() && isDirectoryAvailable(this.savesDir);
    }

    /** Points at another directory. Closes every open file first; callers move the files. */
    setDirectory(savesDir: string, duringRelocation = false): void {
        if (!duringRelocation) this.checkRelocation(savesDir);
        this.bindDirectory(savesDir);
    }

    private bindDirectory(savesDir: string) {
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

    private createStore(gameId: string): SaveStore {
        return new SaveStore(
            gameId,
            this.filePathFor(gameId),
            this.backupsDirectory,
            this.playerVersion,
            this.operations,
            this.state(gameId),
            () => this.installed(gameId),
            () => this.rootGeneration,
            () => { this.activity++; },
            observe => this.checkRetained(gameId, observe),
            id => Array.from(this.stores.values()).some(store => store.isOpen() && fileId(store.filePath) === id),
            () => {
                if (!this.confirmDirectory()) throw new Error(t("errors.savesPaused"));
            },
        );
    }

    get(gameId: string): SaveStore {
        if (!this.confirmDirectory()) throw new Error(t("errors.savesPaused"));
        const existing = this.stores.get(gameId);
        if (existing) {
            return existing;
        }
        if (!this.isAvailable()) {
            throw new SaveStoreError("save_location_unavailable", [this.directory]);
        }
        const store = this.createStore(gameId);
        this.stores.set(gameId, store);
        return store;
    }

    importFrom(gameId: string, source: string): SaveSummary {
        if (!isValidGameId(gameId)) conflict();
        if (!this.confirmDirectory()) throw new SaveStoreError("save_location_unavailable", [this.savesDir]);
        if (!this.isAvailable()) throw new SaveStoreError("save_location_unavailable", [this.directory]);
        const store = this.stores.get(gameId) ?? this.createStore(gameId);
        let recovery = false;
        const stat = entry(store.filePath);
        if (stat) {
            if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0) recovery = true;
            else {
                try { validateCurrent(store.filePath, gameId, false); }
                catch (error) { recovery = storeError(error, store.filePath).code === "corrupt"; }
            }
        }
        const summary = recovery ? store.recoverImportFrom(source) : store.importFrom(source);
        this.stores.set(gameId, store);
        return summary;
    }

    /** A summary without creating a file for a game that has never saved. */
    peek(gameId: string) {
        const { headers, ...saveStatus } = this.listForLauncher(gameId);
        return { ...summarize(headers), saveStatus };
    }

    /** Bind the removal decision before uninstall. Validate the entire set again before the first unlink. */
    prepareRemoval(gameId: string): () => boolean {
        this.checkPending(gameId);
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
    const check = () => {
        const applicationId = database.pragma("application_id", { simple: true });
        const version = database.pragma("user_version", { simple: true });
        if (applicationId === SAVE_APPLICATION_ID && version === SAVE_SCHEMA_VERSION
            && columns(database, "slots").length && columns(database, "persistence").length) {
            const identity = currentIdentity(database);
            if (identity.owner === gameId && identity.version === String(version)) return;
        }
        // Keep the diagnostic counts and ownership decision in the same read view.
        requireComplete(inspectSave(database, gameId), database.name);
    };
    if (database.inTransaction) check();
    else database.transaction(check)();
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
    if (!entry(file)?.isFile() || hasCompanions(file)) throw new SaveStoreError("save_changed");
    checkJournalHeader(file);
    try {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
            return db.transaction(() => {
                const result = inspectSave(db, gameId, false, allowLegacy);
                requireComplete(result, file);
                return summarize(result.headers);
            })();
        } finally {
            db.close();
        }
    } catch (error) {
        throw storeError(error, file);
    }
}

export function validateSaveFile(filePath: string, expectedGameId: string): SaveSummary {
    return validateCurrent(filePath, expectedGameId, true);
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
    throw new SaveStoreError("save_cleanup_changed");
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
