package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.driver.bundled.SQLITE_OPEN_CREATE
import androidx.sqlite.driver.bundled.SQLITE_OPEN_NOFOLLOW
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READONLY
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READWRITE
import androidx.sqlite.SQLiteException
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

enum class SaveStoreErrorCode { CORRUPT, UNSUPPORTED, IO, CONFLICT, BUSY }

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
        mutate { }
        return this
    }

    private fun <T> mutate(allowCreate: Boolean = true, write: (SQLiteConnection) -> T): T {
        val isNew = !hasSource()
        if (isNew && !allowCreate) throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
        var opened = connection
        try {
            if (opened == null) {
                if (isNew) file.parentFile?.mkdirs() else SaveFiles.validate(file, gameId, driver, messages)
                val flags = SQLITE_OPEN_READWRITE or SQLITE_OPEN_NOFOLLOW
                opened = driver.open(sqlitePath(file), if (isNew) flags or SQLITE_OPEN_CREATE else flags)
                if (isNew) opened.execSQL("PRAGMA journal_mode = DELETE")
                opened.execSQL("PRAGMA synchronous = FULL")
                opened.execSQL("PRAGMA foreign_keys = ON")
            }
            val db = opened
            val result = transaction(db) {
                if (pragmaLong(db, "synchronous") != 2L || pragmaLong(db, "foreign_keys") != 1L) {
                    throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveReadFailed"))
                }
                if (isNew) {
                    db.execSQL("PRAGMA application_id = ${SaveFormat.APPLICATION_ID}")
                    db.execSQL("PRAGMA user_version = ${SaveFormat.SCHEMA_VERSION}")
                    initializeSchema(db)
                    writeMeta(db, "schemaVersion", SaveFormat.SCHEMA_VERSION.toString())
                    writeMeta(db, "gameId", gameId)
                    writeMeta(db, "createdAt", IsoTime.now())
                } else {
                    requireComplete(inspectSave(db, gameId), messages)
                }
                if (connection == null) writeMeta(db, "lastPlayerVersion", playerVersion)
                write(db).also { requireComplete(inspectSave(db, gameId), messages) }
            }
            connection = db
            return result
        } catch (error: Exception) {
            if (opened !== connection) opened?.close()
            throw storeError(error, messages)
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
    fun summary(): SaveSummary = readExisting(SaveSummary.EMPTY) { db -> summarize(inspectSave(db, gameId)) }

    @Synchronized
    fun listHeaders(): List<StoredSaveHeader> = readExisting(emptyList()) { db -> inspectSave(db, gameId).headers }

    internal data class SaveListing(val headers: List<StoredSaveHeader>, val fileState: String, val evidence: JsonObject? = null)

    @Synchronized
    internal fun listForLauncher(): SaveListing = readExisting(SaveListing(emptyList(), "absent"), diagnostics = true) { db ->
        val result = inspectSave(db, gameId)
        val state = when {
            result.issues.isNotEmpty() -> "incomplete"
            result.headers.isNotEmpty() -> "slots"
            result.evidence["validPersistence"] != kotlinx.serialization.json.JsonPrimitive(0) -> "persistence"
            else -> "empty"
        }
        SaveListing(result.headers, state, result.evidence.takeIf { result.issues.isNotEmpty() })
    }

    @Synchronized
    fun read(id: String): JsonObject? {
        val key = SaveFormat.normalizeSaveId(id)
        return readExisting(null) { db ->
            readSlot(db, key)?.let { SaveFormat.headerToSaveRecord(it.header, it.payload, it.capture) }
        }
    }

    @Synchronized
    fun readPreviewDataUrl(id: String): String? {
        val key = SaveFormat.normalizeSaveId(id)
        return readExisting(null) { db -> readSlot(db, key)?.capture?.let(SaveFormat::captureToDataUrl) }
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
                if (statement.step()) SaveFormat.parseStoredHeader(statement.getText(0)).createdAt else null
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
    fun getAllPersistence(): JsonObject = readExisting(JsonObject(emptyMap())) { db -> readPersistence(db) }

    @Synchronized
    fun getPersistence(key: String): JsonElement {
        val safeKey = requirePersistenceKey(key)
        return readExisting<JsonElement>(JsonNull) { db -> readPersistence(db, safeKey)[safeKey] ?: JsonNull }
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

    private fun copySnapshot(destination: File, pending: File? = null): ByteArray = try {
        createSnapshot(destination, pending)
    } catch (error: Exception) {
        throw storeError(error, messages)
    }

    private fun createSnapshot(destination: File, pending: File?): ByteArray {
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
            throw storeError(error, messages)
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
        checkJournalHeader(candidate, messages)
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
        if (entry(source)?.isRegularFile != true || hasCompanions(source)) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
        }
        Files.copy(source.toPath(), temporary.toPath())
        try {
            SaveFiles.validate(temporary, gameId, driver, messages, allowLegacy = true)
            upgradeLegacyCopy(temporary)
            val candidate = fileManifest(temporary)
            val backedUp = if (hadOld) {
                val backup = File(backupsDir, "${file.nameWithoutExtension}-${IsoTime.forFileName()}-${UUID.randomUUID().toString().take(6)}${SaveFormat.FILE_EXTENSION}")
                try {
                    if (entry(backupsDir)?.isDirectory == false) {
                        throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
                    }
                    backup to copySnapshot(backup, temporary)
                } catch (error: Exception) {
                    if (error is SaveStoreException && error.code == SaveStoreErrorCode.BUSY) throw error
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

    /** Convert only a validated v0 import. The selected file and existing library stay untouched. */
    private fun upgradeLegacyCopy(copy: File) {
        driver.open(sqlitePath(copy), SQLITE_OPEN_READWRITE or SQLITE_OPEN_NOFOLLOW).use { db ->
            if (pragmaLong(db, "user_version") != 0L) return
            transaction(db) {
                requireComplete(inspectSave(db, gameId, allowLegacy = true), messages)
                for ((table, required) in saveTables) {
                    val layout = columns(db, table)
                    if (layout.isEmpty() || layout.any { it.pk != 0L }) continue
                    db.execSQL("ALTER TABLE $table RENAME TO old_$table")
                    initializeSchema(db)
                    for (col in layout.filter { it.name !in required }) {
                        val fallback = col.default?.let { " DEFAULT $it" }.orEmpty()
                        val constraint = if (col.required) " NOT NULL" else ""
                        db.execSQL("ALTER TABLE $table ADD COLUMN \"${col.name}\" TEXT$constraint$fallback")
                    }
                    val names = layout.joinToString { "\"${it.name}\"" }
                    db.execSQL("INSERT INTO $table ($names) SELECT $names FROM old_$table")
                    db.execSQL("DROP TABLE old_$table")
                }
                initializeSchema(db)
                db.execSQL("PRAGMA user_version = ${SaveFormat.SCHEMA_VERSION}")
                writeMeta(db, "schemaVersion", SaveFormat.SCHEMA_VERSION.toString())
                db.prepare("INSERT OR IGNORE INTO meta (key,value) VALUES ('createdAt',?)").use {
                    it.bindText(1, IsoTime.now())
                    it.step()
                }
                writeMeta(db, "lastPlayerVersion", playerVersion)
                requireComplete(inspectSave(db, gameId), messages)
            }
        }
    }

    internal fun hasManagedSource(): Boolean = hasSource()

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
        if (stat != null && connection == null) checkJournalHeader(file, messages)
        return stat != null
    }

    private fun <T> readExisting(empty: T, diagnostics: Boolean = false, read: (SQLiteConnection) -> T): T {
        if (!hasSource()) return empty
        try {
            val db = connection ?: driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW)
            try {
                return readView(db) {
                    if (!diagnostics) verifyIdentity(db)
                    read(db)
                }
            } finally {
                if (db !== connection) db.close()
            }
        } catch (error: Exception) {
            throw storeError(error, messages)
        }
    }

    private fun verifyIdentity(database: SQLiteConnection) {
        if (pragmaLong(database, "application_id") != SaveFormat.APPLICATION_ID.toLong()) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"))
        }
        if (pragmaLong(database, "user_version") > SaveFormat.SCHEMA_VERSION) {
            throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveNewer"))
        }
        if (pragmaLong(database, "user_version") != SaveFormat.SCHEMA_VERSION.toLong()) {
            throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveVersion"))
        }
        if (columns(database, "slots").isEmpty() || columns(database, "persistence").isEmpty()) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
        }
        val (owner, version) = currentIdentity(database)
        if (owner != gameId) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveWrongGame"))
        }
        if (version != SaveFormat.SCHEMA_VERSION.toString()) {
            throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveVersion"))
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

// Automatic backups, date-only legacy backups and collision-renamed relocation backups.
private val backupName = Regex("""(.+?)-(\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-\d{3}-[a-f0-9]{6}|(?:relocated|replaced)-\d{8}-\d{6}|\d{8})(?:-(?:[2-9]|[1-9]\d+))?\.nlsave""")

private fun backupStem(name: String): String? {
    val (stem, raw) = backupName.matchEntire(name)?.destructured ?: return null
    val stamp = raw.removePrefix("replaced-").removePrefix("relocated-").replace("-", "").replace("_", "")
    val date = "${stamp.take(4)}-${stamp.substring(4, 6)}-${stamp.substring(6, 8)}"
    val time = if (stamp.length == 8) "00:00:00" else "${stamp.substring(8, 10)}:${stamp.substring(10, 12)}:${stamp.substring(12, 14)}"
    return try {
        java.time.LocalDateTime.parse("${date}T$time")
        stem
    } catch (_: java.time.format.DateTimeParseException) {
        null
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

    fun fileFor(gameId: String): File = File(directory, SaveStore.fileNameFor(gameId))

    fun hasFile(gameId: String): Boolean = fileFor(gameId).exists()

    private fun changed(): Nothing = throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveCleanupChanged"))

    private fun objectKey(file: File, folder: Boolean = false): Map<String, Any> {
        val attrs = entry(file) ?: changed()
        if (folder) {
            if (!attrs.isDirectory) changed()
        } else if (!attrs.isRegularFile || hasCompanions(file)) changed()
        val fields = if (folder) "dev,ino" else "dev,ino,nlink,size,ctime,lastModifiedTime"
        val key = try {
            Files.readAttributes(file.toPath(), "unix:$fields", LinkOption.NOFOLLOW_LINKS)
        } catch (_: UnsupportedOperationException) {
            changed()
        } catch (_: IllegalArgumentException) {
            changed()
        }
        if ((key["ino"] as? Number)?.toLong().let { it == null || it == 0L } ||
            (!folder && (key["nlink"] as? Number)?.toLong() != 1L)
        ) changed()
        return key
    }

    private fun checkedObject(file: File, gameId: String): Map<String, Any> {
        val key = objectKey(file)
        SaveFiles.validate(file, gameId, driver, messages, allowLegacy = true)
        if (key != objectKey(file)) changed()
        return key
    }

    private fun entries(): List<File> {
        if (entry(backupsDirectory) == null) return emptyList()
        objectKey(backupsDirectory, folder = true)
        return backupsDirectory.listFiles()?.toList() ?: changed()
    }

    fun backupsFor(gameId: String): List<File> = entries().filter { file ->
        if (backupStem(file.name) != fileFor(gameId).nameWithoutExtension) return@filter false
        try {
            checkedObject(file, gameId)
            true
        } catch (_: SaveStoreException) {
            false
        }
    }

    /** The returned operation reports unrecognized entries kept in the backup directory. */
    @Synchronized
    internal fun prepareRemoval(gameId: String): () -> Boolean {
        close(gameId)
        val main = fileFor(gameId)
        fun directoryKey(file: File) = entry(file)?.let { objectKey(file, folder = true) }
        val root = directoryKey(directory)
        val backups = directoryKey(backupsDirectory)
        fun checkDirectories() {
            if (root != directoryKey(directory) || backups != directoryKey(backupsDirectory) ||
                stores[gameId]?.isOpen() == true
            ) changed()
        }
        fun enumerate(): Pair<Map<File, Map<String, Any>>, Boolean> {
            checkDirectories()
            val files = linkedMapOf<File, Map<String, Any>>()
            var retained = false
            for (file in entries()) {
                val stem = backupStem(file.name)
                if (stem == null) retained = true
                if (stem == main.nameWithoutExtension) files[file] = checkedObject(file, gameId)
            }
            if (get(gameId).hasManagedSource()) files[main] = checkedObject(main, gameId)
            return files to retained
        }
        val plan = enumerate().first
        return {
            synchronized(this) {
                val (current, retained) = enumerate()
                if (plan != current) changed()
                for ((file, key) in plan) {
                    checkDirectories()
                    if (file == main && !get(gameId).hasManagedSource()) changed()
                    if (checkedObject(file, gameId) != key) changed()
                    Files.delete(file.toPath())
                }
                val remaining = enumerate()
                if (remaining.first.isNotEmpty()) changed()
                retained || remaining.second
            }
        }
    }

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
    fun validate(candidate: File, expectedGameId: String, driver: BundledSQLiteDriver, messages: Translator, allowLegacy: Boolean = false): SaveSummary {
        if (entry(candidate)?.isRegularFile != true) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"))
        }
        checkJournalHeader(candidate, messages)
        if (hasCompanions(candidate)) throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
        try {
            return driver.open(sqlitePath(candidate), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use { db ->
                readView(db) {
                    val result = inspectSave(db, expectedGameId, allowLegacy = allowLegacy)
                    requireComplete(result, messages)
                    summarize(result)
                }
            }
        } catch (error: Exception) {
            throw storeError(error, messages)
        }
    }
}

private fun summarize(result: SaveInspection): SaveSummary {
    val latest = result.headers.firstOrNull()
    return SaveSummary(result.headers.size, latest?.updatedAt, latest?.id, latest?.line, latest?.speaker)
}

private fun requireComplete(result: SaveInspection, messages: Translator) {
    val issues = result.issues
    when {
        "format" in issues -> throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"))
        result.version > SaveFormat.SCHEMA_VERSION -> throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveNewer"))
        "version" in issues -> throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveVersion"))
        result.owner != null && "identity" in issues -> throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveWrongGame"))
        issues.isNotEmpty() -> throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
    }
}

private fun storeError(error: Exception, messages: Translator): SaveStoreException {
    if (error is SaveStoreException) return error
    // AndroidX exposes the bundled driver's result code only in the exception message.
    val reason = error.message.orEmpty()
    if (error is SQLiteException && Regex("SQLITE_(BUSY|LOCKED)|database (table |schema )?is (locked|busy)").containsMatchIn(reason)) {
        return SaveStoreException(SaveStoreErrorCode.BUSY, messages.t("errors.saveBusy"), error)
    }
    if (error is java.io.IOException || error is SQLiteException && Regex("disk I/O|unable to open|readonly|disk is full").containsMatchIn(reason)) {
        return SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveReadFailed"), error)
    }
    return SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"), error)
}

private inline fun <T> readView(db: SQLiteConnection, read: () -> T): T {
    db.execSQL("BEGIN")
    try {
        return read()
    } finally {
        db.execSQL("ROLLBACK")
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

// Opening a WAL database read-only can still create sidecars.
private fun checkJournalHeader(file: File, messages: Translator) {
    try {
        java.io.RandomAccessFile(file, "r").use {
            it.seek(18)
            if (it.read() == 2 || it.read() == 2) {
                throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
            }
        }
    } catch (error: java.io.IOException) {
        throw storeError(error, messages)
    }
}

private fun hasCompanions(file: File): Boolean =
    listOf("-wal", "-journal", "-shm").any { entry(File(file.path + it)) != null }

internal fun pragmaLong(database: SQLiteConnection, name: String): Long =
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
