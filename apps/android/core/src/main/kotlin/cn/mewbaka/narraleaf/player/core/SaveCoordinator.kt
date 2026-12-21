package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.driver.bundled.SQLITE_OPEN_CREATE
import androidx.sqlite.driver.bundled.SQLITE_OPEN_NOFOLLOW
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READONLY
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READWRITE
import androidx.sqlite.execSQL
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.nio.channels.FileChannel
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardOpenOption.READ
import java.nio.file.StandardOpenOption.WRITE
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** The app supplies filesystem identity, private directory boundaries and the atomic primitive. */
interface SavePlatform {
    val stateDirectory: File
    fun checkDirectory(directory: File)
    fun createExclusive(file: File)
    fun notifyUser(message: String) {}
    fun availableBytes(directory: File): Long = directory.usableSpace
    fun identify(file: File, directory: Boolean = false): FileIdentity
    fun syncDirectory(directory: File)
    fun readOnly(file: File, expected: FileIdentity): FileInputStream
    fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?): Publication
}

enum class Publication { PERMISSION, OCCUPIED, UNSUPPORTED, REJECTED, UNKNOWN, SWITCHED, DIRECTORY_SYNCED }

@Serializable
data class FileIdentity(val device: Long, val inode: Long, val version: String)

@Serializable
internal data class Seal(val identity: FileIdentity, val bytes: String, val manifest: String)

private val operationIdPattern = Regex("[A-Za-z0-9_.-]{1,128}")
internal fun validOperationId(value: String) = operationIdPattern.matches(value)

internal enum class Purpose { FIRST, IMPORT, EXPORT, BACKUP }
internal enum class Phase { INTENT, WRITING, VERIFIED, PREPARED, UNKNOWN, SWITCHED, SYNCED, CHECKED, COMPLETE, RETAINED, ABORTED }

@Serializable
internal data class Operation(
    val id: String,
    val owner: String,
    val game: String,
    val purpose: Purpose,
    val root: FileIdentity,
    val parent: FileIdentity,
    val destination: String,
    val temporary: String,
    val generation: Long,
    val original: Seal?,
    val source: Seal?,
    val related: String?,
    val snapshotAt: String? = null,
    val phase: Phase = Phase.INTENT,
    val created: FileIdentity? = null,
    val sealed: Seal? = null,
    val published: Seal? = null,
    val recoveredFrom: Phase? = null,
    val delivered: Boolean = false,
    val cleanupPending: Boolean = false,
    val refused: Boolean = false,
    val selection: FileIdentity? = null,
    val selectionBytes: String? = null,
    val requestId: String? = null,
    val refusal: Publication? = null,
    val installation: String? = null,
) {
    val target get() = File(destination)
    val work get() = File(target.parentFile, temporary)
    val pending get() = phase !in setOf(Phase.COMPLETE, Phase.ABORTED)
}

internal fun FileIdentity.sameObject(other: FileIdentity) = device == other.device && inode == other.inode
internal fun ByteArray.hex() = joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
internal fun InputStream.digest(): String {
    val hash = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(65536)
    while (true) {
        val count = read(buffer)
        if (count < 0) return hash.digest().hex()
        hash.update(buffer, 0, count)
    }
}

/**
 * A single private namespace covers saves, backups, exports and their connections. Keep the
 * OS lock on a stable sibling of the ledger. Serializing opens in this process matters on
 * systems where closing another descriptor on the lock inode releases process locks.
 */
internal class SaveCoordinator(
    val platform: SavePlatform,
    private val driver: BundledSQLiteDriver,
    private val messages: Translator,
) {
    private val state = platform.stateDirectory
    private val lockFile = File(state, "owner.lock")
    private val ledger = File(state, "operations.db")
    val owner = UUID.randomUUID().toString()

    private companion object {
        val queue = ReentrantLock(true)
        val exports = ReentrantLock(true)
    }

    // Lock order is exports, then owner. Recovery holding owner only tries exports once.
    // Keep a distinct inode open through validation, delivery and cleanup across processes.
    fun <T : Any> withExports(wait: Boolean, action: (check: () -> Unit) -> T): T? {
        val path = File(state, "exports.lock")
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        try {
            if (exports.isHeldByCurrentThread || !exports.tryLock(if (wait) 5L else 0L, TimeUnit.SECONDS)) return null
            try {
                platform.checkDirectory(state)
                val directory = platform.identify(state, true)
                if (entry(path) == null) {
                    try {
                        platform.createExclusive(path)
                    } catch (_: java.nio.file.FileAlreadyExistsException) {
                        // Join the other process on the same stable file.
                    }
                }
                val id = platform.identify(path)
                return FileChannel.open(path.toPath(), READ, WRITE, NOFOLLOW_LINKS).use { channel ->
                    var lock = channel.tryLock()
                    while (lock == null) {
                        if (!wait || System.nanoTime() >= deadline) return null
                        Thread.sleep(25)
                        lock = channel.tryLock()
                    }
                    lock.use { held ->
                        fun verify() {
                            check(held.isValid && platform.identify(state, true) == directory &&
                                platform.identify(path).sameObject(id))
                        }
                        verify()
                        action(::verify)
                    }
                }
            } finally {
                exports.unlock()
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            busy()
        }
    }

    private fun busy(): Nothing = throw SaveStoreException(SaveStoreErrorCode.BUSY, messages.t("errors.saveBusy"))

    // A queued writer may have seen a vacancy before another instance committed its first key.
    // This observation can only veto an overwrite. All authority comes from the locked reread.
    fun <T> mutation(file: File, action: (Journal, Boolean) -> T): T {
        val observedMissing = try {
            entry(file) == null
        } catch (error: Exception) {
            throw storeError(error, messages)
        }
        return exclusive { action(it, observedMissing) }
    }

    fun <T> exclusive(action: (Journal) -> T): T = locked { channel, checkLock ->
        openJournal(channel, readOnly = false, checkLock).use(action)
    }

    // Install and remove share the owner lock without depending on a usable save database.
    fun <T> changeInstallation(action: () -> T): T = locked { _, _ -> action() }

    fun <T> inspect(empty: () -> T, action: (Journal) -> T): T = locked(empty) { channel, checkLock ->
        if (entry(ledger) == null) {
            check(channel.size() == 0L && !hasCompanions(ledger))
            return@locked empty()
        }
        openJournal(channel, readOnly = true, checkLock).use { journal ->
            val result = action(journal)
            journal.checkLock()
            result
        }
    }

    private fun <T> locked(
        empty: (() -> T)? = null,
        action: (FileChannel, () -> Unit) -> T,
    ): T {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        try {
            if (queue.isHeldByCurrentThread || !queue.tryLock(5, TimeUnit.SECONDS)) busy()
            try {
                if (empty == null) {
                    platform.checkDirectory(state)
                } else if (entry(state) == null) return empty()
                val stateId = platform.identify(state, true)
                if (entry(lockFile) == null) {
                    if (empty != null && entry(ledger) == null && !hasCompanions(ledger)) return empty()
                    if ((empty != null || entry(ledger) != null) && entry(lockFile) == null) {
                        throw SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveJournal"))
                    }
                    try {
                        if (empty == null) platform.createExclusive(lockFile)
                    } catch (_: java.nio.file.FileAlreadyExistsException) {
                        // Another process initialized the namespace. Join its lock below.
                    }
                }
                val lockId = platform.identify(lockFile)
                return FileChannel.open(lockFile.toPath(), READ, WRITE, NOFOLLOW_LINKS).use { channel ->
                    var lock = channel.tryLock()
                    while (lock == null) {
                        if (System.nanoTime() >= deadline) busy()
                        Thread.sleep(25)
                        lock = channel.tryLock()
                    }
                    lock.use { held ->
                        fun checkLock() {
                            check(held.isValid && platform.identify(state, true) == stateId &&
                                platform.identify(lockFile).sameObject(lockId))
                        }
                        checkLock()
                        action(channel, ::checkLock)
                    }
                }
            } finally {
                queue.unlock()
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            busy()
        } catch (e: Exception) {
            throw storeError(e, messages)
        }
    }

    private fun openJournal(channel: FileChannel, readOnly: Boolean, checkLock: () -> Unit): Journal = try {
        val fresh = entry(ledger) == null
        val marker = java.nio.ByteBuffer.allocate(16)
        if (fresh) check(!readOnly && channel.size() == 0L && !hasCompanions(ledger)) else {
            val existing = platform.identify(ledger)
            check(channel.size() == 16L && channel.read(marker) == 16)
            check(marker.getLong(0) == existing.device && marker.getLong(8) == existing.inode)
        }
        if (!fresh) {
            check(entry(File(ledger.path + "-wal")) == null && entry(File(ledger.path + "-shm")) == null)
            val rollback = File(ledger.path + "-journal")
            if (entry(rollback) != null) platform.identify(rollback)
            checkJournalHeader(ledger, messages)
        }
        val flags = SQLITE_OPEN_NOFOLLOW or when {
            readOnly -> SQLITE_OPEN_READONLY
            fresh -> SQLITE_OPEN_READWRITE or SQLITE_OPEN_CREATE
            else -> SQLITE_OPEN_READWRITE
        }
        val db = driver.open(sqlitePath(ledger), flags)
        try {
            val id = platform.identify(ledger)
            db.execSQL("PRAGMA synchronous = EXTRA")
            check(pragmaLong(db, "synchronous") == 3L)
            db.prepare("PRAGMA journal_mode").use { check(it.step() && it.getText(0) == "delete") }
            if (fresh) {
                transaction(db) {
                    db.execSQL("CREATE TABLE operations(id TEXT PRIMARY KEY, game TEXT, data TEXT NOT NULL, completed INTEGER)")
                    db.execSQL("CREATE TABLE generations(game TEXT PRIMARY KEY, revision INTEGER NOT NULL)")
                    WriteRequests.create(db)
                }
            }
            val version = pragmaLong(db, "user_version")
            check(version == 1L || version == 2L || version == 3L)
            if (version < 3L && !readOnly) {
                checkLock()
                transaction(db) { WriteRequests.migrate(db, version) }
                platform.syncDirectory(state)
                checkLock()
            }
            if (fresh) {
                platform.syncDirectory(state)
                marker.putLong(0, id.device).putLong(8, id.inode)
                check(channel.write(marker) == 16)
                channel.force(true)
                platform.syncDirectory(state)
            }
            Journal(db, platform, messages) {
                checkLock()
                check(platform.identify(ledger).sameObject(id))
            }
        } catch (e: Throwable) {
            db.close()
            throw e
        }
    } catch (e: Exception) {
        throw journalError(e, messages)
    }
}

internal class Journal(
    private val db: SQLiteConnection,
    private val platform: SavePlatform,
    private val messages: Translator,
    val checkLock: () -> Unit,
) : AutoCloseable {
    override fun close() = db.close()

    val requests = WriteRequests(db)

    fun register(game: String, id: String, installation: String, target: WriteTarget?) = persist {
        requests.register(game, id, installation, target)
    }

    fun acknowledge(game: String, id: String, installation: String) = persist {
        requests.acknowledge(game, id, installation)
    }

    fun pendingGames(): List<String> = buildList {
        db.prepare("SELECT DISTINCT game FROM operations WHERE completed IS NULL").use {
            while (it.step()) add(it.getText(0))
        }
    }

    fun records(game: String): List<Operation> = buildList {
        db.prepare("SELECT id, data FROM operations WHERE game=?").use { stmt ->
            stmt.bindText(1, game)
            while (stmt.step()) {
                val op = Json.decodeFromString<Operation>(stmt.getText(1))
                check(op.game == game && op.id == stmt.getText(0))
                add(op)
            }
        }
    }

    fun firstWrite(game: String, operationId: String, installation: String): Operation? {
        val request = requests.find(game, installation, operationId)
        val known = requests.known(game, operationId)
        val matches = records(game).filter {
            it.purpose == Purpose.FIRST && (it.requestId == operationId || it.id == operationId) &&
                (it.installation == installation || (it.installation == null && (request != null || !known)))
        }
        check(matches.size <= 1)
        return matches.singleOrNull()
    }

    fun registered(name: String): Boolean = db.prepare("SELECT data FROM operations WHERE completed IS NULL").use {
        while (it.step()) {
            val op = Json.decodeFromString<Operation>(it.getText(0))
            if (op.pending && op.temporary == name) return true
        }
        false
    }

    fun generation(game: String): Long = db.prepare("SELECT revision FROM generations WHERE game=?").use {
        it.bindText(1, game)
        if (it.step()) it.getLong(0) else 0L
    }

    fun finishWriter(game: String) = persist { requests.setWriter(game, null) }

    // Reserve before in-place commits. Gaps after rollback safely invalidate prior observations.
    fun advance(game: String, writer: String? = null) = persist {
        requests.setWriter(game, writer)
        db.prepare("INSERT INTO generations VALUES (?,1) ON CONFLICT(game) DO UPDATE SET revision=revision+1").use {
            it.bindText(1, game)
            it.step()
        }
    }

    fun record(op: Operation) = persist {
        val now = System.currentTimeMillis()
        if (op.phase == Phase.INTENT) {
            // First receipts can be queried by client ID or publication UUID.
            // Backup receipts remain available while the import awaits review.
            db.execSQL("""
                DELETE FROM operations WHERE completed < ${now - TimeUnit.DAYS.toMillis(7)}
                AND json_extract(data, '$.purpose') <> 'FIRST'
                AND game NOT IN (SELECT game FROM operations WHERE completed IS NULL)
            """.trimIndent())
        }
        db.prepare("INSERT OR REPLACE INTO operations VALUES (?,?,?,?)").use {
            it.bindText(1, op.id)
            it.bindText(2, op.game)
            it.bindText(3, Json.encodeToString(op))
            if (op.pending || op.cleanupPending) it.bindNull(4) else it.bindLong(4, now)
            it.step()
        }
    }

    private fun persist(write: () -> Unit) {
        try {
            checkLock()
            transaction(db, write)
            platform.syncDirectory(platform.stateDirectory)
            checkLock()
        } catch (e: Exception) {
            throw journalError(e, messages)
        }
    }
}

private fun journalError(error: Exception, messages: Translator): SaveStoreException {
    val mapped = storeError(error, messages)
    return when (mapped.code) {
        SaveStoreErrorCode.BUSY, SaveStoreErrorCode.PERMISSION -> mapped
        else -> SaveStoreException(SaveStoreErrorCode.IO, messages.t("errors.saveJournal"), error)
    }
}
