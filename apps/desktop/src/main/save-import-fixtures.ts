import path from "node:path";
import Database from "better-sqlite3";
import { SAVE_APPLICATION_ID, SAVE_SCHEMA_VERSION } from "./save-format";

export const gameId = "@a/b";
const metaSchema = "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";
export const slotColumns = [
    "id TEXT PRIMARY KEY",
    "header_json TEXT NOT NULL",
    "saved_game_json TEXT NOT NULL",
    "capture BLOB",
    "capture_mime TEXT",
    "updated_at INTEGER NOT NULL",
];
const persistenceSchema = "CREATE TABLE persistence (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)";

export function createSave(root: string, options: {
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
        if (options.version !== 0) {
            database.exec(`INSERT INTO meta VALUES ('createdAt', '2026-01-01T00:00:00Z'), ('schemaVersion', '1'), ('lastPlayerVersion', 'test')`);
        }
        database.exec(options.slots ?? `CREATE TABLE slots (${slotColumns.join(", ")})`);
        if (options.persistence !== null) {
            database.exec(options.persistence ?? persistenceSchema);
        }
    } finally {
        database.close();
    }
    return filePath;
}
