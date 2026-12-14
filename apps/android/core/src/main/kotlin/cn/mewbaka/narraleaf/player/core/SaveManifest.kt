package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.SQLiteException
import java.nio.ByteBuffer
import java.security.MessageDigest
import kotlinx.serialization.json.*

private class MissingTable : Exception()
private data class Cell(val type: String, val bytes: ByteArray) {
    fun text(limit: Int = Int.MAX_VALUE): String? =
        if (type == "text" && bytes.size <= limit) JsonValues.decodeUtf8(bytes) else null
}
private typealias Row = List<Cell>

// Bind keys and project only known, ordinary columns. A direct table scan keeps earlier rows on page failure.
private fun rows(db: SQLiteConnection, table: String, ordered: Boolean = false, key: String? = null, visit: (Row) -> Unit) {
    val layout = columns(db, table)
    val available = layout.filterNot { it.hidden }.map { it.name }.toSet()
    val names = saveTables.getValue(table).toMutableList()
    if (ordered) names.addAll(layout.map { it.name }.filter { it !in names && extraName.matches(it) })
    val first = names.first()
    if (names.none { it in available } || (key != null && first !in available)) throw MissingTable()
    val projection = names.joinToString { if (it in available) "typeof(\"$it\"), CAST(\"$it\" AS BLOB)" else "'missing', NULL" }
    val where = if (key != null) "WHERE $first COLLATE BINARY = ?" else ""
    val order = if (ordered && first in available) "ORDER BY $first COLLATE BINARY" else ""
    db.prepare("SELECT $projection FROM main.$table NOT INDEXED $where $order").use { row ->
        if (key != null) row.bindText(1, key)
        while (row.step()) visit(names.indices.map { i ->
            Cell(row.getText(i * 2), if (row.isNull(i * 2 + 1)) byteArrayOf() else row.getBlob(i * 2 + 1))
        })
    }
}

private fun json(db: SQLiteConnection, text: String?): JsonElement? {
    if (text.isNullOrEmpty() || '\u0000' in text) return null
    // The Kotlin tree parser also accepts bare words. Check the complete JSON grammar first.
    db.prepare("SELECT json_valid(?)").use {
        it.bindText(1, text)
        if (!it.step() || it.getLong(0) != 1L) return null
    }
    return try { JsonValues.json.parseToJsonElement(text) } catch (_: IllegalArgumentException) { null }
}

private val date = Regex("""\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-7]):[0-5]\d))?""")
private fun timestamp(value: String?) = value != null && date.matches(value) && IsoTime.parseMillis(value) != null
private fun slotId(value: String?): String? = try {
    value?.takeIf { SaveFormat.normalizeSaveId(it) == it }
} catch (_: SaveInputException) { null }

private fun slotHeader(db: SQLiteConnection, row: Row, id: String?): StoredSaveHeader? {
    if (id == null || row[5].type != "integer") return null
    val text = row[1].text() ?: return null
    val raw = json(db, text) as? JsonObject ?: return null
    if (raw["id"].asStringOrNull() != id || listOf("line", "speaker").any { it in raw && raw[it].asStringOrNull() == null }) return null
    return try {
        val header = SaveFormat.parseStoredHeader(text)
        SaveFormat.normalizeJsonValue(header.user, "metadata", SaveFormat.MAX_USER_METADATA_BYTES)
        header.takeIf { timestamp(it.createdAt) && timestamp(it.updatedAt) &&
            IsoTime.parseMillis(it.updatedAt).toString() == row[5].bytes.decodeToString() }
    } catch (_: SaveInputException) { null }
}

private fun capture(row: Row): StoredCapture? {
    val mime = row[4].text() ?: return null
    return if (row[3].type == "blob" && row[3].bytes.size <= 8 * 1024 * 1024 &&
        mime in setOf("image/png", "image/jpeg", "image/webp")) StoredCapture(row[3].bytes, mime) else null
}

internal data class DecodedSlot(val header: StoredSaveHeader, val payload: JsonElement, val capture: StoredCapture?)
internal fun readSlot(db: SQLiteConnection, key: String): DecodedSlot? {
    var result: DecodedSlot? = null
    rows(db, "slots", key = key) { row ->
        val header = checkNotNull(slotHeader(db, row, slotId(row[0].text())))
        val payload = checkNotNull(json(db, row[2].text(SaveFormat.MAX_SAVED_GAME_JSON_BYTES)))
        check(result == null && header.id == key)
        result = DecodedSlot(header, payload, capture(row))
    }
    return result
}

private fun persistence(db: SQLiteConnection, row: Row): Pair<String, JsonElement>? {
    val key = row[0].text()?.takeIf { it.length in 1..512 } ?: return null
    return key to (json(db, row[1].text(SaveFormat.MAX_PERSISTENCE_VALUE_BYTES)) ?: return null)
}

internal fun readPersistence(db: SQLiteConnection, key: String? = null): JsonObject {
    val entries = linkedMapOf<String, JsonElement>()
    rows(db, "persistence", key = key) { row ->
        val pair = persistence(db, row)
        if (pair == null) check(key == null) else check(entries.put(pair.first, pair.second) == null)
    }
    return JsonObject(entries)
}

private fun probe(block: () -> Unit): Boolean = try {
    block()
    true
} catch (_: MissingTable) {
    false
} catch (error: SQLiteException) {
    if (error.message?.contains("database disk image is malformed") != true) throw error
    false
}

private fun metadata(db: SQLiteConnection, visit: ((Row) -> Unit)? = null): Pair<String?, Map<String, String>> {
    val values = mutableMapOf<String, String>()
    val seen = mutableSetOf<String>()
    var valid = true
    val complete = probe {
        rows(db, "meta", visit != null) { row ->
            visit?.invoke(row)
            val key = row[0].text()
            val value = row[1].text()
            if (key.isNullOrBlank() || '\u0000' in key || key != key.trim() || !seen.add(key.lowercase()) ||
                value.isNullOrEmpty() || '\u0000' in value) valid = false
            else values[key] = value
        }
    }
    val owner = values["gameId"]
    var indexed = false
    if (complete && valid && GameId.isValid(owner)) probe {
        db.prepare("SELECT typeof(value), CAST(value AS BLOB) FROM main.meta WHERE key='gameId'").use {
            indexed = it.step() && it.getText(0) == "text" && JsonValues.decodeUtf8(it.getBlob(1)) == owner && !it.step()
        }
    }
    return owner.takeIf { indexed } to values
}

/** Verify the first transaction against the request before taking its logical digest. */
internal fun checkInitialRows(
    db: SQLiteConnection, expected: Map<String, String>, slot: SaveFormat.StoredRecord?, persistence: Pair<String, String>?,
) {
    check(metadata(db).second == expected)
    var slots = 0
    rows(db, "slots") { row ->
        check(slot != null && ++slots == 1)
        check(row[0].text() == slot.header.id && row[1].text() == SaveFormat.encodeHeader(slot.header))
        check(row[2].text() == slot.savedGameJson && row[5].bytes.decodeToString() == slot.updatedAtMillis.toString())
        val image = slot.capture
        if (image == null) check(row[3].type == "null" && row[4].type == "null")
        else check(row[3].type == "blob" && row[3].bytes.contentEquals(image.bytes) && row[4].text() == image.mime)
    }
    check((slots == 0) == (slot == null))
    var keys = 0
    rows(db, "persistence") { row ->
        check(persistence != null && ++keys == 1)
        check(row[0].text() == persistence.first && row[1].text() == persistence.second)
    }
    check((keys == 0) == (persistence == null))
}

internal fun currentIdentity(db: SQLiteConnection) = metadata(db).let { it.first to it.second["schemaVersion"] }

internal data class SaveInspection(
    val headers: List<StoredSaveHeader>, val issues: Set<String>, val evidence: JsonObject,
    val owner: String?, val version: Long, val digest: ByteArray?,
)

internal fun inspectSave(db: SQLiteConnection, gameId: String, manifest: Boolean = false, allowLegacy: Boolean = false): SaveInspection {
    val hash = if (manifest) MessageDigest.getInstance("SHA-256") else null
    fun field(type: String, bytes: ByteArray) {
        if (hash == null) return
        hash.update(type.toByteArray())
        hash.update(ByteBuffer.allocate(8).putLong(bytes.size.toLong()).array())
        hash.update(bytes)
    }
    val issues = linkedSetOf<String>()
    val app = pragmaLong(db, "application_id")
    val version = pragmaLong(db, "user_version")
    fun pragmaText(name: String) = db.prepare("PRAGMA $name").use { check(it.step()); it.getText(0) }
    if (app != SaveFormat.APPLICATION_ID.toLong() || pragmaText("encoding") != "UTF-8" || pragmaText("journal_mode") != "delete") issues.add("format")
    val legacy = allowLegacy && version == 0L
    if (!legacy && version != SaveFormat.SCHEMA_VERSION.toLong()) issues.add("version")
    field("format", "$app/$version".toByteArray())
    val schema = mutableMapOf<String, String>()
    db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").use {
        while (it.step()) {
            val type = it.getText(0)
            val name = it.getText(1)
            if (type == "table" && name in saveTables) schema[name] = it.getText(2)
            else if (type != "index" || name != "slots_updated_at") issues.add("structure")
            field("schema", it.getText(2).toByteArray())
        }
    }
    var count = 0
    fun visit(row: Row) {
        count++
        row.forEach { field(it.type, it.bytes) }
    }
    field("table", "meta".toByteArray())
    val (owner, values) = metadata(db, if (manifest) ::visit else null)
    field("count", count.toString().toByteArray())
    if (owner != gameId) issues.add("identity")
    val schemaVersion = values["schemaVersion"]
    if (schemaVersion != null && schemaVersion != version.toString()) issues.add("version")
    if ((!legacy && (schemaVersion == null || values["lastPlayerVersion"].isNullOrBlank())) ||
        ((!legacy || "createdAt" in values) && !timestamp(values["createdAt"]))) issues.add("metadata")
    var damaged = 0
    var payloadOnly = 0
    var captureIssues = 0
    var validPersistence = 0
    var invalidPersistence = 0
    var slotsComplete = false
    var persistenceComplete = false
    val headers = mutableListOf<StoredSaveHeader>()
    for ((table, names) in saveTables) {
        if (legacy && table == "persistence" && table !in schema) {
            persistenceComplete = true
            continue
        }
        val layout = columns(db, table)
        if (!validTable(db, table, layout, schema[table].orEmpty(), legacy)) issues.add("structure")
        if (layout.isNotEmpty() && !validIndexes(db, table, legacy)) issues.add("index")
        if (table == "meta") continue
        field("table", table.toByteArray())
        count = 0
        val seen = mutableSetOf<String>()
        val scanned = probe {
            rows(db, table, manifest) { row ->
                if (manifest) visit(row)
                val key = row[0].text()
                val unique = key != null && seen.add(key)
                if (table == "slots") {
                    val id = if (unique) slotId(key) else null
                    val header = slotHeader(db, row, id)
                    val payload = json(db, row[2].text(SaveFormat.MAX_SAVED_GAME_JSON_BYTES))
                    if (id == null || payload == null) damaged++
                    else if (header == null) payloadOnly++
                    else headers.add(header)
                    if ((row[3].type != "null" || row[4].type != "null") && capture(row) == null) captureIssues++
                } else if (unique && persistence(db, row) != null) validPersistence++ else invalidPersistence++
            }
        }
        field("count", count.toString().toByteArray())
        val complete = scanned && names.all { name -> layout.any { !it.hidden && it.name == name } }
        if (table == "slots") slotsComplete = complete else persistenceComplete = complete
    }
    if (!slotsComplete || damaged + payloadOnly + captureIssues > 0) issues.add("slots")
    if (!persistenceComplete || invalidPersistence > 0) issues.add("persistence")
    if ("structure" !in issues && !probe {
        db.prepare("PRAGMA integrity_check").use { if (!it.step() || it.getText(0) != "ok" || it.step()) issues.add("integrity") }
    }) issues.add("integrity")
    val evidence = buildJsonObject {
        put("owner", owner?.let(::JsonPrimitive) ?: JsonNull)
        put("issues", JsonArray(issues.map(::JsonPrimitive)))
        put("readable", headers.size)
        put("payloadOnly", payloadOnly)
        put("damaged", damaged)
        put("captureIssues", captureIssues)
        put("validPersistence", validPersistence)
        put("invalidPersistence", invalidPersistence)
        put("slotsComplete", slotsComplete)
        put("persistenceComplete", persistenceComplete)
    }
    headers.sortWith(compareByDescending<StoredSaveHeader> { IsoTime.parseMillis(it.updatedAt) }
        .thenComparator { a, b -> binaryOrder(a.id.toByteArray(), b.id.toByteArray()) })
    val trusted = issues.none { it in setOf("identity", "format", "version") }
    return SaveInspection(if (trusted) headers else emptyList(), issues, evidence, owner, version, hash?.digest())
}

internal fun saveManifest(database: SQLiteConnection, gameId: String): ByteArray {
    val result = inspectSave(database, gameId, manifest = true)
    check(result.issues.isEmpty())
    return checkNotNull(result.digest)
}

private fun binaryOrder(a: ByteArray, b: ByteArray): Int {
    for (i in 0 until minOf(a.size, b.size)) {
        val diff = (a[i].toInt() and 255) - (b[i].toInt() and 255)
        if (diff != 0) return diff
    }
    return a.size - b.size
}
