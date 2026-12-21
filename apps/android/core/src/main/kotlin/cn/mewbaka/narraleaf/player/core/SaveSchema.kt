package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection

internal val saveTables = mapOf(
    "meta" to listOf("key", "value"),
    "slots" to listOf("id", "header_json", "saved_game_json", "capture", "capture_mime", "updated_at"),
    "persistence" to listOf("key", "value_json"),
)

internal data class SaveColumn(
    val name: String, val type: String, val required: Boolean, val default: String?, val pk: Long, val hidden: Boolean,
)

internal fun columns(db: SQLiteConnection, table: String): List<SaveColumn> {
    require(table in saveTables)
    db.prepare("PRAGMA main.table_list").use {
        while (true) {
            if (!it.step()) return emptyList()
            if (it.getText(1) == table && it.getText(2) == "table") break
        }
    }
    return buildList {
        db.prepare("PRAGMA main.table_xinfo($table)").use {
            while (it.step()) add(SaveColumn(it.getText(1), it.getText(2).uppercase(), it.getLong(3) != 0L,
                if (it.isNull(4)) null else it.getText(4), it.getLong(5), it.getLong(6) != 0L))
        }
    }
}

internal val extraName = Regex("[A-Za-z_][A-Za-z_0-9]*")
private val literal = Regex("'(?:[^']|'')*'")
private val tokens = Regex("""'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\r\n]*|/\*[\s\S]*?\*/|[A-Za-z_][A-Za-z_0-9$]*""")

internal fun validTable(db: SQLiteConnection, table: String, layout: List<SaveColumn>, sql: String, legacy: Boolean): Boolean {
    val words = tokens.findAll(sql).map { it.value.lowercase() }.toList()
    if (words.any { it in setOf("check", "references", "conflict", "without", "strict") } ||
        words.indices.any { words[it] == "collate" && words.getOrNull(it + 1) != "binary" }) return false
    db.prepare("PRAGMA foreign_key_list($table)").use { if (it.step()) return false }
    val names = saveTables.getValue(table)
    for (col in layout.filter { it.name !in names }) {
        if (!extraName.matches(col.name) || col.type != "TEXT" || col.pk != 0L || col.hidden ||
            (col.default?.let { !literal.matches(it) } ?: col.required)) return false
    }
    for ((i, name) in names.withIndex()) {
        val col = layout.find { it.name == name } ?: return false
        val type = when (name) { "capture" -> "BLOB"; "updated_at" -> "INTEGER"; else -> "TEXT" }
        if (col.hidden || col.type != type || (if (i == 0) !legacy && col.pk != 1L else col.pk != 0L || col.required == name.startsWith("capture"))) return false
    }
    return true
}

internal fun validIndexes(db: SQLiteConnection, table: String, legacy: Boolean): Boolean {
    var primary = false
    db.prepare("PRAGMA index_list($table)").use { index ->
        while (index.step()) {
            val name = index.getText(1)
            val unique = index.getLong(2) != 0L
            if (index.getLong(4) != 0L) return false
            db.prepare("SELECT name, coll, desc FROM pragma_index_xinfo(?) WHERE key=1").use {
                it.bindText(1, name)
                if (!it.step() || it.isNull(0) || it.getText(1) != "BINARY") return false
                if (name == "slots_updated_at") {
                    if (table != "slots" || unique || it.getText(0) != "updated_at" || it.getLong(2) != 1L) return false
                } else {
                    val origin = index.getText(3)
                    if (primary || !unique || !(origin == "pk" || legacy && origin == "u") || it.getText(0) != saveTables.getValue(table).first() || it.getLong(2) != 0L) return false
                    primary = true
                }
                if (it.step()) return false
            }
        }
    }
    return primary
}
