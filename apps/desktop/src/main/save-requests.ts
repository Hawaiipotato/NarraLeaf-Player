import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { PlayerKnownWriteStatus, PlayerPendingWrite, PlayerSaveWriteStatus } from "@narraleaf/player-protocol";
import { SaveStoreError } from "./save-errors";
import { SaveInputError, normalizeSaveId } from "./save-format";
import type { SaveOperation } from "./save-operations";

export class StaleInstallationError extends Error {}

export type WriteTarget = Pick<PlayerPendingWrite, "kind" | "target">;
export type WriteScope = { gameId: string; installation: string };
type Request = WriteScope & { operationId: string };
export type NumberedWrite = Request & WriteTarget;
type Row = Request & {
    kind: WriteTarget["kind"] | null;
    target: string | null;
    firstId: string | null;
    record: string | null;
    phase: string | null;
    active: number;
};
type Access = <T>(write: boolean, run: (db: Database.Database) => T) => T;

export function requireOperationId(id: unknown): string {
    if (typeof id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(id)) throw new SaveInputError("Invalid operationId");
    return id;
}

function conflict(): never { throw new SaveStoreError("save_changed"); }
function unavailable(): never { throw new SaveStoreError("save_read_failed"); }

function firstWrite(row: Row): SaveOperation | null {
    if (row.firstId === null) return null;
    if (!row.record) unavailable();
    let op: SaveOperation;
    try { op = JSON.parse(row.record) as SaveOperation; }
    catch { unavailable(); }
    if (!op || !op.version || !["registered", "writing", "written", "synced", "checked"].includes(op.phase)
        || op.id !== row.firstId || op.phase !== row.phase || op.kind !== "create" || op.version.gameId !== row.gameId
        || op.version.installation !== row.installation || (op.phase === "checked" && !op.proof)) unavailable();
    return op;
}

/** The durable admission and the first publication intent share one commit in operations.sqlite. */
export function admit(db: Database.Database, request: Request | NumberedWrite, firstId?: string) {
    const write = "kind" in request ? request : null;
    db.exec(`CREATE TABLE IF NOT EXISTS write_requests (
        gameId TEXT NOT NULL, installation TEXT NOT NULL, operationId TEXT NOT NULL,
        kind TEXT, target TEXT, firstId TEXT UNIQUE, acknowledged INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(gameId, installation, operationId),
        CHECK ((kind IS NULL AND target IS NULL AND firstId IS NULL) OR
               (kind IN ('slot','persistence') AND target IS NOT NULL))
    ); CREATE INDEX IF NOT EXISTS active_writes ON write_requests(gameId) WHERE active = 1`);
    const result = db.prepare(`INSERT INTO write_requests(gameId,installation,operationId,kind,target,firstId,active)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(gameId,installation,operationId) DO NOTHING`)
        .run(request.gameId, request.installation, request.operationId, write?.kind ?? null, write?.target ?? null, firstId ?? null,
            Number(!!write && !firstId));
    if (!result.changes) conflict();
}

/**
 * SQLite holds a per-game lock across admission, publication and cleanup. The lock database has
 * no content. Process exit releases it even when the caller never received a response. A leftover active
 * marker is live only while that lock is held. First publications also require a checked receipt.
 */
export class SaveRequests {
    constructor(
        private readonly directory: string,
        private readonly empty: () => boolean,
        private readonly access: Access,
    ) {}

    private pristine() {
        if (!this.empty()) return false;
        if (fs.lstatSync(`${this.directory}.locks`, { throwIfNoEntry: false })) unavailable();
        return true;
    }

    private open(game: string, readonly: boolean) {
        const locks = `${this.directory}.locks`;
        if (!readonly) fs.mkdirSync(locks, { mode: 0o700, recursive: true });
        if (!fs.lstatSync(locks).isDirectory()) unavailable();
        const file = path.join(locks, `writes-${createHash("sha256").update(game).digest("hex")}.lock`);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0)) unavailable();
        return new Database(file, { readonly, fileMustExist: readonly, timeout: readonly ? 0 : 5000 });
    }

    private busy(game: string): boolean {
        try {
            const lock = this.open(game, true);
            try { lock.prepare("SELECT 1 FROM sqlite_master").all(); }
            finally { lock.close(); }
            return false;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "SQLITE_BUSY") return true;
            throw error;
        }
    }

    exclusive<T>(game: string, run: () => T): T {
        if (this.pristine()) this.access(true, () => undefined);
        const lock = this.open(game, false);
        try {
            // This database only owns the OS lock. The registry and saves use FULL synchronous writes.
            lock.pragma("journal_mode = MEMORY");
            lock.exec("BEGIN EXCLUSIVE");
            this.finishOrdinary(game);
            try { return run(); }
            finally { this.finishOrdinary(game); }
        } finally { lock.close(); }
    }

    private finishOrdinary(game: string) {
        this.access(true, db => {
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='write_requests'").get()
                && db.prepare("SELECT 1 FROM write_requests WHERE gameId = ? AND active = 1").get(game)) {
                db.prepare("UPDATE write_requests SET active = 0 WHERE gameId = ? AND active = 1").run(game);
            }
        });
    }

    register(request: NumberedWrite) {
        this.access(true, db => db.transaction(() => admit(db, request))());
    }

    private rows(scope: WriteScope, operationId?: string): Row[] {
        if (this.pristine()) return [];
        return this.access(false, db => {
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='write_requests'").get()) return [];
            return db.prepare(`SELECT w.*, o.record, o.phase
                FROM write_requests w LEFT JOIN operations o ON w.firstId = o.id
                WHERE w.gameId = ? AND w.installation = ? AND ${operationId === undefined
                    ? "w.acknowledged = 0 AND w.kind IS NOT NULL" : "w.operationId = ?"} ORDER BY w.rowid`)
                .all(scope.gameId, scope.installation, ...(operationId === undefined ? [] : [operationId])) as Row[];
        });
    }

    private state(row: Row, locked = false): PlayerKnownWriteStatus["state"] {
        if (row.kind === null) return "closed";
        const op = firstWrite(row);
        if (op) return op.phase === "checked" ? "ended" : "pending";
        return row.active && !locked && this.busy(row.gameId) ? "pending" : "ended";
    }

    status(request: Request): PlayerSaveWriteStatus {
        const row = this.rows(request, request.operationId)[0];
        return { operationId: request.operationId, state: row ? this.state(row) : "unseen" };
    }

    operation(request: Request) {
        const row = this.rows(request, request.operationId)[0];
        return row ? firstWrite(row) : null;
    }

    list(scope: WriteScope): PlayerPendingWrite[] {
        return this.rows(scope).map(row => {
            const { operationId, kind, target } = row;
            if (!kind || !target || (kind === "slot" ? normalizeSaveId(target) !== target
                : kind !== "persistence" || target.length > 512)) unavailable();
            return { operationId: requireOperationId(operationId), kind, target, state: this.state(row) };
        });
    }

    close(request: Request, check: () => void): PlayerKnownWriteStatus {
        return this.exclusive(request.gameId, () => {
            check();
            const { operationId } = request;
            const row = this.rows(request, operationId)[0];
            if (row) return { operationId, state: this.state(row, true) };
            this.access(true, db => db.transaction(() => admit(db, request))());
            return { operationId, state: "closed" };
        });
    }

    acknowledge(request: Request, check: () => void) {
        // A second window that observes a live write cannot acknowledge it on the owner's behalf.
        const observed = this.status(request).state;
        if (observed !== "ended" && observed !== "closed") conflict();
        return this.exclusive(request.gameId, () => {
            check();
            const { gameId, installation, operationId } = request;
            const row = this.rows(request, operationId)[0];
            if (!row) conflict();
            const state = this.state(row, true);
            if (state !== "ended" && state !== "closed") conflict();
            this.access(true, db => db.prepare(`UPDATE write_requests SET acknowledged = 1
                WHERE gameId = ? AND installation = ? AND operationId = ? AND acknowledged = 0`)
                .run(gameId, installation, operationId));
            return null;
        });
    }
}
