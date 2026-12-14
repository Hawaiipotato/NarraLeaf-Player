import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { MAX_PERSISTENCE_VALUE_BYTES, MAX_SAVED_GAME_JSON_BYTES, normalizeSaveId, normalizeUserMetadata, parseStoredHeader, SAVE_APPLICATION_ID, SAVE_SCHEMA_VERSION } from "./save-format";

const tables = {
    meta: ["key", "value"],
    slots: ["id", "header_json", "saved_game_json", "capture", "capture_mime", "updated_at"],
    persistence: ["key", "value_json"],
};

function check(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("Incomplete save snapshot");
    }
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Scan ordinary tables in a single read transaction. Preserve the original JSON and storage types. */
export function saveManifest(database: Database.Database, gameId: string, purpose: "snapshot" | "import" = "snapshot"): string {
    check(database.inTransaction);
    const hash = createHash("sha256");
    function field(type: string, bytes: Buffer | null): void {
        const length = Buffer.alloc(8);
        length.writeBigUInt64BE(BigInt(bytes?.length ?? 0));
        hash.update(type).update(length);
        if (bytes) {
            hash.update(bytes);
        }
    }
    const app = database.pragma("application_id", { simple: true });
    const version = database.pragma("user_version", { simple: true });
    check(app === SAVE_APPLICATION_ID && (version === SAVE_SCHEMA_VERSION || (purpose === "import" && version === 0)));
    field("format", Buffer.from(`${app}/${version}`));
    const integrity = database.prepare("PRAGMA integrity_check").pluck().all();
    check(integrity.length === 1 && integrity[0] === "ok");
    const schema = database.prepare(`SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL
        ORDER BY type, name`).iterate() as Iterable<{ type: string; name: string; sql: string }>;
    for (const row of schema) {
        check(purpose === "import" || (row.type === "table" && Object.hasOwn(tables, row.name))
            || (row.type === "index" && row.name === "slots_updated_at"));
        field("schema", Buffer.from(row.sql));
    }
    const meta = new Map<string, string>();
    for (const [table, columns] of Object.entries(tables)) {
        const layout = database.pragma(`table_xinfo(${table})`) as { name: string; hidden: number }[];
        if (purpose === "snapshot") {
            check(layout.length === columns.length && layout.every((col, i) => col.name === columns[i] && !col.hidden));
        } else if (!layout.length && table === "persistence" && version === 0) {
            continue;
        }
        field("table", Buffer.from(table));
        const projection = columns.map((column) => `typeof(${column}), CAST(${column} AS BLOB)`).join(", ");
        const rows = database.prepare(`SELECT ${projection} FROM ${table} NOT INDEXED ORDER BY ${columns[0]} COLLATE BINARY`)
            .raw().iterate() as Iterable<(string | Buffer | null)[]>;
        let count = 0;
        let previous: string | undefined;
        for (const row of rows) {
            function bytes(i: number, type: string): Buffer {
                const value = row[2 * i + 1];
                check(row[2 * i] === type && Buffer.isBuffer(value));
                return value;
            }
            function text(i: number): string {
                return decoder.decode(bytes(i, "text"));
            }
            const key = text(0);
            check(key !== previous);
            previous = key;
            if (table === "meta") {
                meta.set(key, text(1));
            } else if (table === "slots") {
                const raw = JSON.parse(text(1));
                const header = parseStoredHeader(raw);
                check(normalizeSaveId(key) === key && raw.id === key);
                check(String(Date.parse(header.updatedAt)) === decoder.decode(bytes(5, "integer")));
                check((raw.line === undefined || typeof raw.line === "string")
                    && (raw.speaker === undefined || typeof raw.speaker === "string"));
                normalizeUserMetadata(header.user);
                check(bytes(2, "text").length <= MAX_SAVED_GAME_JSON_BYTES);
                JSON.parse(text(2));
                if (row[6] !== "null" || row[8] !== "null") {
                    check(bytes(3, "blob").length <= 8 * 1024 * 1024 && ["image/png", "image/jpeg", "image/webp"].includes(text(4)));
                }
            } else {
                check(key.length >= 1 && key.length <= 512 && bytes(1, "text").length <= MAX_PERSISTENCE_VALUE_BYTES);
                JSON.parse(text(1));
            }
            for (let i = 0; i < row.length; i += 2) {
                field(row[i] as string, row[i + 1] as Buffer | null);
            }
            count++;
        }
        field("count", Buffer.from(String(count)));
    }
    check(meta.get("gameId") === gameId);
    // The importer can migrate older saves with fewer metadata fields.
    if (purpose === "snapshot" || meta.has("schemaVersion")) {
        check(meta.get("schemaVersion") === String(version));
    }
    if (purpose === "snapshot" || meta.has("createdAt")) {
        check(Number.isFinite(Date.parse(meta.get("createdAt") ?? "")));
    }
    if (purpose === "snapshot" || meta.has("lastPlayerVersion")) {
        check(meta.get("lastPlayerVersion"));
    }
    return hash.digest("hex");
}
