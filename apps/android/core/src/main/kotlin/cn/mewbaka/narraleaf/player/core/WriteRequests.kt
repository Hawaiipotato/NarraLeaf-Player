package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.execSQL
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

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
            db.execSQL("""
                CREATE TABLE write_requests(
                    game TEXT NOT NULL, id TEXT NOT NULL, installation TEXT NOT NULL,
                    destination TEXT, acknowledged INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(game, id)
                ) WITHOUT ROWID
            """.trimIndent())
            db.execSQL("CREATE TABLE in_place(game TEXT PRIMARY KEY, id TEXT NOT NULL) WITHOUT ROWID")
            db.execSQL("PRAGMA user_version = 2")
        }
    }

    // A null destination is a preemptive close. Keep the key across acknowledgements and reinstalls.
    data class Entry(val installation: String, val destination: WriteTarget?)

    fun find(game: String, id: String): Entry? {
        if (pragmaLong(db, "user_version") == 1L) return null
        return db.prepare("SELECT installation, destination FROM write_requests WHERE game=? AND id=?").use {
            it.bindText(1, game)
            it.bindText(2, id)
            if (it.step()) Entry(it.getText(0), if (it.isNull(1)) null else Json.decodeFromString(it.getText(1))) else null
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
