package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.execSQL
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal enum class WriteState { UNSEEN, PENDING, ENDED, CLOSED }

@Serializable
internal enum class WriteKind { SLOT, PERSISTENCE }

// ECMAScript trim includes BOM and excludes the JVM's information separators.
internal fun normalizedSlot(raw: String): String {
    val slot = raw.trim { it == '\ufeff' || (it.isWhitespace() && it !in '\u001c'..'\u001f') }
    if (SaveFormat.normalizeSaveId(slot) != slot) throw SaveInputException("Invalid save id")
    return slot
}

@Serializable
internal data class WriteTarget(val kind: WriteKind, val target: String) {
    init {
        when (kind) {
            WriteKind.SLOT -> require(normalizedSlot(target) == target)
            WriteKind.PERSISTENCE -> require(target.length in 1..512)
        }
    }
}

internal data class PendingWrite(val operationId: String, val destination: WriteTarget, val state: WriteState)

/** All accesses run under the publication owner lock, including installation changes. */
internal class WriteRequests(private val db: SQLiteConnection) {
    companion object {
        fun create(db: SQLiteConnection) {
            createRequests(db)
            db.execSQL("CREATE TABLE in_place(game TEXT PRIMARY KEY, id TEXT NOT NULL) WITHOUT ROWID")
            db.execSQL("PRAGMA user_version = 3")
        }

        fun migrate(db: SQLiteConnection, version: Long) {
            when (version) {
                1L -> create(db)
                2L -> migrateVersionTwo(db)
                else -> error("Unsupported write request schema version: $version")
            }
        }

        private fun createRequests(db: SQLiteConnection) {
            db.execSQL("""
                CREATE TABLE write_requests(
                    game TEXT NOT NULL, id TEXT NOT NULL, installation TEXT NOT NULL,
                    destination TEXT, acknowledged INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(game, installation, id)
                ) WITHOUT ROWID
            """.trimIndent())
        }

        private fun migrateVersionTwo(db: SQLiteConnection) {
            val installations = mutableMapOf<Pair<String, String>, String>()
            db.prepare("SELECT game, id, installation FROM write_requests").use { statement ->
                while (statement.step()) installations[statement.getText(0) to statement.getText(1)] = statement.getText(2)
            }
            db.execSQL("ALTER TABLE write_requests RENAME TO write_requests_v2")
            createRequests(db)
            db.execSQL("""
                INSERT INTO write_requests(game, id, installation, destination, acknowledged)
                SELECT game, id, installation, destination, acknowledged FROM write_requests_v2
            """.trimIndent())
            db.execSQL("DROP TABLE write_requests_v2")
            val updates = mutableListOf<Pair<String, String>>()
            db.prepare("SELECT id, game, data FROM operations").use { statement ->
                while (statement.step()) {
                    val id = statement.getText(0)
                    val game = statement.getText(1)
                    val data = statement.getText(2)
                    val operation = Json.parseToJsonElement(data) as? JsonObject ?: continue
                    if ((operation["purpose"] as? JsonPrimitive)?.content != "FIRST" || operation["installation"] != null) continue
                    val requestId = (operation["requestId"] as? JsonPrimitive)?.content ?: continue
                    val installation = installations[game to requestId] ?: continue
                    updates += id to JsonObject(operation + ("installation" to JsonPrimitive(installation))).toString()
                }
            }
            db.prepare("UPDATE operations SET data=? WHERE id=?").use { statement ->
                for ((id, data) in updates) {
                    statement.bindText(1, data)
                    statement.bindText(2, id)
                    statement.step()
                    statement.reset()
                }
            }
            db.execSQL("PRAGMA user_version = 3")
        }
    }

    // A null destination is a preemptive close. Keep the key across acknowledgements and reinstalls.
    data class Entry(val installation: String, val destination: WriteTarget?)

    fun find(game: String, installation: String, id: String): Entry? {
        if (pragmaLong(db, "user_version") == 1L) return null
        return db.prepare("SELECT installation, destination FROM write_requests WHERE game=? AND installation=? AND id=?").use {
            it.bindText(1, game)
            it.bindText(2, installation)
            it.bindText(3, id)
            if (it.step()) Entry(it.getText(0), if (it.isNull(1)) null else Json.decodeFromString(it.getText(1))) else null
        }
    }

    fun known(game: String, id: String): Boolean {
        if (pragmaLong(db, "user_version") == 1L) return false
        return db.prepare("SELECT 1 FROM write_requests WHERE game=? AND id=? LIMIT 1").use {
            it.bindText(1, game)
            it.bindText(2, id)
            it.step()
        }
    }

    fun register(game: String, id: String, installation: String, destination: WriteTarget?) {
        db.prepare("INSERT INTO write_requests(game, id, installation, destination) VALUES (?,?,?,?)").use {
            it.bindText(1, game)
            it.bindText(2, id)
            it.bindText(3, installation)
            if (destination == null) it.bindNull(4) else it.bindText(4, Json.encodeToString(destination))
            it.step()
        }
    }

    // A stopped writer can leave a rollback journal. Preserve its identity until a clean
    // exit or the next revision, which already requires a clean file group.
    fun setWriter(game: String, id: String?) {
        val sql = if (id == null) "DELETE FROM in_place WHERE game=?"
        else "INSERT OR REPLACE INTO in_place(game,id) VALUES (?,?)"
        db.prepare(sql).use {
            it.bindText(1, game)
            if (id != null) it.bindText(2, id)
            it.step()
        }
    }

    fun writer(game: String): String? {
        if (pragmaLong(db, "user_version") == 1L) return null
        return db.prepare("SELECT id FROM in_place WHERE game=?").use {
            it.bindText(1, game)
            if (it.step()) it.getText(0) else null
        }
    }

    fun acknowledge(game: String, id: String, installation: String) {
        db.prepare("UPDATE write_requests SET acknowledged=1 WHERE game=? AND id=? AND installation=?").use {
            it.bindText(1, game)
            it.bindText(2, id)
            it.bindText(3, installation)
            it.step()
        }
    }

    fun list(game: String, installation: String, pending: Set<String>): List<PendingWrite> = buildList {
        if (pragmaLong(db, "user_version") == 1L) return@buildList
        db.prepare("""
            SELECT id, destination FROM write_requests
            WHERE game=? AND installation=? AND acknowledged=0 AND destination IS NOT NULL ORDER BY id
        """.trimIndent()).use {
            it.bindText(1, game)
            it.bindText(2, installation)
            while (it.step()) {
                val id = it.getText(0)
                check(validOperationId(id))
                val state = if (id in pending) WriteState.PENDING else WriteState.ENDED
                add(PendingWrite(id, Json.decodeFromString(it.getText(1)), state))
            }
        }
    }
}
