package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.driver.bundled.SQLITE_OPEN_CREATE
import androidx.sqlite.driver.bundled.SQLITE_OPEN_NOFOLLOW
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READONLY
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READWRITE
import androidx.sqlite.SQLiteStatement
import androidx.sqlite.execSQL
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes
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
    private val driver: BundledSQLiteDriver,
    private val messages: Translator,
) {
    private var connection: SQLiteConnection? = null

    @Synchronized
    fun open(): SaveStore {
        if (connection == null) mutate { }
        return this
    }

    private fun <T> mutate(allowCreate: Boolean = true, write: (SQLiteConnection) -> T): T {
        val isNew = !hasSource()
        connection?.let { database -> return transaction(database) { write(database) } }
        if (isNew && !allowCreate) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
        }
        file.parentFile?.mkdirs()
        val opened = try {
            val flags = SQLITE_OPEN_READWRITE or SQLITE_OPEN_NOFOLLOW
            driver.open(sqlitePath(file), if (isNew) flags or SQLITE_OPEN_CREATE else flags)
        } catch (error: Exception) {
            throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveReadFailed"), error)
        }
        try {
            if (!isNew) verifyIdentity(opened)
            if (!isNew) opened.prepare("PRAGMA journal_mode").use {
                if (!it.step() || it.getText(0) != "delete") {
                    throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
                }
            }
            opened.execSQL("PRAGMA journal_mode = DELETE")
            opened.execSQL("PRAGMA synchronous = FULL")
            opened.execSQL("PRAGMA foreign_keys = ON")
            val result = transaction(opened) {
                if (isNew) {
                    opened.execSQL("PRAGMA application_id = ${SaveFormat.APPLICATION_ID}")
                    opened.execSQL("PRAGMA user_version = ${SaveFormat.SCHEMA_VERSION}")
                    initializeSchema(opened)
                    writeMeta(opened, "schemaVersion", SaveFormat.SCHEMA_VERSION.toString())
                    writeMeta(opened, "gameId", gameId)
                    writeMeta(opened, "createdAt", IsoTime.now())
                } else {
                    initializeSchema(opened)
                }
                val version = pragmaLong(opened, "user_version")
                if (version > SaveFormat.SCHEMA_VERSION) {
                    throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveNewer"))
                }
                if (version < SaveFormat.SCHEMA_VERSION) {
                    opened.execSQL("PRAGMA user_version = ${SaveFormat.SCHEMA_VERSION}")
                    writeMeta(opened, "schemaVersion", SaveFormat.SCHEMA_VERSION.toString())
                }
                writeMeta(opened, "lastPlayerVersion", playerVersion)
                write(opened)
            }
            connection = opened
            return result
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
    fun summary(): SaveSummary = readExisting(SaveSummary.EMPTY, ::summarize)

    /** Return headers for readable slots, newest first, without fetching captures. */
    @Synchronized
    fun listHeaders(): List<StoredSaveHeader> = listForLauncher().headers

    internal data class SaveListing(val headers: List<StoredSaveHeader>, val fileState: String)

    @Synchronized
    internal fun listForLauncher(): SaveListing {
        return readExisting(SaveListing(emptyList(), "absent")) { database ->
            val headers = ArrayList<StoredSaveHeader>()
            var incomplete = false
            database.prepare(
                """SELECT id, CAST(header_json AS BLOB), CAST(saved_game_json AS BLOB),
                          typeof(header_json) = 'text' AND typeof(saved_game_json) = 'text'
                   FROM slots NOT INDEXED ORDER BY updated_at DESC, id COLLATE BINARY""",
            ).use { statement ->
                while (statement.step()) {
                    val header = runCatching {
                        check(statement.getLong(3) == 1L)
                        val payload = statement.getBlob(2)
                        check(payload.size <= SaveFormat.MAX_SAVED_GAME_JSON_BYTES && JsonValues.parseUtf8(payload) != null)
                        SaveFormat.parseStoredHeader(checkNotNull(JsonValues.decodeUtf8(statement.getBlob(1))))
                    }.getOrNull()
                    if (header == null || header.id != statement.getText(0)) incomplete = true else headers += header
                }
            }
            var hasPersistence = false
            database.prepare(
                """SELECT CAST(key AS BLOB), CAST(value_json AS BLOB),
                          typeof(key) = 'text' AND typeof(value_json) = 'text'
                   FROM persistence NOT INDEXED""",
            ).use { statement ->
                while (statement.step()) {
                    if (statement.getLong(2) != 1L) {
                        incomplete = true
                        continue
                    }
                    val key = JsonValues.decodeUtf8(statement.getBlob(0))
                    val value = statement.getBlob(1)
                    if (key == null || key.length !in 1..512 || value.size > SaveFormat.MAX_PERSISTENCE_VALUE_BYTES ||
                        JsonValues.parseUtf8(value) == null
                    ) {
                        incomplete = true
                    } else {
                        hasPersistence = true
                    }
                }
            }
            val state = when {
                incomplete -> "incomplete"
                headers.isNotEmpty() -> "slots"
                hasPersistence -> "persistence"
                else -> "empty"
            }
            SaveListing(headers, state)
        }
    }

    /** `PlayerSaveRecord` JSON, or null when the slot does not exist. */
    @Synchronized
    fun read(id: String): JsonObject? {
        val safeKey = SaveFormat.normalizeSaveId(id)
        return readExisting(null) { database ->
            database.prepare(
                "SELECT header_json, saved_game_json, capture, capture_mime FROM slots WHERE id = ?",
            ).use { statement ->
                statement.bindText(1, safeKey)
                if (!statement.step()) {
                    return@readExisting null
                }
                val header = SaveFormat.parseStoredHeader(statement.getText(0))
                if (header.id != safeKey) {
                    throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
                }
                val savedGame = JsonValues.parseUtf8(statement.getText(1).toByteArray(Charsets.UTF_8))
                    ?: throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
                SaveFormat.headerToSaveRecord(header, savedGame, readCapture(statement, 2, 3))
            }
        }
    }

    @Synchronized
    fun readPreviewDataUrl(id: String): String? {
        val safeKey = SaveFormat.normalizeSaveId(id)
        return readExisting(null) { database ->
            database.prepare("SELECT capture, capture_mime FROM slots WHERE id = ?").use { statement ->
                statement.bindText(1, safeKey)
                if (!statement.step()) {
                    return@readExisting null
                }
                readCapture(statement, 0, 1)?.let(SaveFormat::captureToDataUrl)
            }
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
        val slotId = SaveFormat.normalizeSaveId(id)
        val parsedCapture = SaveFormat.parseCaptureDataUrl(capture)
        val user = SaveFormat.normalizeJsonValue(metadata, "metadata", SaveFormat.MAX_USER_METADATA_BYTES)
        val stamp = SaveFormat.readCompatibilityStamp(compatibility)
        val playtime = SaveFormat.normalizePlaytimeSeconds(playtimeSeconds)
        val record = SaveFormat.buildStoredRecord(
            id = slotId,
            savedGame = savedGame,
            capture = parsedCapture,
            user = user,
            compatibility = stamp,
            playtimeSeconds = playtime,
            nowMillis = nowMillis,
            previousCreatedAt = null,
        )
        mutate { database ->
            val previousCreatedAt = database.prepare("SELECT header_json FROM slots WHERE id = ?").use { statement ->
                statement.bindText(1, slotId)
                if (statement.step()) runCatching { SaveFormat.parseStoredHeader(statement.getText(0)).createdAt }.getOrNull() else null
            }
            val header = previousCreatedAt?.let { record.header.copy(createdAt = it) } ?: record.header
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
                statement.bindText(2, SaveFormat.encodeHeader(header))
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
        val safeId = SaveFormat.normalizeSaveId(id)
        if (!hasSource()) return false
        return mutate(allowCreate = false) { database ->
            database.prepare("DELETE FROM slots WHERE id = ?").use { statement ->
                statement.bindText(1, safeId)
                statement.step()
            }
            changes(database) > 0
        }
    }

    @Synchronized
    fun getAllPersistence(): JsonObject {
        return readExisting(JsonObject(emptyMap())) { database ->
            val values = LinkedHashMap<String, JsonElement>()
            database.prepare("SELECT key, value_json FROM persistence").use { statement ->
                while (statement.step()) {
                    // Same rule as headers: a damaged entry does not take its neighbours down.
                    JsonValues.parseUtf8(statement.getText(1).toByteArray(Charsets.UTF_8))?.let {
                        values[statement.getText(0)] = it
                    }
                }
            }
            JsonObject(values)
        }
    }

    @Synchronized
    fun getPersistence(key: String): JsonElement {
        val safeKey = requirePersistenceKey(key)
        return readExisting(JsonNull) { database ->
            database.prepare("SELECT value_json FROM persistence WHERE key = ?").use { statement ->
                statement.bindText(1, safeKey)
                if (!statement.step()) {
                    return@readExisting JsonNull
                }
                JsonValues.parseUtf8(statement.getText(0).toByteArray(Charsets.UTF_8)) ?: JsonNull
            }
        }
    }

    @Synchronized
    fun setPersistence(key: String, value: JsonElement?) {
        val safeKey = requirePersistenceKey(key)
        val normalized = SaveFormat.normalizeJsonValue(value, "persistence value", SaveFormat.MAX_PERSISTENCE_VALUE_BYTES)
        mutate { database ->
            database.prepare(
                "INSERT INTO persistence (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            ).use { statement ->
                statement.bindText(1, safeKey)
                statement.bindText(2, SaveFormat.encode(normalized))
                statement.step()
            }
        }
    }

    @Synchronized
    fun removePersistence(key: String) {
        val safeKey = requirePersistenceKey(key)
        if (!hasSource()) return
        mutate(allowCreate = false) { database ->
            database.prepare("DELETE FROM persistence WHERE key = ?").use { statement ->
                statement.bindText(1, safeKey)
                statement.step()
            }
        }
    }

    /** A consistent copy of the whole file via `VACUUM INTO`, usable while the game is running. */
    @Synchronized
    fun exportTo(destination: File) {
        val parent = destination.absoluteFile.parentFile?.canonicalFile ?: throw SaveStoreException(
            SaveStoreErrorCode.CONFLICT, messages.t("errors.saveChooseNew"),
        )
        if (parent == file.absoluteFile.parentFile!!.canonicalFile ||
            parent.startsWith(backupsDir.canonicalFile)
        ) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveChooseNew"))
        }
        copySnapshot(destination)
    }

    private fun copySnapshot(destination: File, pending: File? = null): ByteArray {
        if (!hasSource(pending)) {
            throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveMissing"))
        }
        destination.parentFile?.mkdirs()
        if (entry(destination) != null || hasCompanions(destination)) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveChooseNew"))
        }
        val expected = driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use { reader ->
            reader.execSQL("BEGIN")
            try {
                val manifest = checkedManifest(reader)
                reader.prepare("PRAGMA journal_mode").use {
                    if (!it.step() || it.getText(0) != "delete") {
                        throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
                    }
                }
                val database = driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW)
                try {
                    verifyIdentity(database)
                    database.execSQL("VACUUM INTO '${sqlitePath(destination).replace("'", "''")}'")
                } finally {
                    database.close()
                }
                manifest
            } finally {
                reader.execSQL("ROLLBACK")
            }
        }
        SaveFiles.validate(destination, gameId, driver, messages)
        compareSnapshot(destination, expected)
        return expected
    }

    private fun checkedManifest(database: SQLiteConnection): ByteArray {
        verifyIdentity(database)
        return try {
            saveManifest(database, gameId)
        } catch (error: Exception) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"), error)
        }
    }

    private fun compareSnapshot(candidate: File, expected: ByteArray) {
        if (!fileManifest(candidate).contentEquals(expected)) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
        }
    }

    private fun fileManifest(candidate: File): ByteArray {
        if (entry(candidate)?.isRegularFile != true || hasCompanions(candidate)) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
        }
        return driver.open(sqlitePath(candidate), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use {
            it.execSQL("BEGIN")
            try {
                checkedManifest(it)
            } finally {
                it.execSQL("ROLLBACK")
            }
        }
    }

    /**
     * Replace this game's save file with [source]. Validation happens on a private copy, never on the
     * file the user picked; the live file is backed up with `VACUUM INTO` before it is replaced.
     */
    @Synchronized
    fun importFrom(source: File): SaveSummary {
        val temporary = File(file.parentFile, ".import-${UUID.randomUUID()}.tmp")
        file.parentFile?.mkdirs()
        val hadOld = hasSource()
        Files.copy(source.toPath(), temporary.toPath())
        try {
            SaveFiles.validate(temporary, gameId, driver, messages)
            val candidate = fileManifest(temporary)
            val backedUp = if (hadOld) {
                val backup = File(backupsDir, "${file.nameWithoutExtension}-${IsoTime.forFileName()}-${UUID.randomUUID().toString().take(6)}${SaveFormat.FILE_EXTENSION}")
                try {
                    if (entry(backupsDir)?.isDirectory == false) {
                        throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
                    }
                    backup to copySnapshot(backup, temporary)
                } catch (error: Exception) {
                    throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveBackupFailed"), error)
                }
            } else null
            close()
            val old = File(file.parentFile, "${file.name}.old-${UUID.randomUUID()}")
            if (hasSource(temporary) != hadOld) {
                throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
            }
            compareSnapshot(temporary, candidate)
            if (backedUp != null) {
                compareSnapshot(backedUp.first, backedUp.second)
                compareSnapshot(file, backedUp.second)
            }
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

    private fun hasSource(pending: File? = null): Boolean {
        val stat = entry(file)
        val directory = file.parentFile!!
        if (entry(directory) == null && connection == null) return false
        val unresolved = directory.listFiles()?.any {
            it.name.startsWith("${file.name}.old-") ||
                (it.name.startsWith(".import-") && it.name.endsWith(".tmp") && it != pending)
        }
        if (unresolved != false || hasCompanions(file) || (stat == null && connection != null) ||
            (stat != null && (!stat.isRegularFile || stat.size() == 0L))
        ) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
        }
        return stat != null
    }

    private fun <T> readExisting(empty: T, read: (SQLiteConnection) -> T): T {
        if (!hasSource()) return empty
        val database = connection ?: driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW)
        try {
            database.execSQL("BEGIN")
            try {
                verifyIdentity(database)
                return read(database)
            } finally {
                database.execSQL("ROLLBACK")
            }
        } finally {
            if (database !== connection) database.close()
        }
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
        verifyTables(database, messages)
        if (readMeta(database, "gameId") != gameId) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveWrongGame"))
        }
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
    private val driver: BundledSQLiteDriver,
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
        stores[gameId]?.let { return it }
        val store = SaveStore(gameId, fileFor(gameId), backupsDirectory, playerVersion, driver, messages)
        stores[gameId] = store
        return store
    }

    /** A summary without creating a file for a game that has never saved. */
    @Synchronized
    fun peek(gameId: String): SaveSummary {
        return get(gameId).summary()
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
    fun isBackupOf(candidate: File, gameId: String, driver: BundledSQLiteDriver): Boolean {
        if (!candidate.isFile) {
            return false
        }
        return runCatching {
            driver.open(sqlitePath(candidate), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use { database -> readMeta(database, "gameId") == gameId }
        }.getOrDefault(false)
    }

    fun validate(candidate: File, expectedGameId: String, driver: BundledSQLiteDriver, messages: Translator): SaveSummary {
        if (!candidate.isFile) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"))
        }
        val database = try {
            driver.open(sqlitePath(candidate), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW)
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
            verifyTables(database, messages)
            val integrity = database.prepare("PRAGMA integrity_check").use { it.step() && it.getText(0) == "ok" && !it.step() }
            if (!integrity) {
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
    val (count, latest) = database.prepare("SELECT COUNT(*), MAX(updated_at) FROM slots NOT INDEXED").use { statement ->
        statement.step()
        statement.getLong(0).toInt() to (if (statement.isNull(1)) null else statement.getLong(1))
    }
    if (latest == null) {
        return SaveSummary(count, null, null, null, null)
    }
    return database.prepare("SELECT id, header_json FROM slots NOT INDEXED ORDER BY updated_at DESC, id COLLATE BINARY LIMIT 1").use { statement ->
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

// Resolve system aliases such as /tmp while leaving the final component to SQLite's NOFOLLOW.
private fun sqlitePath(file: File): String = File(file.absoluteFile.parentFile!!.canonicalFile, file.name).path

private fun entry(file: File): BasicFileAttributes? = try {
    Files.readAttributes(file.toPath(), BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
} catch (_: NoSuchFileException) {
    null
}

private fun hasCompanions(file: File): Boolean =
    listOf("-wal", "-journal", "-shm").any { entry(File(file.path + it)) != null }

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

private fun verifyTables(database: SQLiteConnection, messages: Translator) {
    val tables = mutableSetOf<String>()
    database.prepare("PRAGMA main.table_list").use {
        while (it.step()) {
            if (it.getText(2) == "table") tables.add(it.getText(1))
        }
    }
    if ("slots" !in tables || "meta" !in tables ||
        ("persistence" !in tables && pragmaLong(database, "user_version") >= SaveFormat.SCHEMA_VERSION)
    ) {
        throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
    }
}

private fun readMeta(database: SQLiteConnection, key: String): String? {
    val value = database.prepare(
        "SELECT CAST(key AS BLOB), CAST(value AS BLOB), typeof(key), typeof(value) " +
            "FROM meta NOT INDEXED WHERE rtrim(key) = ? COLLATE NOCASE LIMIT 2",
    ).use {
        it.bindText(1, key)
        if (!it.step() || it.getText(2) != "text" || it.getText(3) != "text" ||
            !it.getBlob(0).contentEquals(key.toByteArray())
        ) return null
        val text = JsonValues.decodeUtf8(it.getBlob(1)) ?: return null
        if (it.step()) return null
        text
    }
    return database.prepare("SELECT value FROM meta WHERE key = ?").use {
        it.bindText(1, key)
        value.takeIf { _ -> it.step() && it.getText(0) == value }
    }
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
