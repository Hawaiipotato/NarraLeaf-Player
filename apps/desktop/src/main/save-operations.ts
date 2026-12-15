import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { admit, SaveRequests, type NumberedWrite } from "./save-requests";
import { t } from "./i18n";

export type SaveVersion = {
    gameId: string;
    installation: string | null;
    lifecycle: number;
    root: string;
    rootId: string;
    rootGeneration: number;
    main: string;
    fileId: string | null;
    commits: number;
};

export type SaveProof = {
    identity: string;
    directory: string;
    sha256: string;
    manifest: string;
};

export type RetainedGroup = {
    gameId: string;
    installation: string;
    root: string;
    rootId: string;
    backupId: string | null;
    originals: { file: string; alias: string | null; object: string; bound?: string }[];
};

type Intent = {
    kind: "create" | "candidate" | "backup" | "export";
    target: string;
    parent: string;
    version: SaveVersion;
    sourceManifest?: string;
    source?: { path: string; identity: string; sha256: string };
    outputManifest?: string;
    candidateId?: string;
};

export type SaveOperation = Intent & {
    id: string;
    creator: string;
    started: number;
    phase: "registered" | "writing" | "written" | "synced" | "checked";
    objectId?: string;
    proof?: SaveProof;
};

function unavailable(): never {
    throw Object.assign(new Error(t("errors.saveReadFailed")), { code: "EIO" });
}

/** Persistent observations of local writes. A receipt cannot authorize a later import. */
export class SaveOperations {
    private readonly creator = randomUUID();
    readonly file: string;
    private identity: string | undefined;

    readonly requests: SaveRequests;

    constructor(readonly directory: string) {
        this.requests = new SaveRequests(directory,
            () => !this.identity && !fs.lstatSync(this.directory, { throwIfNoEntry: false }),
            (write, run) => this.access(write, run));
        this.file = path.join(directory, "operations.sqlite");
    }

    private syncDirectory(directory: string): void {
        if (process.platform === "win32") return;
        const fd = fs.openSync(directory, "r");
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }

    private access<T>(write: boolean, run: (database: Database.Database) => T): T {
        const dir = fs.lstatSync(this.directory, { throwIfNoEntry: false });
        if (!dir && write && !this.identity) fs.mkdirSync(this.directory, { mode: 0o700 });
        else if (!dir?.isDirectory()) unavailable();
        const creating = !dir;
        if (["-wal", "-shm", "-journal"].some(suffix => fs.lstatSync(this.file + suffix, { throwIfNoEntry: false }))) {
            unavailable();
        }
        const fileId = () => {
            const stat = fs.lstatSync(this.file, { bigint: true });
            if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) unavailable();
            return `${stat.dev}:${stat.ino}`;
        };
        if (!creating && (this.identity ??= fileId()) !== fileId()) unavailable();
        const db = new Database(this.file, { fileMustExist: !creating, readonly: !write, timeout: 5000 });
        try {
            if (write) db.pragma("synchronous = FULL");
            if (creating) {
                db.exec(`CREATE TABLE operations (
                    id TEXT PRIMARY KEY, target TEXT NOT NULL, phase TEXT NOT NULL, record TEXT NOT NULL
                ); CREATE UNIQUE INDEX unfinished ON operations(target) WHERE phase <> 'checked'`);
                this.identity = fileId();
                this.syncDirectory(this.directory);
                this.syncDirectory(path.dirname(this.directory));
            }
            const result = run(db);
            if (fileId() !== this.identity) unavailable();
            return result;
        } finally {
            db.close();
        }
    }

    /** An observed link set remains pending if a public name is later rebound. */
    retained(root: string, reviewed = false): RetainedGroup[] {
        if (!this.identity && !fs.lstatSync(this.directory, { throwIfNoEntry: false })) return [];
        return this.access(false, db => {
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retained_saves'").get()) return [];
            const rows = db.prepare("SELECT game, record FROM retained_saves WHERE root=? AND reviewed=? ORDER BY game").all(root, Number(reviewed)) as
                { game: string; record: string }[];
            return rows.map(row => {
                const group = JSON.parse(row.record) as RetainedGroup;
                if (group.root !== root || group.gameId !== row.game || !group.installation || !group.rootId
                    || !Array.isArray(group.originals) || !group.originals.length) unavailable();
                for (const { file, alias, object, bound } of group.originals) {
                    if (!object || (reviewed && !bound) || ![root, path.join(root, "backups")].includes(path.dirname(file))
                        || file !== path.resolve(file) || !file.endsWith(".nlsave")
                        || (alias !== null && (alias !== path.resolve(alias) || path.dirname(alias) !== path.dirname(file)
                            || !/^\.[a-f0-9-]{36}\.recovery$/.test(path.basename(alias))))) unavailable();
                }
                return group;
            });
        });
    }

    retain(group: RetainedGroup): void {
        this.access(true, db => db.transaction(() => {
            db.exec(`CREATE TABLE IF NOT EXISTS retained_saves (
                root TEXT, game TEXT, record TEXT NOT NULL, reviewed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(root, game)
            )`);
            db.prepare("INSERT OR IGNORE INTO retained_saves(root, game, record) VALUES (?,?,?)")
                .run(group.root, group.gameId, JSON.stringify(group));
        })());
    }

    resolve(group: RetainedGroup, objects: string[]): void {
        this.access(true, db => {
            const bound = { ...group, originals: group.originals.map((item, index) => ({ ...item, bound: objects[index] })) };
            const result = db.prepare(`UPDATE retained_saves SET reviewed=1, record=?
                WHERE root=? AND game=? AND record=? AND reviewed=0`)
                .run(JSON.stringify(bound), group.root, group.gameId, JSON.stringify(group));
            if (result.changes !== 1) unavailable();
        });
    }

    initialize(): void {
        this.access(true, () => undefined);
    }

    pending(): SaveOperation[] {
        if (!this.identity && !fs.lstatSync(this.directory, { throwIfNoEntry: false })) return [];
        return this.access(false, db => {
            const rows = db.prepare("SELECT record FROM operations WHERE phase <> 'checked'").pluck().all() as string[];
            return rows.map(row => JSON.parse(row) as SaveOperation);
        });
    }

    /** Checked copies leave the pending queue together, but the receipt still links the pair. */
    linkedBackups(): { backup: SaveOperation; candidate: SaveOperation }[] {
        if (!this.identity && !fs.lstatSync(this.directory, { throwIfNoEntry: false })) return [];
        return this.access(false, db => {
            const rows = db.prepare(`SELECT b.record AS backup, c.record AS candidate
                FROM operations b JOIN operations c ON c.id = json_extract(b.record, '$.candidateId')
                WHERE b.phase = 'checked' AND json_extract(b.record, '$.kind') = 'backup'
                ORDER BY b.rowid DESC`).all() as { backup: string; candidate: string }[];
            return rows.flatMap(row => {
                const backup = JSON.parse(row.backup) as SaveOperation;
                const candidate = JSON.parse(row.candidate) as SaveOperation;
                if (candidate.kind !== "candidate" || candidate.version.main !== backup.version.main
                    || candidate.version.gameId !== backup.version.gameId || candidate.id !== backup.candidateId
                    || ![this.directory, candidate.version.root].includes(path.dirname(candidate.target))
                    || !/^\.import-[a-f0-9-]+\.tmp$/.test(path.basename(candidate.target))) return [];
                return [{ backup, candidate }];
            });
        });
    }

    /** Include private copies with no matching completion record. Never adopt an orphan by name. */
    interruptedCopies(): string[] {
        if (!this.identity && !fs.lstatSync(this.directory, { throwIfNoEntry: false })) return [];
        const files = fs.readdirSync(this.directory).filter(name => /\.tmp(?:-journal|-shm|-wal)?$/.test(name));
        if (!files.length) return [];
        return this.access(false, db => {
            const receipt = db.prepare("SELECT record FROM operations WHERE target = ? AND phase = 'checked'").pluck();
            return files.map(name => path.join(this.directory, name)).filter(file => {
                const record = receipt.get(file) as string | undefined;
                if (!record) return true;
                const op = JSON.parse(record) as SaveOperation;
                const stat = fs.lstatSync(file, { bigint: true });
                return op.kind !== "candidate" || !stat.isFile() || stat.nlink !== 1n
                    || op.proof?.identity !== `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
            });
        });
    }

    begin(intent: Intent, request?: NumberedWrite) {
        let record: SaveOperation = { ...intent, id: randomUUID(), creator: this.creator, started: Date.now(), phase: "registered" };
        this.access(true, db => db.transaction(() => {
            if (request) admit(db, request, record.id);
            db.prepare("INSERT INTO operations VALUES (?, ?, ?, ?)")
                .run(record.id, record.target, record.phase, JSON.stringify(record));
        })());
        const advance = (update: Partial<SaveOperation>) => {
            const next = { ...record, ...update };
            this.access(true, db => {
                const result = db.prepare("UPDATE operations SET phase = ?, record = ? WHERE id = ? AND phase = ?")
                    .run(next.phase, JSON.stringify(next), record.id, record.phase);
                if (result.changes !== 1) unavailable();
            });
            record = next;
        };
        return {
            id: record.id,
            writing: () => advance({ phase: "writing" }),
            // Only the live copier can retract its exact intent before identifying an output.
            cancelUnwrittenImport: () => {
                if ((record.kind !== "candidate" && record.kind !== "backup") || !record.source
                    || record.phase !== "writing" || record.objectId !== undefined) unavailable();
                this.access(true, db => {
                    const result = db.prepare(`DELETE FROM operations
                        WHERE id = ? AND target = ? AND phase = 'writing' AND record = ?`)
                        .run(record.id, record.target, JSON.stringify(record));
                    if (result.changes !== 1) unavailable();
                });
            },
            identify: (objectId: string) => advance({ objectId }),
            written: (objectId: string, outputManifest: string) => advance({ phase: "written", objectId, outputManifest }),
            synced: () => advance({ phase: "synced" }),
            checked: (proof: SaveProof) => advance({ phase: "checked", proof }),
        };
    }
}
