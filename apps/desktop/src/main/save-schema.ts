import type Database from "better-sqlite3";

export const tables = {
    meta: ["key", "value"],
    slots: ["id", "header_json", "saved_game_json", "capture", "capture_mime", "updated_at"],
    persistence: ["key", "value_json"],
};
export type Table = keyof typeof tables;
type Column = { name: string; type: string; hidden: number; notnull: number; pk: number; dflt_value: string | null };

export function columns(db: Database.Database, table: Table): Column[] {
    const list = db.pragma("main.table_list") as { name: string; type: string }[];
    if (!list.some(row => row.name === table && row.type === "table")) return [];
    return db.pragma(`main.table_xinfo(${table})`) as Column[];
}

export function extraColumns(layout: Column[], table: Table): Column[] {
    return layout.filter(col => !tables[table].includes(col.name));
}

// Only literal defaults can be copied to a legacy table without executing an expression.
function supportedExtra(col: Column): boolean {
    return /^[A-Za-z_][A-Za-z_0-9]*$/.test(col.name) && col.type.toUpperCase() === "TEXT" && !col.pk && !col.hidden
        && (col.dflt_value === null ? !col.notnull : /^'(?:[^']|'')*'$/.test(col.dflt_value));
}

export function validTable(db: Database.Database, table: Table, layout: Column[], legacy: boolean, sql: string): boolean {
    // Ignore quoted identifiers, literals and comments when checking constraints.
    const tokens = sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_][A-Za-z_0-9$]*/g) ?? [];
    if (tokens.some(token => /^(check|references|conflict|without|strict)$/i.test(token))
        || tokens.some((token, i) => /^collate$/i.test(token) && !/^binary$/i.test(tokens[i + 1] ?? ""))
        || (db.pragma(`foreign_key_list(${table})`) as unknown[]).length) return false;
    const names = tables[table];
    if (!extraColumns(layout, table).every(supportedExtra)) return false;
    return names.every((name, i) => {
        const col = layout.find(c => c.name === name);
        const type = name === "capture" ? "BLOB" : name === "updated_at" ? "INTEGER" : "TEXT";
        return col && !col.hidden && col.type.toUpperCase() === type && (i === 0
            ? col.pk === 1 || legacy : !col.pk && !!col.notnull === !name.startsWith("capture"));
    });
}

export function validIndexes(db: Database.Database, table: Table, legacy: boolean): boolean {
    const indexes = db.pragma(`index_list(${table})`) as { name: string; origin: string; unique: number; partial: number }[];
    let primary = false;
    for (const index of indexes) {
        const keys = db.prepare(`SELECT name, coll, desc FROM pragma_index_xinfo(?) WHERE key = 1`).all(index.name) as
            { name: string; coll: string; desc: number }[];
        const key = keys[0];
        if (index.partial || keys.length !== 1 || !key || key.coll !== "BINARY") return false;
        if (index.name === "slots_updated_at") {
            if (table !== "slots" || index.unique || key.name !== "updated_at" || key.desc !== 1) return false;
        } else {
            if (primary || !index.unique || key.name !== tables[table][0] || key.desc
                || !(index.origin === "pk" || (legacy && index.origin === "u"))) return false;
            primary = true;
        }
    }
    return primary;
}
