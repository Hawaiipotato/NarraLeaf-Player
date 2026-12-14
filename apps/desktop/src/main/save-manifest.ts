import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { isValidGameId } from "@narraleaf/player-protocol";
import type { SaveEvidence } from "@narraleaf/player-launcher-protocol";
import { MAX_PERSISTENCE_VALUE_BYTES, MAX_SAVED_GAME_JSON_BYTES, normalizeSaveId, normalizeUserMetadata,
    parseStoredHeader, SAVE_APPLICATION_ID, SAVE_SCHEMA_VERSION, SaveInputError, type StoredSaveHeader } from "./save-format";
import { columns, extraColumns, tables, validIndexes, validTable, type Table } from "./save-schema";

type Row = (string | Buffer | null)[];
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function text(row: Row, i: number, limit = Infinity): string | undefined {
    const value = row[i * 2 + 1];
    if (row[i * 2] !== "text" || !Buffer.isBuffer(value) || value.length > limit) return;
    try {
        return decoder.decode(value);
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return undefined;
    }
}

function json(db: Database.Database, value?: string): unknown {
    if (!value || value.includes("\0") || !db.prepare("SELECT json_valid(?)").pluck().get(value)) return undefined;
    try {
        return JSON.parse(value);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return undefined;
    }
}

// Both readers accept the same calendar dates and explicit UTC offsets.
function timestamp(value?: string): boolean {
    if (!value || !/^\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-7]):[0-5]\d))?$/.test(value)) return false;
    const date = new Date(value.slice(0, 10));
    return Number.isFinite(Date.parse(value)) && Number.isFinite(date.valueOf()) && date.toISOString().startsWith(value.slice(0, 10));
}

function slotId(value?: string): string | undefined {
    try {
        return value && normalizeSaveId(value) === value ? value : undefined;
    } catch (error) {
        if (!(error instanceof SaveInputError)) throw error;
        return undefined;
    }
}

function slotHeader(db: Database.Database, row: Row, id?: string): StoredSaveHeader | undefined {
    const raw = json(db, text(row, 1)) as Record<string, unknown> | null;
    if (!id || !raw || raw.id !== id || row[10] !== "integer" || [raw.line, raw.speaker].some(v => v !== undefined && typeof v !== "string")) return;
    try {
        const header = parseStoredHeader(raw);
        normalizeUserMetadata(header.user);
        if (timestamp(header.createdAt) && timestamp(header.updatedAt) && String(Date.parse(header.updatedAt)) === row[11]?.toString()) return header;
    } catch (error) {
        if (!(error instanceof SaveInputError || error instanceof RangeError)) throw error;
    }
}

export function captureFrom(row: Row) {
    if (row[6] === "null" && row[8] === "null") return null;
    const bytes = row[7];
    const mime = text(row, 4);
    if (row[6] === "blob" && Buffer.isBuffer(bytes) && bytes.length <= 8 * 1024 * 1024 && mime && ["image/png", "image/jpeg", "image/webp"].includes(mime)) {
        return { bytes, mime };
    }
    return undefined;
}

function projection(names: string[], available: Set<string>): string {
    return names.map(name => available.has(name) ? `typeof("${name}"), CAST("${name}" AS BLOB)` : "'missing', NULL").join(", ");
}

function* rows(db: Database.Database, table: Table, ordered: boolean, key?: string): Generator<Row> {
    const layout = columns(db, table);
    const available = new Set(layout.filter(col => !col.hidden).map(col => col.name));
    const names = [...tables[table]];
    if (ordered) names.push(...extraColumns(layout, table).map(col => col.name).filter(name => /^[A-Za-z_][A-Za-z_0-9]*$/.test(name)));
    const first = names[0]!;
    if (!names.some(name => available.has(name)) || (key !== undefined && !available.has(first))) throw new MissingTable();
    const where = key !== undefined ? `WHERE ${first} COLLATE BINARY = ?` : "";
    const order = ordered && available.has(first) ? `ORDER BY ${first} COLLATE BINARY` : "";
    const query = db.prepare(`SELECT ${projection(names, available)} FROM main.${table} NOT INDEXED ${where} ${order}`).raw();
    yield* query.iterate(...(key === undefined ? [] : [key])) as Iterable<Row>;
}

class MissingTable extends Error {}

export function readSlot(db: Database.Database, key: string) {
    let result;
    for (const row of rows(db, "slots", false, key)) {
        const header = slotHeader(db, row, slotId(text(row, 0)));
        const payload = json(db, text(row, 2, MAX_SAVED_GAME_JSON_BYTES));
        if (result || !header || header.id !== key || payload === undefined) throw new Error("Invalid slot");
        result = { header, payload, capture: captureFrom(row) ?? null };
    }
    return result;
}

function persistence(db: Database.Database, row: Row) {
    const key = text(row, 0);
    const value = json(db, text(row, 1, MAX_PERSISTENCE_VALUE_BYTES));
    return key && key.length <= 512 && value !== undefined ? { key, value } : undefined;
}

export function readPersistence(db: Database.Database, key?: string) {
    const entries = new Map<string, unknown>();
    for (const row of rows(db, "persistence", false, key)) {
        const pair = persistence(db, row);
        if (!pair) {
            if (key !== undefined) throw new Error("Invalid persistence value");
            continue;
        }
        if (entries.has(pair.key)) throw new Error("Duplicate persistence key");
        entries.set(pair.key, pair.value);
    }
    return entries;
}

// Only local structural failures permit continuing with a different table in this read view.
function probe(db: Database.Database, inspect: () => boolean): boolean {
    try {
        return inspect();
    } catch (error) {
        if (error instanceof MissingTable) return false;
        if (db.inTransaction && /^SQLITE_CORRUPT/.test(String((error as { code?: string }).code))) return false;
        throw error;
    }
}

function metadata(db: Database.Database, visit?: (row: Row) => void) {
    const values = new Map<string, string>();
    const seen = new Set<string>();
    let valid = true;
    const complete = probe(db, () => {
        for (const row of rows(db, "meta", !!visit)) {
            visit?.(row);
            const key = text(row, 0);
            const value = text(row, 1);
            const normalized = key?.trim().toLowerCase();
            if (!key || !normalized || key.includes("\0") || key !== key.trim() || seen.has(normalized)
                || !value || value.includes("\0")) {
                valid = false;
                continue;
            }
            seen.add(normalized);
            values.set(key, value);
        }
        return true;
    });
    const owner = values.get("gameId");
    const indexed = complete && valid && isValidGameId(owner) && probe(db, () => {
        const matches = db.prepare("SELECT typeof(value), CAST(value AS BLOB) FROM main.meta WHERE key='gameId'").raw().all() as Row[];
        return matches.length === 1 && text(matches[0]!, 0) === owner;
    });
    return { values, owner: indexed ? owner : null };
}

export function currentIdentity(db: Database.Database) {
    const { owner, values } = metadata(db);
    return { owner, version: values.get("schemaVersion") };
}

/** The diagnostic scan runs without ORDER BY so a bad page cannot discard rows already read.
 * A manifest instead streams in binary key order and requires a complete view. */
export function inspectSave(db: Database.Database, gameId: string, manifest = false, allowLegacy = false) {
    if (!db.inTransaction) throw new Error("Save inspection requires a read view");
    const hash = manifest ? createHash("sha256") : null;
    function field(type: string, bytes: Buffer | null) {
        if (!hash) return;
        const length = Buffer.alloc(8);
        length.writeBigUInt64BE(BigInt(bytes?.length ?? 0));
        hash.update(type).update(length);
        if (bytes) hash.update(bytes);
    }
    const app = db.pragma("application_id", { simple: true });
    const version = db.pragma("user_version", { simple: true }) as number;
    const legacy = allowLegacy && version === 0;
    const issues = new Set<SaveEvidence["issues"][number]>();
    if (app !== SAVE_APPLICATION_ID || db.pragma("encoding", { simple: true }) !== "UTF-8" || db.pragma("journal_mode", { simple: true }) !== "delete") issues.add("format");
    if (version !== SAVE_SCHEMA_VERSION && !legacy) issues.add("version");
    field("format", Buffer.from(`${app}/${version}`));
    const schema = new Map<string, string>();
    const objects = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all() as { type: string; name: string; sql: string }[];
    for (const row of objects) {
        if (row.type === "table" && Object.hasOwn(tables, row.name)) schema.set(row.name, row.sql);
        else if (row.type !== "index" || row.name !== "slots_updated_at") issues.add("structure");
        field("schema", Buffer.from(row.sql));
    }
    let count = 0;
    function visit(row: Row) {
        count++;
        for (let i = 0; i < row.length; i += 2) field(row[i] as string, row[i + 1] as Buffer | null);
    }
    field("table", Buffer.from("meta"));
    const { owner, values } = metadata(db, manifest ? visit : undefined);
    field("count", Buffer.from(String(count)));
    if (!owner || owner !== gameId) issues.add("identity");
    if (!legacy && !values.has("schemaVersion")) issues.add("metadata");
    if (values.has("schemaVersion") && values.get("schemaVersion") !== String(version)) issues.add("version");
    if (((!legacy || values.has("createdAt")) && !timestamp(values.get("createdAt"))) || (!legacy && !values.get("lastPlayerVersion")?.trim())) issues.add("metadata");
    const evidence: SaveEvidence = { owner, issues: [], readable: 0, payloadOnly: 0, damaged: 0, captureIssues: 0,
        validPersistence: 0, invalidPersistence: 0, slotsComplete: false, persistenceComplete: false };
    const headers: StoredSaveHeader[] = [];
    for (const table of Object.keys(tables) as Table[]) {
        if (legacy && table === "persistence" && !schema.has(table)) {
            evidence.persistenceComplete = true;
            continue;
        }
        const layout = columns(db, table);
        const structure = validTable(db, table, layout, legacy, schema.get(table) ?? "");
        if (!structure) issues.add("structure");
        if (layout.length && !validIndexes(db, table, legacy)) issues.add("index");
        if (table === "meta") continue;
        field("table", Buffer.from(table));
        count = 0;
        const seen = new Set<string>();
        const scanned = probe(db, () => {
            for (const row of rows(db, table, manifest)) {
                if (manifest) visit(row);
                const key = text(row, 0);
                const unique = key && !seen.has(key);
                if (key) seen.add(key);
                if (table === "slots") {
                    const id = unique ? slotId(key) : undefined;
                    const header = slotHeader(db, row, id);
                    const payload = json(db, text(row, 2, MAX_SAVED_GAME_JSON_BYTES));
                    if (!id || payload === undefined) evidence.damaged++;
                    else if (!header) evidence.payloadOnly++;
                    else headers.push(header);
                    if (captureFrom(row) === undefined) evidence.captureIssues++;
                } else if (unique && persistence(db, row)) evidence.validPersistence++;
                else evidence.invalidPersistence++;
            }
            return true;
        });
        field("count", Buffer.from(String(count)));
        const complete = scanned && tables[table].every(name => layout.some(c => !c.hidden && c.name === name));
        if (table === "slots") evidence.slotsComplete = complete;
        else evidence.persistenceComplete = complete;
    }
    evidence.readable = headers.length;
    if (!evidence.slotsComplete || evidence.damaged || evidence.payloadOnly || evidence.captureIssues) issues.add("slots");
    if (!evidence.persistenceComplete || evidence.invalidPersistence) issues.add("persistence");
    if (!issues.has("structure") && !probe(db, () => {
        const results = db.prepare("PRAGMA integrity_check").pluck().all();
        return results.length === 1 && results[0] === "ok";
    })) issues.add("integrity");
    evidence.issues = [...issues];
    headers.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
    const trusted = !issues.has("identity") && !issues.has("format") && !issues.has("version");
    return { evidence, headers: trusted ? headers : [], digest: hash?.digest("hex"), version };
}

export function saveManifest(db: Database.Database, gameId: string, purpose: "snapshot" | "import" = "snapshot"): string {
    const result = inspectSave(db, gameId, true, purpose === "import");
    if (result.evidence.issues.length || !result.digest) throw new Error("Incomplete save snapshot");
    return result.digest;
}
