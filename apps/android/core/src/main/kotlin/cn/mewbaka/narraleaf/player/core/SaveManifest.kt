package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import java.nio.ByteBuffer
import java.security.MessageDigest
import kotlinx.serialization.json.JsonObject

/** Scan the current read view. Include storage types and original bytes, including encoded JSON. */
internal fun saveManifest(database: SQLiteConnection, gameId: String): ByteArray {
    val tables = mapOf(
        "meta" to listOf("key", "value"),
        "slots" to listOf("id", "header_json", "saved_game_json", "capture", "capture_mime", "updated_at"),
        "persistence" to listOf("key", "value_json"),
    )
    val digest = MessageDigest.getInstance("SHA-256")
    fun field(type: String, bytes: ByteArray) {
        digest.update(type.toByteArray())
        digest.update(ByteBuffer.allocate(8).putLong(bytes.size.toLong()).array())
        digest.update(bytes)
    }
    database.prepare("PRAGMA application_id").use { check(it.step() && it.getLong(0) == SaveFormat.APPLICATION_ID.toLong()) }
    database.prepare("PRAGMA user_version").use { check(it.step() && it.getLong(0) == SaveFormat.SCHEMA_VERSION.toLong()) }
    field("format", "${SaveFormat.APPLICATION_ID}/${SaveFormat.SCHEMA_VERSION}".toByteArray())
    database.prepare("PRAGMA integrity_check").use { check(it.step() && it.getText(0) == "ok" && !it.step()) }
    database.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").use {
        while (it.step()) {
            check((it.getText(0) == "table" && it.getText(1) in tables) ||
                (it.getText(0) == "index" && it.getText(1) == "slots_updated_at"))
            field("schema", it.getText(2).toByteArray())
        }
    }
    val meta = mutableMapOf<String, String>()
    for ((table, columns) in tables) {
        database.prepare("PRAGMA table_xinfo($table)").use {
            for (column in columns) {
                check(it.step() && it.getText(1) == column && it.getLong(6) == 0L)
                val expected = when (column) {
                    "capture" -> "BLOB"
                    "updated_at" -> "INTEGER"
                    else -> "TEXT"
                }
                check(it.getText(2).uppercase() == expected)
            }
            check(!it.step())
        }
        field("table", table.toByteArray())
        val projection = columns.joinToString { "typeof($it), CAST($it AS BLOB)" }
        var count = 0L
        var previous: String? = null
        database.prepare("SELECT $projection FROM $table NOT INDEXED ORDER BY ${columns.first()} COLLATE BINARY").use { row ->
            while (row.step()) {
                val values = columns.indices.map { i ->
                    val type = row.getText(i * 2)
                    val value = if (type == "null") byteArrayOf() else row.getBlob(i * 2 + 1)
                    field(type, value)
                    value
                }
                fun text(i: Int): String {
                    check(row.getText(2 * i) == "text")
                    return checkNotNull(JsonValues.decodeUtf8(values[i]))
                }
                val key = text(0)
                check(previous != key)
                previous = key
                when (table) {
                    "meta" -> meta[key] = text(1)
                    "slots" -> {
                        val raw = JsonValues.json.parseToJsonElement(text(1)) as JsonObject
                        val header = SaveFormat.parseStoredHeader(text(1))
                        check(SaveFormat.normalizeSaveId(key) == key && raw["id"].asStringOrNull() == key)
                        check(row.getText(10) == "integer" && values[5].decodeToString().toLong() == IsoTime.parseMillis(header.updatedAt))
                        for (name in listOf("line", "speaker")) check(name !in raw || raw[name].asStringOrNull() != null)
                        SaveFormat.normalizeJsonValue(header.user, "metadata", SaveFormat.MAX_USER_METADATA_BYTES)
                        check(values[2].size <= SaveFormat.MAX_SAVED_GAME_JSON_BYTES)
                        JsonValues.json.parseToJsonElement(text(2))
                        if (row.getText(6) != "null" || row.getText(8) != "null") {
                            check(row.getText(6) == "blob" && values[3].size <= 8 * 1024 * 1024)
                            check(text(4) in setOf("image/png", "image/jpeg", "image/webp"))
                        }
                    }
                    "persistence" -> {
                        check(key.length in 1..512 && values[1].size <= SaveFormat.MAX_PERSISTENCE_VALUE_BYTES)
                        JsonValues.json.parseToJsonElement(text(1))
                    }
                }
                count++
            }
        }
        field("count", count.toString().toByteArray())
    }
    check(meta["gameId"] == gameId && meta["schemaVersion"] == SaveFormat.SCHEMA_VERSION.toString())
    check(IsoTime.parseMillis(meta.getValue("createdAt")) != null && !meta["lastPlayerVersion"].isNullOrEmpty())
    return digest.digest()
}
