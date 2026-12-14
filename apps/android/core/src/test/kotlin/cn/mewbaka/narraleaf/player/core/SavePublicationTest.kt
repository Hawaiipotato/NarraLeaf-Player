package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir

class SavePublicationTest {
    @TempDir lateinit var root: File
    private val driver = BundledSQLiteDriver()
    private val messages = Translator { key, _ -> key }
    private val game = "@narraleaf/fixture"
    private val directory get() = File(root, "saves")
    private val cache get() = File(root, "exports/save.nlsave")
    private val selected get() = File(root, "selected.db")
    private var calls = 0
    private var before: (File, File) -> Publication? = { _, _ -> null }
    private var after: (File) -> Publication = { Publication.DIRECTORY_SYNCED }
    private val platform by lazy {
        object : JvmSavePlatform(root) {
            override fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?): Publication {
                calls++
                assertEquals(target.parent, temporary.parent)
                assertTrue(temporary.name.startsWith(".save-") && temporary.name.endsWith(".tmp"))
                assertFalse(hasCompanions(temporary))
                SaveFiles.validate(temporary, game, driver, messages)
                before(temporary, target)?.let { return it }
                val result = super.publish(temporary, sealed, target, original)
                return if (result == Publication.DIRECTORY_SYNCED) after(target) else result
            }
        }
    }
    private fun registry(storage: SavePlatform = platform) = SaveStoreRegistry(directory, "test", driver, messages, storage)
    private fun operations() = SaveCoordinator(platform, driver, messages).exclusive { it.records(game) }
    private fun fixture(): SaveStore = registry().get(game).also {
        it.setPersistence("key", JsonPrimitive(1))
        it.exportTo(selected)
        it.setPersistence("key", JsonPrimitive(2))
        calls = 0
    }

    @Test fun `persistence alone is backed up and switched once with bound receipts`() {
        val store = fixture()
        store.importFrom(selected)
        assertEquals(2, calls)
        val all = operations()
        val backup = all.single { it.purpose == Purpose.BACKUP }
        val replacement = all.single { it.purpose == Purpose.IMPORT }
        assertTrue(all.all { it.phase == Phase.COMPLETE })
        assertEquals(backup.id, replacement.related)
        assertEquals(replacement.id, backup.related)
        assertEquals(backup.source, replacement.original)
        assertEquals(replacement.original!!.manifest, backup.published!!.manifest)
        assertEquals(backup.generation, replacement.generation)
        assertEquals(backup.target, registry().backupsFor(game).single())
        assertEquals(JsonPrimitive(1), registry().get(game).getPersistence("key"))
        store.importFrom(backup.target)
        assertEquals(JsonPrimitive(2), store.getPersistence("key"))
    }

    @Test fun `lost response after publication only completes verification on restart`() {
        after = { Publication.UNKNOWN }
        val store = registry().get(game)
        val error = assertThrows<SaveStoreException> { store.setPersistence("key", JsonPrimitive(1)) }
        assertEquals("errors.saveUnknown", error.message)
        assertEquals(Phase.UNKNOWN, operations().single().phase)
        val restarted = registry(JvmSavePlatform(root)).get(game)
        assertThrows<SaveStoreException> { restarted.setPersistence("key", JsonPrimitive(2)) }
        assertEquals(JsonPrimitive(1), restarted.getPersistence("key"))
        assertEquals(Phase.UNKNOWN, operations().single().recoveredFrom)
        assertEquals(1, calls)
    }

    @Test fun `unpublished unknown preserves the sealed first write across repeated starts`() {
        before = { _, _ -> Publication.UNKNOWN }
        val store = registry().get(game)
        assertThrows<SaveStoreException> { store.setPersistence("key", JsonPrimitive(3)) }
        repeat(2) { assertThrows<SaveStoreException> { registry().get(game).open() } }
        val retained = operations().single()
        assertEquals(Phase.RETAINED, retained.phase)
        assertTrue(retained.work.isFile)
        assertFalse(store.file.exists())
        assertEquals(1, calls)
    }

    @Test fun `existing name at the final call preserves both files`() {
        before = { _, target -> target.writeText("occupied"); null }
        val store = registry().get(game)
        assertThrows<SaveStoreException> { store.setPersistence("key", JsonPrimitive(1)) }
        assertEquals("occupied", store.file.readText())
        assertTrue(operations().single().work.isFile)
        assertEquals(1, calls)
    }

    @Test fun `unsupported publication reports refusal and preserves first progress`() {
        before = { _, _ -> Publication.UNSUPPORTED }
        val failure = assertThrows<SaveStoreException> { registry().get(game).open() }
        assertEquals("errors.saveUnsupported", failure.message)
        val op = operations().single()
        assertFalse(op.target.exists())
        assertTrue(op.work.isFile)
    }

    @Test fun `failure to sync backup blocks import until separately verified`() {
        val store = fixture()
        val bytes = store.file.readBytes()
        after = { Publication.SWITCHED }
        assertEquals("errors.saveSwitched", assertThrows<SaveStoreException> { store.importFrom(selected) }.message)
        assertArrayEquals(bytes, store.file.readBytes())
        assertTrue(registry().backupsFor(game).isEmpty())
        val candidate = operations().single { it.purpose == Purpose.IMPORT }
        assertEquals(Phase.RETAINED, candidate.phase)
        assertArrayEquals(selected.readBytes(), candidate.work.readBytes())
        assertEquals(1, calls)
        after = { Publication.DIRECTORY_SYNCED }
        assertThrows<SaveStoreException> { registry().get(game).importFrom(selected) }
        assertEquals(1, registry().backupsFor(game).size)
        assertEquals(1, calls)
        registry().get(game).importFrom(selected)
        assertEquals(2, registry().backupsFor(game).size)
    }

    @Test fun `same bytes under a different identity cannot complete a switch`() {
        val store = fixture()
        after = { target ->
            if (target == store.file) {
                val previous = File(root, "previous")
                assertTrue(target.renameTo(previous))
                previous.copyTo(target)
            }
            Publication.DIRECTORY_SYNCED
        }
        assertEquals("errors.saveSwitched", assertThrows<SaveStoreException> { store.importFrom(selected) }.message)
        repeat(2) { assertThrows<SaveStoreException> { registry().get(game).getPersistence("key") } }
        assertTrue(operations().single { it.purpose == Purpose.IMPORT }.pending)
        assertEquals(2, calls)
    }

    @Test fun `revoked eligibility or changed selection after backup consumes no switch`() {
        val store = fixture()
        val original = store.file.readBytes()
        assertThrows<SaveStoreException> { store.importFrom(selected) { calls == 0 } }
        assertEquals(1, calls)
        after = { selected.writeText("changed"); Publication.DIRECTORY_SYNCED }
        assertThrows<SaveStoreException> { store.importFrom(selected) }
        assertArrayEquals(original, store.file.readBytes())
        assertEquals(2, calls)
    }

    @Test fun `writes and startup can run during every detached export read and delivery keeps the snapshot`() {
        val live = fixture()
        val reached = List(4) { CountDownLatch(1) }
        val resume = List(4) { CountDownLatch(1) }
        var reads = 0
        val paused = object : JvmSavePlatform(root) {
            override fun readOnly(file: File, expected: FileIdentity): java.io.FileInputStream {
                if (file.name.startsWith(".save-export-") || file == cache) {
                    val stage = reads++
                    reached[stage].countDown()
                    check(resume[stage].await(15, TimeUnit.SECONDS))
                }
                return super.readOnly(file, expected)
            }
        }
        val delivered = File(root, "delivered")
        val pool = Executors.newFixedThreadPool(2)
        try {
            val export = pool.submit {
                registry(paused).get(game).exportTo(cache) { input -> delivered.outputStream().use { input.copyTo(it) } }
            }
            for (stage in reached.indices) {
                assertTrue(reached[stage].await(5, TimeUnit.SECONDS))
                pool.submit {
                    val other = registry()
                    assertTrue(other.recover().isEmpty())
                    assertTrue(other.get(game).recoveryDetails().isEmpty())
                    other.get(game).setPersistence("key", JsonPrimitive(stage + 3))
                }.get(4, TimeUnit.SECONDS)
                resume[stage].countDown()
            }
            export.get(5, TimeUnit.SECONDS)
            assertEquals(4, reads)
            assertFalse(cache.exists())
            assertEquals(JsonPrimitive(6), live.getPersistence("key"))
            live.importFrom(delivered)
            assertEquals(JsonPrimitive(2), live.getPersistence("key"))
        } finally {
            resume.forEach { it.countDown() }
            pool.shutdownNow()
        }
    }

    @Test fun `source replacement or install change during export validation prevents delivery`() {
        val live = fixture()
        for (replace in listOf(true, false)) {
            var eligible = true
            val platform = object : JvmSavePlatform(root) {
                override fun readOnly(file: File, expected: FileIdentity): java.io.FileInputStream {
                    if (file.name.startsWith(".save-export-")) {
                        if (replace) live.importFrom(selected) else eligible = false
                    }
                    return super.readOnly(file, expected)
                }
            }
            val target = File(cache.parentFile, "$replace.nlsave")
            val failure = assertThrows<SaveStoreException> {
                registry(platform).get(game).exportSnapshot(target, { error("unexpected delivery") }) { eligible }
            }
            assertEquals(SaveStoreErrorCode.CONFLICT, failure.code)
            assertFalse(target.exists())
            assertTrue(operations().single { it.target == target }.work.exists())
            assertEquals(JsonPrimitive(1), live.getPersistence("key"))
        }
    }

    @Test fun `provider receives the pinned database and cleanup leaves replacement alone`() {
        val store = fixture()
        val old = File(root, "old")
        store.exportTo(cache) { input ->
            assertTrue(cache.renameTo(old))
            cache.writeText("retained")
            assertArrayEquals(old.readBytes(), input.readBytes())
            store.setPersistence("later", JsonPrimitive(true))
        }
        assertEquals("retained", cache.readText())
        val record = operations().single { it.target == cache }
        assertTrue(record.delivered && record.cleanupPending)
    }

    @Test fun `provider failure closes input and only releases this export`() {
        val store = fixture()
        assertThrows<IOException> { store.exportTo(cache) { throw IOException("provider") } }
        assertFalse(cache.exists())
        assertTrue(selected.exists())
        assertFalse(operations().single { it.target == cache }.delivered)
    }

    @Test fun `unknown cache switch never opens provider or blocks a new selection`() {
        val store = fixture()
        after = { Publication.UNKNOWN }
        assertThrows<SaveStoreException> { store.exportTo(cache) { error("unexpected delivery") } }
        after = { Publication.DIRECTORY_SYNCED }
        store.exportTo(File(root, "exports/another.nlsave")) { assertTrue(it.read() >= 0) }
        assertTrue(cache.isFile)
    }

    @Test fun `two registries drain the first publication before starting another write`() {
        val executor = Executors.newFixedThreadPool(2)
        val entered = CountDownLatch(1)
        val proceed = CountDownLatch(1)
        before = { _, _ -> entered.countDown(); check(proceed.await(4, TimeUnit.SECONDS)); null }
        try {
            val first = executor.submit { registry().get(game).setPersistence("a", JsonPrimitive(1)) }
            assertTrue(entered.await(4, TimeUnit.SECONDS))
            val other = registry(JvmSavePlatform(root)).get(game)
            val next = executor.submit { other.setPersistence("b", JsonPrimitive(2)) }
            proceed.countDown()
            first.get(6, TimeUnit.SECONDS)
            next.get(6, TimeUnit.SECONDS)
            assertEquals(JsonPrimitive(1), other.getPersistence("a"))
            assertEquals(JsonPrimitive(2), other.getPersistence("b"))
            assertEquals(1, calls)
        } finally {
            proceed.countDown()
            executor.shutdownNow()
        }
    }

    @Test fun `missing journal or unregistered work never triggers recreation`() {
        val store = registry().get(game)
        assertEquals(JsonNull, store.getPersistence("key"))
        val orphan = File(directory, ".save-first-unregistered.tmp").apply { writeText("progress") }
        assertThrows<SaveStoreException> { store.open() }
        assertEquals("progress", orphan.readText())
        assertTrue(orphan.renameTo(File(root, "preserved")))
        assertTrue(File(platform.stateDirectory, "operations.db").renameTo(File(root, "ledger")))
        assertThrows<SaveStoreException> { registry().get(game).open() }
        assertFalse(store.file.exists())
    }

    @Test fun `an interruption after the switch is verified once without another publication`() {
        after = { throw Error("interrupted") }
        assertThrows<Error> { registry().get(game).setPersistence("key", JsonPrimitive(1)) }
        assertEquals(Phase.PREPARED, operations().single().phase)
        assertTrue(registry().recover().isNotEmpty())
        assertTrue(registry().recover().isEmpty())
        assertEquals(JsonPrimitive(1), registry().get(game).getPersistence("key"))
        assertEquals(Phase.PREPARED, operations().single().recoveredFrom)
        assertEquals(1, calls)
    }

    @Test fun `an interruption before the switch retains the sealed first transaction`() {
        before = { _, _ -> throw Error("interrupted") }
        assertThrows<Error> { registry().get(game).setPersistence("key", JsonPrimitive(1)) }
        val prepared = operations().single()
        assertEquals(Phase.PREPARED, prepared.phase)
        val bytes = prepared.work.readBytes()
        repeat(2) {
            assertTrue(registry().recover().isNotEmpty())
            assertThrows<SaveStoreException> { registry().get(game).open() }
            assertFalse(prepared.target.exists())
            assertArrayEquals(bytes, prepared.work.readBytes())
        }
        assertEquals(1, calls)
    }

    private fun interruptBeforeCreation(): Operation {
        val interrupted = object : JvmSavePlatform(root) {
            override fun createExclusive(file: File) {
                if (file.name.startsWith(".save-first-")) throw Error("interrupted")
                super.createExclusive(file)
            }
        }
        assertThrows<Error> { registry(interrupted).get(game).setPersistence("lost", JsonPrimitive(1)) }
        return operations().single().also { assertEquals(Phase.INTENT, it.phase) }
    }

    @Test fun `empty first intent retires once and a new write survives restarts`() {
        val intent = interruptBeforeCreation()
        repeat(2) {
            assertTrue(registry().recover().isEmpty())
            assertEquals(intent.copy(phase = Phase.ABORTED, recoveredFrom = Phase.INTENT), operations().single())
            assertTrue(registry().get(game).listHeaders().isEmpty())
            assertFalse(intent.target.exists() || intent.work.exists())
        }
        registry().get(game).setPersistence("new", JsonPrimitive(2))
        assertEquals(setOf("new"), registry().get(game).getAllPersistence().keys)
        assertEquals(1, calls)
    }

    @Test fun `import lazily retires an empty first intent with no backup or replay`() {
        interruptBeforeCreation()
        val source = SaveStoreRegistry(File(root, "other"), "test", driver, messages, JvmSavePlatform(root, "otherState"))
        source.get(game).setPersistence("imported", JsonPrimitive(3))
        registry().get(game).importFrom(source.fileFor(game))
        assertEquals(setOf("imported"), registry().get(game).getAllPersistence().keys)
        assertEquals(listOf(Phase.ABORTED, Phase.COMPLETE), operations().map { it.phase })
    }

    @Test fun `a companion or changed revision keeps the intent pending`() {
        val op = interruptBeforeCreation()
        val sidecar = File(op.work.path + "-journal").apply { createNewFile() }
        assertTrue(registry().recover().isNotEmpty())
        assertEquals(op, operations().single())
        assertTrue(sidecar.renameTo(File(root, "saved-journal")))
        SaveCoordinator(platform, driver, messages).exclusive { it.advance(game) }
        assertThrows<SaveStoreException> { registry().get(game).open() }
        assertEquals(op, operations().single())
    }

    @Test fun `an interruption between exclusive creation and recording identity leaves the empty file`() {
        val interrupted = object : JvmSavePlatform(root) {
            override fun syncDirectory(directory: File) {
                if (directory.listFiles()!!.any { it.name.endsWith(".tmp") }) throw Error("interrupted")
            }
        }
        assertThrows<Error> { registry(interrupted).get(game).open() }
        val op = operations().single()
        assertEquals(Phase.INTENT, op.phase)
        assertNull(op.created)
        repeat(2) {
            assertTrue(registry().recover().isNotEmpty())
            assertTrue(op.work.isFile && op.work.length() == 0L)
            assertFalse(op.target.exists())
        }
    }

    @Test fun `reused work name from a completed operation stays outside cleanup`() {
        val store = registry().get(game).open()
        val op = operations().single()
        op.work.writeText("retained")
        assertThrows<SaveStoreException> {
            assertFalse(registry().prepareRemoval(game)())
        }
        assertTrue(store.file.exists())
        assertEquals("retained", op.work.readText())
    }

    @Test fun `a different empty lock cannot initialize an existing journal`() {
        val store = registry().get(game).open()
        val lock = File(platform.stateDirectory, "owner.lock")
        assertTrue(lock.renameTo(File(root, "kept")))
        assertTrue(lock.createNewFile())
        assertThrows<SaveStoreException> { registry().get(game).setPersistence("key", JsonPrimitive(2)) }
        assertTrue(store.file.isFile)
        assertEquals(0L, lock.length())
    }

    @Test fun `rollback journal and wal groups remain intact through reads and startup`() {
        val store = registry().get(game).open()
        val bytes = store.file.readBytes()
        for ((suffix, content) in listOf("-journal" to "", "-journal" to "pages", "-wal" to "frames", "-shm" to "index")) {
            val sidecar = File(store.file.path + suffix).apply { writeText(content) }
            val expected = if (content.isEmpty()) "errors.saveEmptyJournal" else "errors.saveCompanions"
            assertTrue(registry().recover().contains(expected))
            assertEquals(expected, assertThrows<SaveStoreException> { store.summary() }.message)
            assertThrows<SaveStoreException> { store.setPersistence("key", JsonPrimitive(1)) }
            assertEquals(content, sidecar.readText())
            assertArrayEquals(bytes, store.file.readBytes())
            assertTrue(sidecar.renameTo(File(root, "kept-$suffix-${content.length}")))
        }
    }

    @Test fun `space estimate stops a first transaction before creating work`() {
        val small = object : JvmSavePlatform(root) {
            override fun availableBytes(directory: File) = 1L
        }
        val store = registry(small).get(game)
        assertEquals("errors.saveSpace", assertThrows<SaveStoreException> { store.open() }.message)
        assertTrue(operations().isEmpty())
        assertFalse(store.file.exists())
    }

    @Test fun `cache and backup collisions allocate fresh names only on definite refusal`() {
        val store = fixture()
        val occupied = mutableListOf<File>()
        before = { _, target ->
            if (target != store.file && occupied.none { it.parent == target.parent }) {
                target.writeText("existing")
                occupied.add(target)
            }
            null
        }
        store.exportTo(cache) { assertTrue(it.read() >= 0) }
        store.importFrom(selected)
        assertEquals(2, occupied.size)
        occupied.forEach { assertEquals("existing", it.readText()) }
        assertEquals(2, operations().count { it.refused && it.work.isFile })
        assertEquals(1, operations().count { it.purpose == Purpose.BACKUP && it.phase == Phase.COMPLETE })
        assertEquals(JsonPrimitive(1), store.getPersistence("key"))
    }

    @Test fun `a changed backup cannot authorize replacement`() {
        val store = fixture()
        val current = store.file.readBytes()
        var selectionChecks = 0
        assertThrows<SaveStoreException> {
            store.importFrom(selected) {
                if (++selectionChecks == 2) {
                    val backup = registry().backupsDirectory.listFiles()!!.single { it.name.endsWith(".nlsave") }
                    backup.writeText("changed")
                }
                true
            }
        }
        assertArrayEquals(current, store.file.readBytes())
        assertEquals(1, calls)
    }
}
