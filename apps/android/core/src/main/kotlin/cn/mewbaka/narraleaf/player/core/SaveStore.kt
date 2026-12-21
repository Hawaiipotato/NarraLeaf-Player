package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.SQLiteDriver
import androidx.sqlite.SQLiteStatement
import androidx.sqlite.execSQL
import java.io.File
import java.util.UUID
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

enum class SaveStoreErrorCode { CORRUPT, UNSUPPORTED, IO, CONFLICT }

class SaveStoreException(val code: SaveStoreErrorCode, message: String, cause: Throwable? = null) :
    Exception(message, cause)

data class SaveSummary(
    val count: Int,
    val latestUpdatedAt: String?,
    val latestSaveId: String?,
    /** From the newest slot's header, for the live tile. */
    val latestLine: String?,
    val latestSpeaker: String?,
) {
    companion object {
        val EMPTY = SaveSummary(0, null, null, null, null)
    }
}

/**
 * One `.nlsave` file: saves, screenshots and persistence for one gameId. A port of the desktop's
 * `save-store.ts`; see `docs/spec/game-id-and-save.md`.
 *
 * Ordinary SQLite with a known `application_id`, so a wrong file is told apart from a damaged one.
 * Journal mode is DELETE, not WAL: a player who copies the `.nlsave` away must not leave the last few
 * autosaves behind in `-wal` sidecars. A connection is not thread-safe, so every method holds this
 * store's lock; the Host API already serializes one game's calls.
 */
class SaveStore(
    val gameId: String,
    val file: File,
    private val backupsDir: File,
    private val playerVersion: String,
    private val driver: SQLiteDriver,
    private val messages: Translator,
) {
    private var connection: SQLiteConnection? = null

    @Synchronized
    fun open(): SaveStore {
        if (connection != null) {
            return this
        }
        file.parentFile?.mkdirs()
        backupsDir.mkdirs()
        val isNew = !file.exists()
        if (!isNew && file.length() == 0L) {
            // An existing empty file is a damaged save, not a first run. Never let SQLite turn it
            // into a fresh database: keep the evidence so the player can recover or report it.
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
        }
        val opened = try {
            driver.open(file.path)
        } catch (error: Exception) {
            throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveReadFailed"), error)
        }
        try {
            // Only a file that did not exist before this call may be initialized. An existing
            // SQLite database with no schema is just as damaged as a zero-byte file and must not
            // be silently replaced with an empty save.
            if (!isNew && isEmptyDatabase(opened)) {
                throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
            }
            opened.execSQL("PRAGMA journal_mode = DELETE")
            opened.execSQL("PRAGMA synchronous = NORMAL")
            opened.execSQL("PRAGMA foreign_keys = ON")
            if (isNew) {
                opened.execSQL("PRAGMA application_id = ${SaveFormat.APPLICATION_ID}")
                opened.execSQL("PRAGMA user_version = ${SaveFormat.SCHEMA_VERSION}")
                initializeSchema(opened)
                writeMeta(opened, "schemaVersion", SaveFormat.SCHEMA_VERSION.toString())
                writeMeta(opened, "gameId", gameId)
                writeMeta(opened, "createdAt", IsoTime.now())
            } else {
                verifyIdentity(opened)
                initializeSchema(opened)
            }
            val version = pragmaLong(opened, "user_version")
            if (version > SaveFormat.SCHEMA_VERSION) {
                throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveNewer"))
            }
            if (version < SaveFormat.SCHEMA_VERSION) {
                opened.execSQL("PRAGMA user_version = ${SaveFormat.SCHEMA_VERSION}")
            }
            writeMeta(opened, "lastPlayerVersion", playerVersion)
            connection = opened
            return this
        } catch (error: Exception) {
            opened.close()
            if (error is SaveStoreException) {
                throw error
            }
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"), error)
        }
    }

    @Synchronized
    fun close() {
        connection?.close()
        connection = null
    }

    @Synchronized
    fun isOpen(): Boolean = connection != null

    @Synchronized
    fun summary(): SaveSummary = summarize(requireConnection())

    /** Newest first, without bodies or captures. One damaged row does not hide the rest. */
    @Synchronized
    fun listHeaders(): List<StoredSaveHeader> {
        val headers = ArrayList<StoredSaveHeader>()
        requireConnection().prepare("SELECT header_json FROM slots ORDER BY updated_at DESC").use { statement ->
            while (statement.step()) {
                runCatching { SaveFormat.parseStoredHeader(statement.getText(0)) }.onSuccess { headers += it }
            }
        }
        return headers
    }

    /** `PlayerSaveRecord` JSON, or null when the slot does not exist. */
    @Synchronized
    fun read(id: String): JsonObject? {
        requireConnection().prepare(
            "SELECT header_json, saved_game_json, capture, capture_mime FROM slots WHERE id = ?",
        ).use { statement ->
            statement.bindText(1, SaveFormat.normalizeSaveId(id))
            if (!statement.step()) {
                return null
            }
            val header = SaveFormat.parseStoredHeader(statement.getText(0))
            val savedGame = JsonValues.parseUtf8(statement.getText(1).toByteArray(Charsets.UTF_8))
                ?: throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
            return SaveFormat.headerToSaveRecord(header, savedGame, readCapture(statement, 2, 3))
        }
    }

    @Synchronized
    fun readPreviewDataUrl(id: String): String? {
        requireConnection().prepare("SELECT capture, capture_mime FROM slots WHERE id = ?").use { statement ->
            statement.bindText(1, SaveFormat.normalizeSaveId(id))
            if (!statement.step()) {
                return null
            }
            return readCapture(statement, 0, 1)?.let(SaveFormat::captureToDataUrl)
        }
    }

    /** Overwrite one slot, keeping its original `createdAt`. */
    @Synchronized
    fun write(
        id: JsonElement?,
        savedGame: JsonElement?,
        capture: JsonElement?,
        metadata: JsonElement?,
        compatibility: JsonElement?,
        playtimeSeconds: JsonElement?,
        nowMillis: Long = System.currentTimeMillis(),
    ) {
        val database = requireConnection()
        val slotId = SaveFormat.normalizeSaveId(id)
        val parsedCapture = SaveFormat.parseCaptureDataUrl(capture)
        val user = SaveFormat.normalizeJsonValue(metadata, "metadata", SaveFormat.MAX_USER_METADATA_BYTES)
        val stamp = SaveFormat.readCompatibilityStamp(compatibility)
        val playtime = SaveFormat.normalizePlaytimeSeconds(playtimeSeconds)
        val previousCreatedAt = database.prepare("SELECT header_json FROM slots WHERE id = ?").use { statement ->
            statement.bindText(1, slotId)
            if (statement.step()) runCatching { SaveFormat.parseStoredHeader(statement.getText(0)).createdAt }.getOrNull() else null
        }
        val record = SaveFormat.buildStoredRecord(
            id = slotId,
            savedGame = savedGame,
            capture = parsedCapture,
            user = user,
            compatibility = stamp,
            playtimeSeconds = playtime,
            nowMillis = nowMillis,
            previousCreatedAt = previousCreatedAt,
        )
        transaction(database) {
            database.prepare(
                """
                INSERT INTO slots (id, header_json, saved_game_json, capture, capture_mime, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    header_json = excluded.header_json,
                    saved_game_json = excluded.saved_game_json,
                    capture = excluded.capture,
                    capture_mime = excluded.capture_mime,
                    updated_at = excluded.updated_at
                """.trimIndent(),
            ).use { statement ->
                statement.bindText(1, slotId)
                statement.bindText(2, SaveFormat.encodeHeader(record.header))
                statement.bindText(3, record.savedGameJson)
                val stored = record.capture
                if (stored != null) {
                    statement.bindBlob(4, stored.bytes)
                    statement.bindText(5, stored.mime)
                } else {
                    statement.bindNull(4)
                    statement.bindNull(5)
                }
                statement.bindLong(6, record.updatedAtMillis)
                statement.step()
            }
        }
    }

    @Synchronized
    fun delete(id: String): Boolean {
        val database = requireConnection()
        database.prepare("DELETE FROM slots WHERE id = ?").use { statement ->
            statement.bindText(1, SaveFormat.normalizeSaveId(id))
            statement.step()
        }
        return changes(database) > 0
    }

    @Synchronized
    fun getAllPersistence(): JsonObject {
        val values = LinkedHashMap<String, JsonElement>()
        requireConnection().prepare("SELECT key, value_json FROM persistence").use { statement ->
            while (statement.step()) {
                // Same rule as headers: a damaged entry does not take its neighbours down.
                JsonValues.parseUtf8(statement.getText(1).toByteArray(Charsets.UTF_8))?.let {
                    values[statement.getText(0)] = it
                }
            }
        }
        return JsonObject(values)
    }

    @Synchronized
    fun getPersistence(key: String): JsonElement {
        requireConnection().prepare("SELECT value_json FROM persistence WHERE key = ?").use { statement ->
            statement.bindText(1, requirePersistenceKey(key))
            if (!statement.step()) {
                return JsonNull
            }
            return JsonValues.parseUtf8(statement.getText(0).toByteArray(Charsets.UTF_8)) ?: JsonNull
        }
    }

    @Synchronized
    fun setPersistence(key: String, value: JsonElement?) {
        val safeKey = requirePersistenceKey(key)
        val normalized = SaveFormat.normalizeJsonValue(value, "persistence value", SaveFormat.MAX_PERSISTENCE_VALUE_BYTES)
        requireConnection().prepare(
            "INSERT INTO persistence (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        ).use { statement ->
            statement.bindText(1, safeKey)
            statement.bindText(2, SaveFormat.encode(normalized))
            statement.step()
        }
    }

    @Synchronized
    fun removePersistence(key: String) {
        requireConnection().prepare("DELETE FROM persistence WHERE key = ?").use { statement ->
            statement.bindText(1, requirePersistenceKey(key))
            statement.step()
        }
    }

    /** A consistent copy of the whole file via `VACUUM INTO`, usable while the game is running. */
    @Synchronized
    fun exportTo(destination: File) {
        val database = requireConnection()
        if (destination.canonicalPath == file.canonicalPath) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.savePathSelf"))
        }
        destination.parentFile?.mkdirs()
        destination.delete()
        try {
            database.execSQL("VACUUM INTO '${destination.path.replace("'", "''")}'")
        } catch (error: Exception) {
            destination.delete()
            throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.exportFailed"), error)
        }
        SaveFiles.validate(destination, gameId, driver, messages)
    }

    /**
     * Replace this game's save file with [source]. Validation happens on a private copy, never on the
     * file the user picked. A healthy live file is backed up with `VACUUM INTO`; a damaged live file
     * cannot be backed up that way, so it is quarantined instead of blocking the recovery import.
     */
    @Synchronized
    fun importFrom(source: File): SaveSummary {
        val temporary = File(file.parentFile, ".import-${UUID.randomUUID()}.tmp")
        try {
            source.inputStream().use { input ->
                BoundedCopy.copyToFile(input, temporary, BoundedCopy.MAX_SAVE_FILE_BYTES)
            }
            SaveFiles.validate(temporary, gameId, driver, messages)
            val hadOld = file.exists()
            val liveIsHealthy = hadOld && runCatching {
                SaveFiles.validate(file, gameId, driver, messages)
            }.isSuccess
            if (liveIsHealthy) {
                val backup = File(backupsDir, "${file.nameWithoutExtension}-${IsoTime.forFileName()}-${UUID.randomUUID().toString().take(6)}${SaveFormat.FILE_EXTENSION}")
                try {
                    exportTo(backup)
                } catch (error: Exception) {
                    throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveBackupFailed"), error)
                }
            }
            close()
            if (hadOld && !liveIsHealthy) {
                backupsDir.mkdirs()
                val quarantine = File(
                    backupsDir,
                    "${file.name}.${IsoTime.forFileName()}-${UUID.randomUUID().toString().take(6)}.corrupt",
                )
                if (!file.renameTo(quarantine)) {
                    throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.importFailed"))
                }
                if (!temporary.renameTo(file)) {
                    quarantine.renameTo(file)
                    throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.importFailed"))
                }
                open()
                return summary()
            }
            val old = File(file.parentFile, "${file.name}.old-${UUID.randomUUID()}")
            if (hadOld && !file.renameTo(old)) {
                throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.importFailed"))
            }
            if (!temporary.renameTo(file)) {
                if (hadOld) {
                    old.renameTo(file)
                }
                throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.importFailed"))
            }
            if (hadOld) {
                old.delete()
            }
            open()
            return summary()
        } finally {
            temporary.delete()
        }
    }

    private fun requireConnection(): SQLiteConnection {
        if (connection == null) {
            open()
        }
        return connection!!
    }

    private fun readCapture(statement: SQLiteStatement, bytesColumn: Int, mimeColumn: Int): StoredCapture? {
        if (statement.isNull(bytesColumn) || statement.isNull(mimeColumn)) {
            return null
        }
        return StoredCapture(statement.getBlob(bytesColumn), statement.getText(mimeColumn))
    }

    private fun verifyIdentity(database: SQLiteConnection) {
        if (pragmaLong(database, "application_id") != SaveFormat.APPLICATION_ID.toLong()) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"))
        }
        if (pragmaLong(database, "user_version") > SaveFormat.SCHEMA_VERSION) {
            throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveNewer"))
        }
        val stored = readMeta(database, "gameId")
        if (stored != null && stored != gameId) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveWrongGame"))
        }
        if (stored.isNullOrEmpty()) {
            writeMeta(database, "gameId", gameId)
        }
        writeMeta(database, "schemaVersion", SaveFormat.SCHEMA_VERSION.toString())
    }

    private fun requirePersistenceKey(key: String): String {
        if (key.isEmpty() || key.length > 512) {
            throw SaveInputException("Invalid persistence key")
        }
        return key
    }

    companion object {
        fun fileNameFor(gameId: String): String = "${GameId.storageKey(gameId)}${SaveFormat.FILE_EXTENSION}"
    }
}

/** Every game's store under one directory; Android keeps it in app-private storage. */
class SaveStoreRegistry(
    val directory: File,
    private val playerVersion: String,
    private val driver: SQLiteDriver,
    private val messages: Translator,
) {
    private val stores = HashMap<String, SaveStore>()

    val backupsDirectory: File get() = File(directory, "backups")

    /** The backups that belong to [gameId], by the gameId each file records rather than by its name. */
    fun backupsFor(gameId: String): List<File> =
        backupsDirectory.listFiles()?.filter { SaveFiles.isBackupOf(it, gameId, driver) } ?: emptyList()

    fun fileFor(gameId: String): File = File(directory, SaveStore.fileNameFor(gameId))

    fun hasFile(gameId: String): Boolean = fileFor(gameId).exists()

    @Synchronized
    fun get(gameId: String): SaveStore {
        stores[gameId]?.let { return it.open() }
        val store = SaveStore(gameId, fileFor(gameId), backupsDirectory, playerVersion, driver, messages).open()
        stores[gameId] = store
        return store
    }

    /** A summary without creating a file for a game that has never saved. */
    @Synchronized
    fun peek(gameId: String): SaveSummary {
        if (!hasFile(gameId) && gameId !in stores) {
            return SaveSummary.EMPTY
        }
        return get(gameId).summary()
    }

    /**
     * Import through the registry so a damaged live file can be recovered even though `get()` would
     * refuse to open it. The store is cached only after the import has produced a valid open save.
     */
    @Synchronized
    fun importFrom(gameId: String, source: File): SaveSummary {
        val existing = stores[gameId]
        val store = existing ?: SaveStore(
            gameId,
            fileFor(gameId),
            backupsDirectory,
            playerVersion,
            driver,
            messages,
        )
        return try {
            store.importFrom(source).also { stores[gameId] = store }
        } catch (error: Exception) {
            if (existing == null && !store.isOpen()) {
                stores.remove(gameId)
            }
            throw error
        }
    }

    @Synchronized
    fun close(gameId: String) {
        stores.remove(gameId)?.close()
    }

    @Synchronized
    fun closeAll() {
        stores.values.forEach { it.close() }
        stores.clear()
    }
}

/** Checks on a candidate `.nlsave` that do not change it. */
object SaveFiles {
    /**
     * Whether a file in the backups directory is a backup of [gameId]'s saves.
     *
     * Backup names start with the save file's stem, and game ids are not delimited inside that stem,
     * so `@a/b` and `@a/b-extra` share the prefix `a__b-`. Reading the `gameId` the backup itself
     * records keeps a game from deleting another game's backups along with its own.
     */
    fun isBackupOf(candidate: File, gameId: String, driver: SQLiteDriver): Boolean {
        if (!candidate.isFile) {
            return false
        }
        return runCatching {
            driver.open(candidate.path).use { database -> readMeta(database, "gameId") == gameId }
        }.getOrDefault(false)
    }

    fun validate(candidate: File, expectedGameId: String, driver: SQLiteDriver, messages: Translator): SaveSummary {
        if (!candidate.isFile) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"))
        }
        val database = try {
            driver.open(candidate.path)
        } catch (error: Exception) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"), error)
        }
        try {
            val applicationId = runCatching { pragmaLong(database, "application_id") }.getOrElse { error ->
                // "file is not a database" surfaces here, not at open.
                throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"), error)
            }
            if (applicationId != SaveFormat.APPLICATION_ID.toLong()) {
                throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"))
            }
            if (pragmaLong(database, "user_version") > SaveFormat.SCHEMA_VERSION) {
                throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveNewer"))
            }
            val integrity = database.prepare("PRAGMA integrity_check").use { if (it.step()) it.getText(0) else "" }
            if (integrity != "ok") {
                throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
            }
            if (readMeta(database, "gameId") != expectedGameId) {
                throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveWrongGame"))
            }
            return summarize(database)
        } catch (error: SaveStoreException) {
            throw error
        } catch (error: Exception) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"), error)
        } finally {
            database.close()
        }
    }
}

private fun summarize(database: SQLiteConnection): SaveSummary {
    val (count, latest) = database.prepare("SELECT COUNT(*), MAX(updated_at) FROM slots").use { statement ->
        statement.step()
        statement.getLong(0).toInt() to (if (statement.isNull(1)) null else statement.getLong(1))
    }
    if (latest == null) {
        return SaveSummary(count, null, null, null, null)
    }
    return database.prepare("SELECT id, header_json FROM slots ORDER BY updated_at DESC LIMIT 1").use { statement ->
        if (!statement.step()) {
            return SaveSummary(count, IsoTime.fromMillis(latest), null, null, null)
        }
        // A damaged header still leaves the slot loadable by id; the tile just shows less.
        val header = runCatching { SaveFormat.parseStoredHeader(statement.getText(1)) }.getOrNull()
        SaveSummary(count, IsoTime.fromMillis(latest), statement.getText(0), header?.line, header?.speaker)
    }
}

private fun initializeSchema(database: SQLiteConnection) {
    database.execSQL("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    database.execSQL(
        """
        CREATE TABLE IF NOT EXISTS slots (
            id              TEXT PRIMARY KEY,
            header_json     TEXT NOT NULL,
            saved_game_json TEXT NOT NULL,
            capture         BLOB,
            capture_mime    TEXT,
            updated_at      INTEGER NOT NULL
        )
        """.trimIndent(),
    )
    database.execSQL("CREATE INDEX IF NOT EXISTS slots_updated_at ON slots(updated_at DESC)")
    database.execSQL("CREATE TABLE IF NOT EXISTS persistence (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)")
}

private fun isEmptyDatabase(database: SQLiteConnection): Boolean =
    database.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").use {
        it.step()
        it.getLong(0) == 0L
    }

private fun pragmaLong(database: SQLiteConnection, name: String): Long =
    database.prepare("PRAGMA $name").use { if (it.step()) it.getLong(0) else 0L }

private fun changes(database: SQLiteConnection): Long =
    database.prepare("SELECT changes()").use { if (it.step()) it.getLong(0) else 0L }

private fun writeMeta(database: SQLiteConnection, key: String, value: String) {
    database.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").use {
        it.bindText(1, key)
        it.bindText(2, value)
        it.step()
    }
}

private fun readMeta(database: SQLiteConnection, key: String): String? =
    database.prepare("SELECT value FROM meta WHERE key = ?").use {
        it.bindText(1, key)
        if (it.step()) it.getText(0) else null
    }

private inline fun <T> transaction(database: SQLiteConnection, block: () -> T): T {
    database.execSQL("BEGIN IMMEDIATE")
    try {
        val result = block()
        database.execSQL("COMMIT")
        return result
    } catch (error: Throwable) {
        runCatching { database.execSQL("ROLLBACK") }
        throw error
    }
}
