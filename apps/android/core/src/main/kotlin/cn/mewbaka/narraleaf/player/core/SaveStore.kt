package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.driver.bundled.SQLITE_OPEN_NOFOLLOW
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READONLY
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READWRITE
import androidx.sqlite.SQLiteException
import androidx.sqlite.execSQL
import java.io.File
import java.io.InputStream
import java.nio.file.StandardOpenOption.WRITE
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

enum class SaveStoreErrorCode { PERMISSION, CORRUPT, UNSUPPORTED, IO, CONFLICT, BUSY }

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
 * autosaves behind in `-wal` sidecars. Connections are scoped to one coordinated operation.
 */
class SaveStore(
    val gameId: String,
    val file: File,
    private val backupsDir: File,
    private val playerVersion: String,
    private val driver: BundledSQLiteDriver,
    private val messages: Translator,
    private val platform: SavePlatform,
    private val installation: String = "local",
    private val currentInstallation: (String) -> String? = { installation },
) {
    private val coordinator = SaveCoordinator(platform, driver, messages)
    private val publication = SavePublication(gameId, file, coordinator, driver, messages)

    fun open(): SaveStore {
        mutate { }
        return this
    }

    fun close() = Unit
    fun isOpen(): Boolean = false

    /**
     * An existing zero-byte file, or a SQLite database without any of our tables, is a damaged save
     * rather than a first run: initializing it would hide the evidence the player needs to recover.
     * Leave the bytes untouched so the damage stays reportable.
     */
    internal fun rejectUninitialized() {
        val stat = entry(file) ?: return
        if (!stat.isRegularFile) return
        if (stat.size() == 0L) {
            throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
        }
        if (hasCompanions(file)) return
        try {
            checkJournalHeader(file, messages)
        } catch (_: Exception) {
            return
        }
        try {
            driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use { db ->
                if (isEmptyDatabase(db)) {
                    throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
                }
            }
        } catch (error: SaveStoreException) {
            throw error
        } catch (_: Exception) {
            // Other damage is reported by the operations that read the file, with table-level evidence.
        }
    }

    private fun conflict(key: String = "saveChanged"): Nothing =
        throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.$key"))

    internal fun reconcile(journal: Journal, writing: Boolean = false) {
        val parent = file.absoluteFile.parentFile!!
        if (entry(parent) == null && journal.records(gameId).any { it.pending }) conflict("saveJournal")
        platform.checkDirectory(parent)
        publication.reconcile(journal, writing = writing)
    }

    private fun <T> mutate(
        absent: (() -> T)? = null,
        collides: ((SQLiteConnection) -> Boolean)? = null,
        slot: SaveFormat.StoredRecord? = null,
        persistence: Pair<String, String>? = null,
        operationId: String? = null,
        write: (SQLiteConnection) -> T,
    ): T {
        return coordinator.mutation(file) { journal, observedMissing ->
            if (operationId != null) {
                checkRequest(operationId)
                if (journal.requests.find(gameId, installation, operationId) != null ||
                    journal.firstWrite(gameId, operationId, installation) != null) conflict()
            }
            reconcile(journal, writing = true)
            val isNew = !hasSource()
            if (isNew && absent != null) return@mutation absent()
            if (!isNew) SaveFiles.validate(file, gameId, driver, messages)
            val payloadBytes = 3L * ((slot?.savedGameJson?.length ?: 0) + (persistence?.second?.length ?: 0)) +
                (slot?.capture?.bytes?.size ?: 0)
            publication.checkSpace(file.parentFile!!, payloadBytes)
            if (operationId != null) {
                val target = if (slot != null) {
                    WriteTarget(WriteKind.SLOT, slot.header.id)
                } else {
                    WriteTarget(WriteKind.PERSISTENCE, checkNotNull(persistence).first)
                }
                journal.register(gameId, operationId, installation, target)
            }
            val op = if (isNew) try {
                publication.begin(journal, Purpose.FIRST, file, requestId = operationId, installation = installation)
            } catch (_: NameOccupied) {
                conflict()
            } else null
            val initial = if (isNew) mapOf(
                "schemaVersion" to SaveFormat.SCHEMA_VERSION.toString(), "gameId" to gameId,
                "createdAt" to IsoTime.now(), "lastPlayerVersion" to playerVersion,
            ) else emptyMap()
            val destination = op?.work ?: file
            if (!isNew) journal.advance(gameId, operationId)
            val flags = SQLITE_OPEN_READWRITE or SQLITE_OPEN_NOFOLLOW
            val result = driver.open(sqlitePath(destination), flags).use { db ->
                if (isNew) db.execSQL("PRAGMA journal_mode = DELETE")
                db.execSQL("PRAGMA synchronous = FULL")
                db.execSQL("PRAGMA foreign_keys = ON")
                transaction(db) {
                    check(pragmaLong(db, "synchronous") == 2L && pragmaLong(db, "foreign_keys") == 1L)
                    db.prepare("PRAGMA journal_mode").use { check(it.step() && it.getText(0) == "delete") }
                    if (!isNew && observedMissing && collides?.invoke(db) == true) conflict()
                    if (isNew) {
                        db.execSQL("PRAGMA application_id = ${SaveFormat.APPLICATION_ID}")
                        db.execSQL("PRAGMA user_version = ${SaveFormat.SCHEMA_VERSION}")
                        initializeSchema(db)
                        initial.forEach { (key, value) -> writeMeta(db, key, value) }
                    } else {
                        requireComplete(inspectSave(db, gameId), messages)
                        writeMeta(db, "lastPlayerVersion", playerVersion)
                    }
                    val value = write(db)
                    journal.checkLock()
                    if (isNew) {
                        checkInitialRows(db, initial, slot, persistence)
                        value to checkedManifest(db).hex()
                    } else {
                        requireComplete(inspectSave(db, gameId), messages)
                        value to ""
                    }
                }
            }
            if (!isNew && operationId != null && !hasCompanions(file)) journal.finishWriter(gameId)
            if (op != null) {
                val verified = publication.verify(journal, op, result.second)
                try {
                    publication.publish(journal, verified) { if (hasSource()) conflict() }
                } catch (_: NameOccupied) {
                    conflict()
                }
            }
            result.first
        }
    }

    private fun contains(table: String, column: String, value: String): (SQLiteConnection) -> Boolean = { db ->
        db.prepare("SELECT 1 FROM $table WHERE $column = ?").use {
            it.bindText(1, value)
            it.step()
        }
    }

    private fun checkInstallation() {
        if (currentInstallation(gameId) != installation) denied()
    }

    private fun denied(): Nothing =
        throw SaveStoreException(SaveStoreErrorCode.PERMISSION, messages.t("errors.noPermission"))

    private fun checkRequest(id: String) {
        if (!validOperationId(id)) throw SaveInputException("Invalid operationId")
        checkInstallation()
    }

    // Taking the owner lock proves any earlier synchronous SQLite writer has exited.
    // A retained SQLite file group or a first publication can still require recovery.
    private fun state(journal: Journal, id: String): WriteState {
        checkRequest(id)
        val request = journal.requests.find(gameId, installation, id)
        val first = journal.firstWrite(gameId, id, installation)
        if (first?.pending == true) return WriteState.PENDING
        if (first != null) return WriteState.ENDED
        if (request == null) return WriteState.UNSEEN
        if (request.destination == null) return WriteState.CLOSED
        if (journal.requests.writer(gameId) == id && hasCompanions(file)) return WriteState.PENDING
        return WriteState.ENDED
    }

    internal fun writeStatus(id: String): WriteState = coordinator.inspect({
        checkRequest(id)
        WriteState.UNSEEN
    }) { state(it, id) }

    internal fun closeOperation(id: String): WriteState = coordinator.exclusive { journal ->
        val status = state(journal, id)
        if (status != WriteState.UNSEEN) return@exclusive status
        journal.register(gameId, id, installation, null)
        WriteState.CLOSED
    }

    internal fun pendingWrites(): List<PendingWrite> = coordinator.inspect({
        checkInstallation()
        emptyList()
    }) { journal ->
        checkInstallation()
        val pending = journal.records(gameId).filter { it.purpose == Purpose.FIRST && it.pending }
            .mapNotNull { it.requestId }
            .filterTo(mutableSetOf()) { journal.firstWrite(gameId, it, installation)?.pending == true }
        journal.requests.writer(gameId)?.let {
            if (journal.requests.find(gameId, installation, it) != null && hasCompanions(file)) pending.add(it)
        }
        journal.requests.list(gameId, installation, pending)
    }

    internal fun acknowledgeWrite(id: String): WriteState = coordinator.exclusive { journal ->
        val status = state(journal, id)
        if (status != WriteState.ENDED && status != WriteState.CLOSED) conflict()
        journal.acknowledge(gameId, id, installation)
        status
    }

    fun operationResult(operationId: String): JsonObject? {
        if (!validOperationId(operationId)) throw SaveInputException("Invalid operationId")
        return coordinator.inspect({ null }) { journal ->
            val op = journal.firstWrite(gameId, operationId, installation) ?: return@inspect null
            publication.receipt(op, operationId)
        }
    }

    fun recoveryDetails(): JsonArray = coordinator.exclusive { journal ->
        val records = journal.records(gameId)
        val imports = records.filter { it.purpose == Purpose.IMPORT && it.pending }.map { it.id }.toSet()
        val visible = records.filter { it.pending || it.cleanupPending ||
            it.purpose == Purpose.BACKUP && it.phase == Phase.COMPLETE && it.related in imports
        }
        val details = visible.filter { it.purpose != Purpose.EXPORT }.map { publication.details(it) }
        val exports = visible.filter { it.purpose == Purpose.EXPORT }
        if (exports.isEmpty()) return@exclusive JsonArray(details)
        val idle = coordinator.withExports(wait = false) { checkLease ->
            exports.map { checkLease(); publication.details(it) }
        }
        JsonArray(details + idle.orEmpty())
    }

    fun summary(): SaveSummary = readExisting(SaveSummary.EMPTY) { db -> summarize(inspectSave(db, gameId)) }

    fun listHeaders(): List<StoredSaveHeader> = readExisting(emptyList()) { db -> inspectSave(db, gameId).headers }

    internal data class SaveListing(val headers: List<StoredSaveHeader>, val fileState: String, val evidence: JsonObject? = null)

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

    fun read(id: String): JsonObject? {
        val key = SaveFormat.normalizeSaveId(id)
        return readExisting(null) { db ->
            readSlot(db, key)?.let { SaveFormat.headerToSaveRecord(it.header, it.payload, it.capture) }
        }
    }

    fun readPreviewDataUrl(id: String): String? {
        val key = SaveFormat.normalizeSaveId(id)
        return readExisting(null) { db -> readSlot(db, key)?.capture?.let(SaveFormat::captureToDataUrl) }
    }

    /** Overwrite one slot, keeping its original `createdAt`. */
    fun write(
        id: JsonElement?,
        savedGame: JsonElement?,
        capture: JsonElement?,
        metadata: JsonElement?,
        compatibility: JsonElement?,
        playtimeSeconds: JsonElement?,
        nowMillis: Long = System.currentTimeMillis(),
        operationId: String? = null,
    ) {
        val slotId = if (operationId == null) {
            SaveFormat.normalizeSaveId(id)
        } else {
            normalizedSlot(id.asStringOrNull() ?: throw SaveInputException("Save id must be a string"))
        }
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
        mutate(collides = contains("slots", "id", slotId), slot = record, operationId = operationId) { database ->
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

    fun delete(id: String): Boolean {
        val safeId = SaveFormat.normalizeSaveId(id)
        return mutate(absent = { false }) { database ->
            database.prepare("DELETE FROM slots WHERE id = ?").use { statement ->
                statement.bindText(1, safeId)
                statement.step()
            }
            changes(database) > 0
        }
    }

    fun getAllPersistence(): JsonObject = readExisting(JsonObject(emptyMap())) { db -> readPersistence(db) }

    fun getPersistence(key: String): JsonElement {
        val safeKey = requirePersistenceKey(key)
        return readExisting<JsonElement>(JsonNull) { db -> readPersistence(db, safeKey)[safeKey] ?: JsonNull }
    }

    fun setPersistence(key: String, value: JsonElement?, operationId: String? = null) {
        val safeKey = requirePersistenceKey(key)
        val normalized = SaveFormat.normalizeJsonValue(value, "persistence value", SaveFormat.MAX_PERSISTENCE_VALUE_BYTES)
        val encoded = SaveFormat.encode(normalized)
        mutate(collides = contains("persistence", "key", safeKey), persistence = safeKey to encoded, operationId = operationId) { database ->
            database.prepare(
                "INSERT INTO persistence (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            ).use { statement ->
                statement.bindText(1, safeKey)
                statement.bindText(2, encoded)
                statement.step()
            }
        }
    }

    fun removePersistence(key: String) {
        val safeKey = requirePersistenceKey(key)
        mutate(absent = { Unit }) { database ->
            database.prepare("DELETE FROM persistence WHERE key = ?").use { statement ->
                statement.bindText(1, safeKey)
                statement.step()
            }
        }
    }

    fun exportTo(destination: File, deliver: ((InputStream) -> Unit)? = null) {
        exportSnapshot(destination, deliver) { true }
    }

    internal fun exportSnapshot(destination: File, deliver: ((InputStream) -> Unit)?, eligible: () -> Boolean) {
        var delivering = false
        try {
            coordinator.withExports(wait = true) { checkLease ->
                val completed = prepareExport(destination, deliver != null, eligible, checkLease)
                if (deliver != null) {
                    val input = publication.handoff(completed, checkLease)
                    var received = false
                    try {
                        input.use {
                            platform.notifyUser(messages.t("errors.saveSnapshot", mapOf("time" to completed.snapshotAt)))
                            delivering = true
                            deliver(it)
                        }
                        received = true
                    } finally {
                        // Provider delivery has its own outcome. A failed release keeps the cleanup flag.
                        try {
                            publication.release(completed, received, checkLease)
                        } catch (_: Exception) {
                            platform.notifyUser(messages.t("errors.saveRetained", mapOf("path" to completed.destination)))
                        }
                    }
                }
            } ?: throw SaveStoreException(SaveStoreErrorCode.BUSY, messages.t("errors.saveBusy"))
        } catch (error: Exception) {
            if (delivering) throw error
            throw storeError(error, messages)
        }
    }

    private fun prepareExport(destination: File, delivery: Boolean, eligible: () -> Boolean, checkLease: () -> Unit): Operation {
        val parent = destination.absoluteFile.parentFile ?: conflict("saveChooseNew")
        repeat(if (delivery) 3 else 1) { attempt ->
            val target = if (attempt == 0) destination else File(parent, "${UUID.randomUUID()}.nlsave")
            val work = coordinator.exclusive { journal ->
                checkLease()
                val real = parent.canonicalFile
                if (real == file.absoluteFile.parentFile!!.canonicalFile || real.startsWith(backupsDir.canonicalFile)) {
                    conflict("saveChooseNew")
                }
                reconcile(journal)
                if (!eligible()) conflict()
                if (!hasSource()) throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveMissing"))
                publication.reconcile(journal, Purpose.EXPORT, writing = true, destination = target)
                val source = publication.seal(file)
                try {
                    publication.begin(journal, Purpose.EXPORT, target, source = source).also { snapshot(it, source) }
                } catch (_: NameOccupied) {
                    null
                }
            } ?: return@repeat
            val source = checkNotNull(work.source)
            checkLease()
            val verified = publication.verifyWork(work, source.manifest)
            val switched = coordinator.exclusive { journal ->
                checkLease()
                try {
                    publication.switchExport(journal, work, verified, delivery) {
                        if (!eligible() || !hasSource() || !platform.identify(file).sameObject(source.identity)) conflict()
                        checkLease()
                    }
                } catch (_: NameOccupied) {
                    null
                }
            } ?: return@repeat
            return publication.finishExport(switched, checkLease)
        }
        conflict("saveChooseNew")
    }

    private fun snapshot(op: Operation, source: Seal): String {
        publication.checkWork(op)
        val expected = createSnapshot(op.work).hex()
        if (expected != source.manifest || platform.identify(file) != source.identity || hasCompanions(file)) conflict()
        return expected
    }

    private fun createSnapshot(destination: File): ByteArray {
        return driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use { reader ->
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
    }

    private fun checkedManifest(database: SQLiteConnection): ByteArray {
        verifyIdentity(database)
        return try {
            saveManifest(database, gameId)
        } catch (error: Exception) {
            throw storeError(error, messages)
        }
    }

    private fun backup(journal: Journal, candidate: Operation, original: Seal): Operation {
        repeat(3) {
            val suffix = "${IsoTime.forFileName()}-${UUID.randomUUID().toString().take(6)}"
            val target = File(backupsDir, "${file.nameWithoutExtension}-$suffix${SaveFormat.FILE_EXTENSION}")
            try {
                val work = publication.begin(journal, Purpose.BACKUP, target, source = original, related = candidate.id)
                val verified = publication.verify(journal, work, snapshot(work, original))
                return publication.publish(journal, verified) {
                    if (publication.seal(file) != original) conflict()
                }
            } catch (_: NameOccupied) {
                // Only a definitive name collision permits another fresh backup.
            } catch (error: SaveStoreException) {
                throw error
            } catch (error: Exception) {
                throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveBackupFailed"), error)
            }
        }
        conflict("saveBackupFailed")
    }

    fun importFrom(source: File, eligible: () -> Boolean = { true }): SaveSummary = coordinator.exclusive { journal ->
        reconcile(journal, writing = true)
        publication.reconcile(journal, Purpose.BACKUP, writing = true)
        if (!eligible() || entry(source)?.isRegularFile != true || hasCompanions(source)) conflict("saveReadFailed")
        val sourceId = platform.identify(source)
        val selected = platform.readOnly(source, sourceId).use { it.digest() }
        val livePresent = entry(file) != null
        var original: Seal? = if (!livePresent) null else try {
            publication.seal(file)
        } catch (error: Exception) {
            val mapped = storeError(error, messages)
            if (mapped.code != SaveStoreErrorCode.CORRUPT) throw mapped
            null
        }
        publication.checkSpace(file.parentFile!!, source.length() + if (original != null) file.length() else 0)
        // A damaged live file cannot be sealed for the usual backup. Validate the replacement first,
        // then keep the damaged file in the backups folder instead of letting it block recovery.
        var quarantined: File? = null
        fun restoreQuarantine() {
            val damaged = quarantined ?: return
            if (entry(file) == null && entry(damaged) != null) {
                runCatching {
                    if (damaged.renameTo(file)) {
                        platform.syncDirectory(file.parentFile!!)
                        platform.syncDirectory(backupsDir)
                    }
                }
            }
        }
        if (livePresent && original == null) {
            SaveFiles.validate(source, gameId, driver, messages, allowLegacy = true)
            platform.checkDirectory(backupsDir)
            val damaged = File(backupsDir, "${file.name}.${IsoTime.forFileName()}-${UUID.randomUUID().toString().take(6)}.corrupt")
            if (!file.renameTo(damaged)) throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.importFailed"))
            platform.syncDirectory(file.parentFile!!)
            platform.syncDirectory(backupsDir)
            quarantined = damaged
        }
        var candidate = try {
            publication.begin(journal, Purpose.IMPORT, file, original = original)
        } catch (_: NameOccupied) {
            restoreQuarantine()
            conflict()
        } catch (error: Exception) {
            restoreQuarantine()
            throw error
        }
        try {
            val copy = candidate.work
            platform.readOnly(source, sourceId).use { input ->
                Files.newOutputStream(copy.toPath(), WRITE, LinkOption.NOFOLLOW_LINKS).use { input.copyTo(it) }
            }
            publication.checkWork(candidate)
            if (platform.identify(source) != sourceId || hasCompanions(source) ||
                platform.readOnly(copy, platform.identify(copy)).use { it.digest() } != selected
            ) conflict()
            candidate = candidate.copy(selection = sourceId, selectionBytes = selected)
            journal.record(candidate)
            val summary = SaveFiles.validate(copy, gameId, driver, messages, allowLegacy = true)
            val expected = upgradeLegacyCopy(copy)
            candidate = publication.verify(journal, candidate, expected)
            val backup = original?.let { backup(journal, candidate, it) }
            if (backup != null) {
                candidate = candidate.copy(related = backup.id)
                journal.record(candidate)
            }
            publication.publish(journal, candidate) {
                if (!eligible() || hasSource() != (original != null)) conflict()
                if (backup != null && (backup.related != candidate.id || backup.source != original ||
                        backup.generation != candidate.generation || backup.owner != candidate.owner ||
                        backup.parent != platform.identify(backupsDir, true) || backup.root != candidate.root ||
                        journal.records(gameId).singleOrNull { it.id == backup.id } != backup ||
                        backup.phase != Phase.COMPLETE || backup.published?.manifest != original.manifest ||
                        backup.published != publication.seal(backup.target) || publication.seal(file) != original)
                ) conflict("saveBackupChanged")
                if (platform.identify(source) != sourceId || hasCompanions(source) ||
                    platform.readOnly(source, sourceId).use { it.digest() } != selected
                ) conflict()
            }
            summary
        } catch (error: Exception) {
            try {
                val unresolved = journal.records(gameId).any {
                    it.purpose == Purpose.BACKUP && it.related == candidate.id && it.pending && !it.refused
                }
                if (unresolved && candidate.phase == Phase.VERIFIED) {
                    // Keep both sides of the interrupted handoff. A later import needs a new backup.
                    journal.record(candidate.copy(phase = Phase.RETAINED, recoveredFrom = candidate.phase))
                } else {
                    publication.abandonCopy(journal, candidate)
                }
            } catch (cleanup: Exception) {
                error.addSuppressed(cleanup)
            }
            restoreQuarantine()
            if (error is NameOccupied) conflict()
            throw error
        }
    }

    /** Convert only a validated v0 import. The selected file and existing library stay untouched. */
    private fun upgradeLegacyCopy(copy: File): String {
        return driver.open(sqlitePath(copy), SQLITE_OPEN_READWRITE or SQLITE_OPEN_NOFOLLOW).use { db ->
            if (pragmaLong(db, "user_version") != 0L) return checkedManifest(db).hex()
            db.execSQL("PRAGMA synchronous = FULL")
            db.execSQL("PRAGMA foreign_keys = ON")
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
                checkedManifest(db).hex()
            }
        }
    }

    internal fun recover(journal: Journal, notices: MutableSet<String>) {
        fun inspect(action: () -> Unit) {
            try {
                action()
            } catch (error: Exception) {
                notices.add(storeError(error, messages).message.orEmpty())
            }
        }
        inspect { reconcile(journal, writing = true) }
        inspect { checkBackups(journal) }
        val exports = journal.records(gameId).filter { it.purpose == Purpose.EXPORT && (it.pending || it.cleanupPending) }
        val exportIdle = exports.isEmpty() || coordinator.withExports(wait = false) { checkLease ->
            for (op in exports) inspect {
                checkLease()
                publication.reconcile(journal, Purpose.EXPORT, true, op.target)
            }
        } != null
        val records = journal.records(gameId).filter { exportIdle || it.purpose != Purpose.EXPORT }
        val interruptedImports = records.filter { it.purpose == Purpose.IMPORT && it.pending }.map { it.id }.toSet()
        for (op in records) {
            if (op.purpose == Purpose.BACKUP && op.phase == Phase.COMPLETE && op.related in interruptedImports) {
                val key = if (publication.matchesReceipt(op)) "errors.saveRecovered" else "errors.saveBackupChanged"
                notices.add(messages.t(key, mapOf("path" to "${op.destination} (${op.work.name})", "id" to op.id)))
            }
            if (op.phase == Phase.RETAINED || op.phase == Phase.COMPLETE && op.cleanupPending) {
                val path = if (op.phase == Phase.RETAINED) "${op.destination} (${op.work.name})" else op.destination
                notices.add(messages.t("errors.saveRetained", mapOf("path" to path, "id" to op.id)))
            }
        }
    }

    internal fun checkBackups(journal: Journal) = publication.reconcile(journal, Purpose.BACKUP, writing = true)

    internal fun hasManagedSource(): Boolean = hasSource()

    private fun hasSource(): Boolean {
        val stat = entry(file)
        val directory = file.parentFile!!
        if (entry(directory) == null) return false
        val unresolved = directory.listFiles()?.any {
            it.name.startsWith("${file.name}.old-") ||
                (it.name.startsWith(".import-") && it.name.endsWith(".tmp"))
        }
        if (hasCompanions(file)) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, companionNotice(file, messages))
        }
        if (unresolved != false ||
            (stat != null && (!stat.isRegularFile || stat.size() == 0L))
        ) {
            throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveReadFailed"))
        }
        if (stat != null) {
            platform.identify(file)
            checkJournalHeader(file, messages)
        }
        return stat != null
    }

    private fun <T> readExisting(empty: T, diagnostics: Boolean = false, read: (SQLiteConnection) -> T): T =
        coordinator.exclusive { journal ->
            reconcile(journal)
            if (!hasSource()) return@exclusive empty
            driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use { db ->
                readView(db) {
                    if (!diagnostics) verifyIdentity(db)
                    read(db)
                }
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
    private val platform: SavePlatform,
) {
    private val coordinator = SaveCoordinator(platform, driver, messages)
    private val stores = HashMap<String, SaveStore>()

    val backupsDirectory: File get() = File(directory, "backups")

    fun fileFor(gameId: String): File = File(directory, SaveStore.fileNameFor(gameId))

    /** Reopen interrupted publications for verification only. Keep orphaned work in place. */
    fun recover(): List<String> = coordinator.exclusive { journal ->
        val notices = linkedSetOf<String>()
        for (game in journal.pendingGames()) get(game).recover(journal, notices)
        if (entry(directory) != null) {
            objectKey(directory, folder = true)
            for (item in (directory.listFiles()?.toList() ?: changed()) + entries()) {
                val name = item.name
                val main = name.substringBeforeLast(".nlsave-")
                if (name != main && name.substringAfterLast(".nlsave-") in setOf("wal", "shm", "journal")) {
                    notices.add(companionNotice(File(item.parentFile, "$main.nlsave"), messages))
                }
                if (name.startsWith(".import-") || name.contains(".nlsave.old-") ||
                    name.startsWith(".save-") && !journal.registered(name.substringBefore(".tmp") + ".tmp")
                ) notices.add(messages.t("errors.saveRetained", mapOf("path" to item.path)))
            }
        }
        notices.toList()
    }

    fun hasFile(gameId: String): Boolean = coordinator.exclusive { journal ->
        get(gameId).run { reconcile(journal); hasManagedSource() }
    }

    private fun changed(): Nothing = throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveCleanupChanged"))

    private fun objectKey(file: File, folder: Boolean = false): FileIdentity = try {
        if (!folder && hasCompanions(file)) changed()
        platform.identify(file, folder)
    } catch (_: Exception) {
        changed()
    }

    private fun checkedObject(file: File, gameId: String): FileIdentity {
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

    fun backupsFor(gameId: String): List<File> = coordinator.exclusive { journal ->
        get(gameId).reconcile(journal)
        val pending = journal.records(gameId).filter { it.pending && it.purpose == Purpose.BACKUP }.map { it.target }.toSet()
        validBackups(gameId).filter { it.absoluteFile !in pending }
    }

    private fun validBackups(gameId: String) = entries().filter { file ->
        if (backupStem(file.name) != fileFor(gameId).nameWithoutExtension) return@filter false
        try {
            checkedObject(file, gameId)
            true
        } catch (_: SaveStoreException) {
            false
        }
    }

    /** The returned operation reports unrecognized entries kept in the backup directory. */
    internal fun prepareRemoval(gameId: String): () -> Boolean = coordinator.exclusive { journal ->
        val store = get(gameId)
        fun prepare(state: Journal) {
            store.reconcile(state, writing = true)
            store.checkBackups(state)
            if (state.records(gameId).any { it.pending && it.purpose != Purpose.EXPORT }) changed()
        }
        prepare(journal)
        val revision = journal.generation(gameId)
        val main = fileFor(gameId)
        fun directoryKey(file: File) = entry(file)?.let { objectKey(file, folder = true) }
        val root = directoryKey(directory)
        val backups = directoryKey(backupsDirectory)
        fun checkDirectories() {
            if (root != directoryKey(directory) || backups != directoryKey(backupsDirectory)
            ) changed()
        }
        fun enumerate(): Pair<Map<File, FileIdentity>, Boolean> {
            checkDirectories()
            val files = linkedMapOf<File, FileIdentity>()
            var retained = false
            for (file in entries()) {
                val stem = backupStem(file.name)
                if (stem == null) retained = true
                if (stem == main.nameWithoutExtension) files[file] = checkedObject(file, gameId)
            }
            if (store.hasManagedSource()) files[main] = checkedObject(main, gameId)
            return files to retained
        }
        val plan = enumerate().first
        val remove = {
            coordinator.exclusive { currentJournal ->
                prepare(currentJournal)
                if (currentJournal.generation(gameId) != revision) changed()
                val (current, retained) = enumerate()
                if (plan != current) changed()
                currentJournal.advance(gameId)
                for ((file, key) in plan) {
                    checkDirectories()
                    if (file == main && !store.hasManagedSource()) changed()
                    if (checkedObject(file, gameId) != key) changed()
                    currentJournal.checkLock()
                    Files.delete(file.toPath())
                    platform.syncDirectory(file.parentFile!!)
                }
                val remaining = enumerate()
                if (remaining.first.isNotEmpty()) changed()
                retained || remaining.second
            }
        }
        remove
    }

    internal fun <T> changeInstallation(action: () -> T): T = coordinator.changeInstallation(action)

    // Private recovery paths belong to the launcher. Game responses use the same localized text.
    private val gameMessages = Translator { key, params -> messages.t(key, params - "path") }

    internal fun forInstallation(gameId: String, installation: String, current: (String) -> String?) =
        SaveStore(gameId, fileFor(gameId), backupsDirectory, playerVersion, driver, gameMessages, platform, installation, current)

    @Synchronized
    fun get(gameId: String): SaveStore {
        stores[gameId]?.let { return it }
        val store = SaveStore(gameId, fileFor(gameId), backupsDirectory, playerVersion, driver, messages, platform)
        store.rejectUninitialized()
        stores[gameId] = store
        return store
    }

    /**
     * Import through the registry so a damaged live file can be recovered even when `get()` refuses
     * it. The store is cached only once the import has produced a valid save.
     */
    @Synchronized
    fun importFrom(gameId: String, source: File, eligible: () -> Boolean = { true }): SaveSummary {
        val existing = stores[gameId]
        val store = existing ?: SaveStore(gameId, fileFor(gameId), backupsDirectory, playerVersion, driver, messages, platform)
        return store.importFrom(source, eligible).also { stores[gameId] = store }
    }

    /** A summary without creating a file for a game that has never saved. */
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

internal fun summarize(result: SaveInspection): SaveSummary {
    val latest = result.headers.firstOrNull()
    return SaveSummary(result.headers.size, latest?.updatedAt, latest?.id, latest?.line, latest?.speaker)
}

internal fun requireComplete(result: SaveInspection, messages: Translator) {
    val issues = result.issues
    when {
        "format" in issues -> throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveNotSave"))
        result.version > SaveFormat.SCHEMA_VERSION -> throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveNewer"))
        "version" in issues -> throw SaveStoreException(SaveStoreErrorCode.UNSUPPORTED, messages.t("errors.saveVersion"))
        result.owner != null && "identity" in issues -> throw SaveStoreException(SaveStoreErrorCode.CONFLICT, messages.t("errors.saveWrongGame"))
        issues.isNotEmpty() -> throw SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"))
    }
}

internal fun storeError(error: Exception, messages: Translator): SaveStoreException {
    if (error is SaveStoreException) return error
    if (error is java.nio.file.AccessDeniedException || error is SecurityException) {
        return SaveStoreException(SaveStoreErrorCode.PERMISSION, messages.t("errors.noPermission"), error)
    }
    // AndroidX exposes the bundled driver's result code only in the exception message.
    val reason = error.message.orEmpty()
    if (error is SQLiteException && Regex("SQLITE_(BUSY|LOCKED)|database (table |schema )?is (locked|busy)").containsMatchIn(reason)) {
        return SaveStoreException(SaveStoreErrorCode.BUSY, messages.t("errors.saveBusy"), error)
    }
    if (error !is SQLiteException && error !is SaveInputException) {
        return SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveReadFailed"), error)
    }
    if (error is SQLiteException && Regex("disk I/O|unable to open|readonly|disk is full").containsMatchIn(reason)) {
        return SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveReadFailed"), error)
    }
    return SaveStoreException(SaveStoreErrorCode.CORRUPT, messages.t("errors.saveCorrupt"), error)
}

internal inline fun <T> readView(db: SQLiteConnection, read: () -> T): T {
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
internal fun sqlitePath(file: File): String = File(file.absoluteFile.parentFile!!.canonicalFile, file.name).path

internal fun entry(file: File): BasicFileAttributes? = try {
    Files.readAttributes(file.toPath(), BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
} catch (_: NoSuchFileException) {
    null
}

// Opening a WAL database read-only can still create sidecars.
internal fun checkJournalHeader(file: File, messages: Translator) {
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

/** A zero-length rollback journal has no pages. Preserve even that group until its ownership is clear. */
private fun companionNotice(file: File, messages: Translator): String {
    val journal = entry(File(file.path + "-journal"))
    val empty = journal?.isRegularFile == true && journal.size() == 0L &&
        entry(File(file.path + "-wal")) == null && entry(File(file.path + "-shm")) == null
    return messages.t(if (empty) "errors.saveEmptyJournal" else "errors.saveCompanions", mapOf("path" to file.path))
}

internal fun hasCompanions(file: File): Boolean =
    listOf("-wal", "-journal", "-shm").any { entry(File(file.path + it)) != null }

internal fun pragmaLong(database: SQLiteConnection, name: String): Long =
    database.prepare("PRAGMA $name").use { if (it.step()) it.getLong(0) else 0L }

private fun changes(database: SQLiteConnection): Long =
    database.prepare("SELECT changes()").use { if (it.step()) it.getLong(0) else 0L }

private fun isEmptyDatabase(database: SQLiteConnection): Boolean =
    database.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").use {
        it.step()
        it.getLong(0) == 0L
    }

private fun writeMeta(database: SQLiteConnection, key: String, value: String) {
    database.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").use {
        it.bindText(1, key)
        it.bindText(2, value)
        it.step()
    }
}

internal inline fun <T> transaction(database: SQLiteConnection, block: () -> T): T {
    database.execSQL("BEGIN IMMEDIATE")
    try {
        val result = block()
        database.execSQL("COMMIT")
        return result
    } catch (error: Throwable) {
        runCatching { database.execSQL("ROLLBACK") }.onFailure(error::addSuppressed)
        throw error
    }
}
