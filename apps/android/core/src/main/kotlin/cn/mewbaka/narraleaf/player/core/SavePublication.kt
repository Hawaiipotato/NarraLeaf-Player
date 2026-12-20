package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.driver.bundled.SQLITE_OPEN_NOFOLLOW
import androidx.sqlite.driver.bundled.SQLITE_OPEN_READONLY
import java.io.File
import java.nio.channels.FileChannel
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardOpenOption.WRITE
import java.util.UUID
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal class NameOccupied : Exception()

/** Use the owner lock for journal transitions and the export lock for detached cache checks. */
internal class SavePublication(
    private val game: String,
    private val main: File,
    private val coordinator: SaveCoordinator,
    private val driver: BundledSQLiteDriver,
    private val messages: Translator,
) {
    private val root = main.absoluteFile.parentFile!!
    private val platform = coordinator.platform

    private fun fail(key: String, op: Operation? = null, cause: Exception? = null): Nothing =
        throw SaveStoreException(
            when (key) {
                "noPermission" -> SaveStoreErrorCode.PERMISSION
                "saveUnsupported" -> SaveStoreErrorCode.UNSUPPORTED
                else -> SaveStoreErrorCode.CONFLICT
            },
            messages.t("errors.$key", mapOf("path" to op?.let { "${it.destination} (${it.work.name})" }, "id" to op?.id)), cause,
        )

    fun seal(file: File): Seal {
        if (hasCompanions(file)) fail("saveReadFailed")
        val id = platform.identify(file)
        checkJournalHeader(file, messages)
        val manifest = driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use { db ->
            readView(db) {
                val result = inspectSave(db, game, manifest = true)
                requireComplete(result, messages)
                checkNotNull(result.digest).hex()
            }
        }
        val bytes = platform.readOnly(file, id).use { it.digest() }
        if (platform.identify(file) != id || hasCompanions(file)) fail("saveReadFailed")
        return Seal(id, bytes, manifest)
    }

    private fun current(op: Operation): String = try {
        checkParents(op)
        when {
            hasCompanions(op.target) -> "unknown"
            entry(op.target) == null -> "absent"
            seal(op.target) == op.published -> "matches"
            else -> "changed"
        }
    } catch (_: Exception) {
        "unknown"
    }

    fun matchesReceipt(op: Operation) = current(op) == "matches"

    fun receipt(op: Operation, id: String): JsonObject = buildJsonObject {
        put("operationId", id)
        put("phase", op.phase.name)
        put("current", current(op))
        op.refusal?.let { put("refusal", it.name) }
    }

    /** Surface partial observations independently for the candidate, main and linked backup. */
    fun details(op: Operation): JsonObject = buildJsonObject {
        put("gameId", op.game)
        put("operationId", op.id)
        op.requestId?.let { put("requestId", it) }
        put("purpose", op.purpose.name)
        put("phase", op.phase.name)
        op.related?.let { put("related", it) }
        op.recoveredFrom?.let { put("recoveredFrom", it.name) }
        op.refusal?.let { put("refusal", it.name) }
        put("cleanupPending", op.cleanupPending)
        put("target", observation(op, op.target, op.published ?: op.original))
        put("work", observation(op, op.work, op.sealed))
    }

    private fun observation(op: Operation, file: File, expected: Seal?): JsonObject = buildJsonObject {
        put("path", file.path)
        try {
            checkParents(op)
            if (hasCompanions(file)) {
                put("state", "companions")
            } else if (entry(file) == null) {
                put("state", "absent")
            } else {
                val id = platform.identify(file)
                checkJournalHeader(file, messages)
                val result = driver.open(sqlitePath(file), SQLITE_OPEN_READONLY or SQLITE_OPEN_NOFOLLOW).use { db ->
                    readView(db) { inspectSave(db, game, manifest = true) }
                }
                val bytes = platform.readOnly(file, id).use { it.digest() }
                checkParents(op)
                check(platform.identify(file) == id && !hasCompanions(file))
                put("evidence", result.evidence)
                put("state", when {
                    result.issues.isNotEmpty() -> "incomplete"
                    expected == null -> "unconfirmed"
                    expected == Seal(id, bytes, checkNotNull(result.digest).hex()) -> "matches"
                    else -> "changed"
                })
            }
        } catch (_: Exception) {
            put("state", "unknown")
        }
    }

    private fun checkParents(op: Operation) {
        val parent = op.target.parentFile!!
        if (op.root != platform.identify(root, true) || op.parent != platform.identify(parent, true) ||
            op.work.parentFile != parent || op.temporary != temporaryName(op.purpose, op.id)
        ) fail("saveChanged", op)
    }

    private fun temporaryName(purpose: Purpose, id: String) = ".save-${purpose.name.lowercase()}-$id.tmp"

    // Budget the output and rollback or staging space, leaving room for metadata and receipts.
    fun checkSpace(directory: File, bytes: Long) {
        val available = platform.availableBytes(directory)
        val overhead = 1024L * 1024
        val needed = bytes.coerceIn(0, (Long.MAX_VALUE - overhead) / 2) * 2 + overhead
        if (available < needed) throw SaveStoreException(
            SaveStoreErrorCode.IO,
            messages.t("errors.saveSpace", mapOf("needed" to needed, "available" to available, "path" to directory.path)),
        )
    }

    fun begin(
        journal: Journal, purpose: Purpose, target: File, original: Seal? = null,
        source: Seal? = null, related: String? = null, requestId: String? = null, installation: String? = null,
    ): Operation {
        val parent = target.absoluteFile.parentFile!!
        platform.checkDirectory(parent)
        if (original == null && (entry(target) != null || hasCompanions(target))) throw NameOccupied()
        if (source != null) checkSpace(parent, main.length())
        repeat(3) {
            val id = UUID.randomUUID().toString()
            val op = Operation(
                id, coordinator.owner, game, purpose, platform.identify(root, true), platform.identify(parent, true),
                target.absolutePath, temporaryName(purpose, id), journal.generation(game), original, source, related,
                requestId = requestId,
                installation = installation,
                snapshotAt = if (purpose == Purpose.EXPORT) IsoTime.now() else null,
            )
            if (hasCompanions(op.work)) return@repeat
            journal.record(op)
            checkParents(op)
            try {
                platform.createExclusive(op.work)
            } catch (_: FileAlreadyExistsException) {
                journal.record(op.copy(phase = Phase.ABORTED, requestId = null))
                return@repeat
            }
            val created = platform.identify(op.work)
            platform.syncDirectory(parent)
            return op.copy(phase = Phase.WRITING, created = created).also {
                journal.record(it)
                checkWork(it)
            }
        }
        fail("saveChooseNew")
    }

    fun checkWork(op: Operation) {
        checkParents(op)
        if (op.created?.sameObject(platform.identify(op.work)) != true || hasCompanions(op.work)) fail("saveChanged", op)
    }

    private fun sync(file: File) = FileChannel.open(file.toPath(), WRITE, NOFOLLOW_LINKS).use { it.force(true) }

    fun verify(journal: Journal, op: Operation, expected: String): Operation =
        verifyWork(op, expected).also { journal.record(it) }

    fun verifyWork(op: Operation, expected: String): Operation {
        checkWork(op)
        sync(op.work)
        val sealed = seal(op.work)
        checkWork(op)
        if (sealed.manifest != expected) fail("saveChanged", op)
        return op.copy(phase = Phase.VERIFIED, sealed = sealed)
    }

    // Only an unconsumed copy can be discarded. Never discard potential first progress.
    fun abandonCopy(journal: Journal, op: Operation) {
        if (op.purpose == Purpose.FIRST || journal.records(game).singleOrNull { it.id == op.id } != op) return
        if (op.phase != Phase.VERIFIED && op.phase != Phase.WRITING) return
        journal.checkLock()
        checkWork(op)
        if (op.sealed != null) {
            if (seal(op.work) != op.sealed) return
        } else {
            val expected = op.selectionBytes ?: return
            if (platform.readOnly(op.work, platform.identify(op.work)).use { it.digest() } != expected) return
        }
        journal.checkLock()
        checkWork(op)
        Files.delete(op.work.toPath())
        platform.syncDirectory(op.work.parentFile!!)
        journal.record(op.copy(phase = Phase.ABORTED))
    }

    fun publish(journal: Journal, op: Operation, authorize: () -> Unit = {}): Operation {
        check(op.purpose != Purpose.EXPORT)
        return switch(journal, op, temporaryExport = false, authorize)
    }

    fun switchExport(journal: Journal, work: Operation, verified: Operation, delivery: Boolean, authorize: () -> Unit): Operation {
        check(work.purpose == Purpose.EXPORT && work.phase == Phase.WRITING)
        check(journal.records(game).single { it.id == work.id } == work)
        check(verified == work.copy(phase = Phase.VERIFIED, sealed = verified.sealed))
        journal.record(verified)
        return switch(journal, verified, delivery, authorize)
    }

    private fun switch(journal: Journal, op: Operation, temporaryExport: Boolean, authorize: () -> Unit): Operation {
        check(op.phase == Phase.VERIFIED && op.owner == coordinator.owner && op.sealed != null)
        check(journal.records(game).single { it.id == op.id } == op)
        if (op.original == null && (entry(op.target) != null || hasCompanions(op.target))) {
            journal.record(op.copy(phase = Phase.RETAINED, refused = true))
            throw NameOccupied()
        }
        checkWork(op)
        if (op.purpose != Purpose.EXPORT && seal(op.work) != op.sealed) fail("saveChanged", op)
        if (op.purpose != Purpose.EXPORT && journal.generation(game) != op.generation) fail("saveChanged", op)
        authorize()
        if (op.purpose == Purpose.FIRST || op.purpose == Purpose.IMPORT) journal.advance(game)
        var current = op.copy(phase = Phase.PREPARED, cleanupPending = temporaryExport)
        journal.record(current)
        var attempted = false
        var switched = false
        try {
            checkWork(current)
            if (op.sealed.identity != platform.identify(op.work) || hasCompanions(op.target)) fail("saveChanged", op)
            journal.checkLock()
            attempted = true
            val result = platform.publish(op.work, op.sealed.identity, op.target, op.original?.identity)
            when (result) {
                Publication.OCCUPIED, Publication.PERMISSION, Publication.UNSUPPORTED, Publication.REJECTED -> {
                    journal.record(op.copy(phase = Phase.RETAINED, refused = true, refusal = result))
                    if (result == Publication.PERMISSION) fail("noPermission", op)
                    if (result == Publication.OCCUPIED) throw NameOccupied()
                    fail(if (result == Publication.UNSUPPORTED) "saveUnsupported" else "saveChanged", op)
                }
                Publication.UNKNOWN -> {
                    try {
                        journal.record(current.copy(phase = Phase.UNKNOWN))
                    } catch (error: Exception) {
                        fail("saveUnknown", op, error)
                    }
                    fail("saveUnknown", op)
                }
                Publication.SWITCHED, Publication.DIRECTORY_SYNCED -> {
                    switched = true
                    current = current.copy(phase = if (result == Publication.SWITCHED) Phase.SWITCHED else Phase.SYNCED)
                    journal.record(current)
                    if (result == Publication.SWITCHED) fail("saveSwitched", op)
                    if (op.purpose == Purpose.EXPORT) return current
                    return finish(journal, current)
                }
            }
        } catch (e: NameOccupied) {
            throw e
        } catch (e: Exception) {
            if (switched) fail("saveSwitched", op, e)
            if (!attempted || e is SaveStoreException) throw e
            fail("saveUnknown", op, e)
        }
    }

    private fun finish(journal: Journal, op: Operation): Operation {
        checkParents(op)
        val expected = checkNotNull(op.sealed)
        if (entry(op.work) != null || hasCompanions(op.work) || hasCompanions(op.target) ||
            !platform.identify(op.target).sameObject(expected.identity)
        ) fail("saveChanged", op)
        if (op.phase != Phase.SYNCED) {
            if (!matchesPublished(op)) fail("saveChanged", op)
            sync(op.target)
            platform.syncDirectory(op.target.parentFile!!)
            journal.record(op.copy(phase = Phase.SYNCED))
        }
        return complete(journal, op, seal(op.target))
    }

    fun finishExport(op: Operation, checkLease: () -> Unit): Operation {
        check(op.purpose == Purpose.EXPORT && op.phase == Phase.SYNCED)
        try {
            checkLease()
            checkParents(op)
            val actual = seal(op.target)
            return coordinator.exclusive { journal ->
                checkLease()
                check(journal.records(game).single { it.id == op.id } == op)
                checkParents(op)
                if (entry(op.work) != null || hasCompanions(op.work)) fail("saveChanged", op)
                complete(journal, op, actual)
            }
        } catch (error: Exception) {
            fail("saveSwitched", op, error)
        }
    }

    private fun complete(journal: Journal, op: Operation, actual: Seal): Operation {
        val expected = checkNotNull(op.sealed)
        if (!actual.identity.sameObject(expected.identity) || actual.bytes != expected.bytes ||
            actual.manifest != expected.manifest || (op.published != null && actual != op.published)
        ) fail("saveChanged", op)
        val checked = op.copy(phase = Phase.CHECKED, published = actual)
        journal.record(checked)
        checkParents(checked)
        if (platform.identify(op.target) != actual.identity || hasCompanions(op.target)) fail("saveChanged", op)
        return checked.copy(phase = Phase.COMPLETE).also { journal.record(it) }
    }

    private fun matchesPublished(op: Operation): Boolean {
        val actual = seal(op.target)
        val expected = checkNotNull(op.sealed)
        return expected.identity.sameObject(actual.identity) && expected.bytes == actual.bytes && expected.manifest == actual.manifest
    }

    // INTENT precedes exclusive creation. The owner lock spans the entire first write, so a
    // later holder can close this exact registration only while both file groups are absent.
    private fun retireEmptyFirst(journal: Journal, op: Operation, records: List<Operation>): Boolean {
        if (op.phase != Phase.INTENT || op.purpose != Purpose.FIRST) return false
        journal.checkLock()
        checkParents(op)
        val expected = Operation(
            op.id, op.owner, game, Purpose.FIRST, op.root, op.root, main.absolutePath,
            temporaryName(Purpose.FIRST, op.id), journal.generation(game), null, null, null, requestId = op.requestId,
            installation = op.installation,
        )
        if (op != expected || op.requestId?.let { !validOperationId(it) } == true || !GameId.isValid(game) || main.name != SaveStore.fileNameFor(game) ||
            listOf(op.id, op.owner).any { runCatching { UUID.fromString(it).toString() }.getOrNull() != it } ||
            records.any { it.pending && it.id != op.id && it.purpose != Purpose.EXPORT } ||
            entry(main) != null || hasCompanions(main) || entry(op.work) != null || hasCompanions(op.work)
        ) return false
        val files = root.listFiles() ?: fail("saveReadFailed")
        if (files.any {
                it.name.startsWith("${main.name}.old-") || it.name.startsWith(".import-") ||
                    it.name.startsWith(".save-") && !journal.registered(it.name.substringBefore(".tmp") + ".tmp")
            }
        ) return false
        checkParents(op)
        journal.record(op.copy(phase = Phase.ABORTED, recoveredFrom = Phase.INTENT))
        return true
    }

    /** Recovery only completes verification. An old record can never invoke publish. */
    fun reconcile(journal: Journal, purpose: Purpose? = null, writing: Boolean = false, destination: File? = null) {
        val records = journal.records(game)
        for (op in records.filter { it.pending }) {
            if (purpose == null && op.purpose !in setOf(Purpose.FIRST, Purpose.IMPORT)) continue
            if (purpose != null && op.purpose != purpose) continue
            if (destination != null && op.target != destination.absoluteFile) continue
            if (retireEmptyFirst(journal, op, records)) continue
            if (op.phase == Phase.RETAINED) {
                if (op.purpose == Purpose.BACKUP && op.refused) continue
                if (op.purpose == Purpose.IMPORT && op.original != null && entry(main) != null &&
                    (op.refused || op.recoveredFrom != null)
                ) {
                    checkParents(op)
                    seal(main)
                    continue
                }
            }
            val known = op.phase in setOf(Phase.SWITCHED, Phase.SYNCED, Phase.CHECKED)
            if (!known && op.phase !in setOf(Phase.PREPARED, Phase.UNKNOWN)) {
                if (op.purpose == Purpose.IMPORT && op.original != null && entry(main) != null &&
                    op.target == main.absoluteFile && seal(main) == op.original
                ) {
                    checkParents(op)
                    // The old save is intact. Invalidate an interrupted handoff, keeping the candidate.
                    if (op.sealed != null && seal(op.work) == op.sealed) {
                        if (op.phase != Phase.RETAINED) {
                            journal.record(op.copy(phase = Phase.RETAINED, recoveredFrom = op.phase))
                            if (writing) fail("saveRetained", op)
                        }
                        continue
                    }
                    if (!writing) continue
                }
                fail("saveRetained", op)
            }
            try {
                checkParents(op)
                if (op.purpose in setOf(Purpose.FIRST, Purpose.IMPORT) &&
                    (op.target != main.absoluteFile || journal.generation(game) != op.generation + 1)
                ) fail("saveChanged", op)
                if (!known && entry(op.work) != null && op.sealed == seal(op.work) &&
                    (if (op.original == null) entry(op.target) == null && !hasCompanions(op.target) else seal(op.target) == op.original)
                ) {
                    journal.record(op.copy(phase = Phase.RETAINED, recoveredFrom = op.phase))
                    fail("saveRetained", op)
                }
                finish(journal, op.copy(recoveredFrom = op.recoveredFrom ?: op.phase))
            } catch (e: Exception) {
                if (journal.records(game).any { it.id == op.id && it.phase == Phase.RETAINED }) throw e
                fail(if (known) "saveSwitched" else "saveUnknown", op, e)
            }
            if (writing) fail("saveRecovered", op)
        }
        if (purpose == null) {
            val registered = records.filter { it.pending }.map { it.temporary }.toSet()
            val files = root.listFiles() ?: fail("saveReadFailed")
            if (files.any { it.name.startsWith(".save-") && it.name.substringBefore(".tmp") + ".tmp" !in registered &&
                    it.name.contains(".tmp") && !journal.registered(it.name.substringBefore(".tmp") + ".tmp") }
            ) fail("saveJournal")
        }
    }

    fun handoff(op: Operation, checkLease: () -> Unit): java.io.FileInputStream {
        check(op.phase == Phase.COMPLETE && op.owner == coordinator.owner && op.purpose == Purpose.EXPORT)
        val expected = checkNotNull(op.published)
        checkParents(op)
        val input = platform.readOnly(op.target, expected.identity)
        try {
            if (input.digest() != expected.bytes || platform.identify(op.target) != expected.identity || hasCompanions(op.target)) {
                fail("saveChanged", op)
            }
            input.channel.position(0)
            checkParents(op)
            coordinator.exclusive { journal ->
                checkLease()
                check(journal.records(game).single { it.id == op.id } == op)
                journal.checkLock()
            }
            return input
        } catch (error: Throwable) {
            input.close()
            throw error
        }
    }

    fun release(op: Operation, received: Boolean, checkLease: () -> Unit) {
        val receipt = op.copy(delivered = received, cleanupPending = true)
        coordinator.exclusive { journal ->
            checkLease()
            if (op.owner != coordinator.owner || op.purpose != Purpose.EXPORT || op.phase != Phase.COMPLETE ||
                journal.records(game).singleOrNull { it.id == op.id } != op
            ) fail("saveRetained", op)
            journal.record(receipt)
        }
        checkParents(op)
        if (entry(op.target) == null || seal(op.target) != op.published) fail("saveRetained", op)
        coordinator.exclusive { journal ->
            checkLease()
            checkParents(op)
            if (journal.records(game).singleOrNull { it.id == op.id } != receipt ||
                platform.identify(op.target) != op.published.identity || hasCompanions(op.target)
            ) fail("saveRetained", op)
            journal.checkLock()
            Files.delete(op.target.toPath())
            platform.syncDirectory(op.target.parentFile!!)
            journal.record(receipt.copy(cleanupPending = false))
        }
    }
}
