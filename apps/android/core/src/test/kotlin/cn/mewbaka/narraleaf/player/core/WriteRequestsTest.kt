package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.execSQL
import java.io.File
import java.io.IOException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir

class WriteRequestsTest {
    @TempDir lateinit var root: File
    private val game = "@demo/recovery"
    private val driver = BundledSQLiteDriver()
    private val ledger get() = File(root, "state/operations.db")
    private fun registry(platform: SavePlatform = JvmSavePlatform(root)) =
        SaveStoreRegistry(File(root, "saves"), "test", driver, { key, _ -> key }, platform)
    private fun store() = registry().get(game)
    private fun SaveStore.slot(id: String, request: String) =
        write(JsonPrimitive(id), JsonObject(emptyMap()), null, null, null, null, operationId = request)

    private fun conflict(action: () -> Unit) {
        assertEquals(SaveStoreErrorCode.CONFLICT, assertThrows<SaveStoreException> { action() }.code)
    }

    private fun snapshot() = root.walkTopDown().filter { it.isFile }.associate {
        it.relativeTo(root) to (it.lastModified() to it.inputStream().use { stream -> stream.digest() })
    }

    @Test fun `lookups are read only even on a fresh install and close blocks late delivery`() {
        val a = store()
        assertEquals(WriteState.UNSEEN, a.writeStatus("late"))
        assertNull(a.operationResult("late"))
        assertEquals(emptyList<PendingWrite>(), a.pendingWrites())
        assertTrue(root.listFiles()!!.isEmpty())
        conflict { a.acknowledgeWrite("late") }
        assertEquals(WriteState.CLOSED, a.closeOperation("late"))
        repeat(2) {
            val b = store()
            assertEquals(WriteState.CLOSED, b.closeOperation("late"))
            assertEquals(WriteState.CLOSED, b.acknowledgeWrite("late"))
            conflict { b.slot("s", "late") }
            conflict { b.setPersistence("k", JsonPrimitive(0), "late") }
            assertFalse(b.file.exists())
            assertTrue(b.pendingWrites().isEmpty())
        }
        a.slot("slot", "live")
        assertEquals(WriteState.ENDED, a.writeStatus("live"))
        assertEquals(WriteState.CLOSED, a.writeStatus("late"))
        assertEquals(WriteState.UNSEEN, registry().get("@demo/other").writeStatus("late"))
        registry().get("@demo/other").slot("s", "late")
    }

    @Test fun `new page recovers normalized targets and acknowledgement only hides one receipt`() {
        val a = store()
        a.slot("  first ", "a")
        a.slot("first", "b")
        a.setPersistence(" key ", JsonPrimitive("private"), "c")
        a.setPersistence(" key ", JsonPrimitive("later"))
        val b = store()
        val before = snapshot()
        val list = listOf(
            PendingWrite("a", WriteTarget(WriteKind.SLOT, "first"), WriteState.ENDED),
            PendingWrite("b", WriteTarget(WriteKind.SLOT, "first"), WriteState.ENDED),
            PendingWrite("c", WriteTarget(WriteKind.PERSISTENCE, " key "), WriteState.ENDED),
        )
        assertEquals(list, b.pendingWrites())
        assertEquals(WriteState.ENDED, b.writeStatus("b"))
        assertEquals(WriteState.ENDED, b.writeStatus("c"))
        assertNull(b.operationResult("b"))
        assertNull(b.operationResult("c"))
        val first = checkNotNull(b.operationResult("a"))
        assertEquals(before, snapshot())
        assertEquals(WriteState.ENDED, b.closeOperation("c"))
        repeat(2) { assertEquals(WriteState.ENDED, b.acknowledgeWrite("a")) }
        assertEquals(list.drop(1), a.pendingWrites())
        assertEquals(first, a.operationResult("a"))
        conflict { a.slot("first", "b") }
        conflict { a.slot("different", "b") }
        conflict { a.setPersistence("key", JsonPrimitive(9), "b") }
        conflict { a.setPersistence(" key ", JsonPrimitive(9), "c") }
        assertEquals(JsonPrimitive("later"), a.getPersistence(" key "))
        assertTrue(b.delete("first"))
        b.removePersistence(" key ")
        b.acknowledgeWrite("b")
        conflict { store().slot("first", "b") }
        assertFalse(registry().prepareRemoval(game)())
        assertFalse(a.file.exists())
        conflict { store().slot("first", "a") }
        conflict { store().setPersistence(" key ", JsonPrimitive(1), "c") }
        a.slot("first", "new")
    }

    @Test fun `pending first remains visible until startup verifies publication`() {
        val a = registry(object : JvmSavePlatform(root) {
            override fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?): Publication {
                super.publish(temporary, sealed, target, original)
                return Publication.UNKNOWN
            }
        }).get(game)
        assertThrows<SaveStoreException> { a.setPersistence("key", JsonPrimitive(4), "pending") }
        val b = store()
        val before = snapshot()
        assertEquals(WriteState.PENDING, b.writeStatus("pending"))
        assertEquals(WriteState.PENDING, b.pendingWrites().single().state)
        assertEquals(JsonPrimitive("UNKNOWN"), b.operationResult("pending")?.get("phase"))
        assertEquals(WriteState.PENDING, b.closeOperation("pending"))
        conflict { b.acknowledgeWrite("pending") }
        conflict { b.slot("other", "pending") }
        assertEquals(before, snapshot())
        registry().recover()
        assertEquals(WriteState.ENDED, b.writeStatus("pending"))
        assertEquals(JsonPrimitive(4), b.getPersistence("key"))
        b.slot("other", "next")
    }

    @Test fun `unknown unpublished first stays pending across recovery attempts`() {
        val a = registry(object : JvmSavePlatform(root) {
            override fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?) = Publication.UNKNOWN
        }).get(game)
        assertThrows<SaveStoreException> { a.slot("first", "unresolved") }
        repeat(2) {
            registry().recover()
            assertEquals(WriteState.PENDING, store().closeOperation("unresolved"))
            assertEquals(WriteState.PENDING, store().pendingWrites().single().state)
            conflict { store().acknowledgeWrite("unresolved") }
            assertFalse(a.file.exists())
        }
    }

    @Test fun `migration preserves old first evidence and protects it from age based pruning`() {
        val a = store()
        a.slot("slot", "legacy")
        val receipt = a.operationResult("legacy")
        driver.open(ledger.path).use {
            it.execSQL("DROP TABLE in_place")
            it.execSQL("DROP TABLE write_requests")
            it.execSQL("PRAGMA user_version = 1")
            it.execSQL("UPDATE operations SET completed = 1")
        }
        val before = snapshot()
        assertEquals(WriteState.ENDED, a.writeStatus("legacy"))
        assertEquals(receipt, a.operationResult("legacy"))
        assertTrue(a.pendingWrites().isEmpty())
        assertEquals(before, snapshot())
        registry().get("@demo/another").slot("slot", "legacy")
        driver.open(ledger.path).use { assertEquals(3L, pragmaLong(it, "user_version")) }
        assertEquals(receipt, store().operationResult("legacy"))
        conflict { store().slot("other", "legacy") }
    }

    @Test fun `operation ids are scoped by installation and old receipts do not block the new install`() {
        val shared = registry()
        val old = shared.forInstallation(game, "old-install") { "old-install" }
        old.slot("slot", "reused")
        val receipt = checkNotNull(old.operationResult("reused"))

        val current = shared.forInstallation(game, "new-install") { "new-install" }
        assertEquals(WriteState.UNSEEN, current.writeStatus("reused"))
        assertNull(current.operationResult("reused"))
        assertTrue(current.pendingWrites().isEmpty())
        assertEquals(WriteState.CLOSED, current.closeOperation("reused"))
        assertEquals(WriteState.CLOSED, current.acknowledgeWrite("reused"))
        assertEquals(WriteState.CLOSED, shared.forInstallation(game, "new-install") { "new-install" }.writeStatus("reused"))
        conflict { current.slot("other", "reused") }

        assertEquals(receipt, old.operationResult("reused"))
        assertEquals(WriteState.ENDED, old.writeStatus("reused"))
        assertEquals(listOf("reused"), old.pendingWrites().map { it.operationId })
        old.acknowledgeWrite("reused")
        assertTrue(old.pendingWrites().isEmpty())
    }

    @Test fun `version two requests migrate to installation scoped rows and receipts`() {
        val shared = registry()
        val old = shared.forInstallation(game, "old-install") { "old-install" }
        old.slot("slot", "migrated")
        driver.open(ledger.path).use { db ->
            db.execSQL("ALTER TABLE write_requests RENAME TO write_requests_v3")
            db.execSQL("""
                CREATE TABLE write_requests(
                    game TEXT NOT NULL, id TEXT NOT NULL, installation TEXT NOT NULL,
                    destination TEXT, acknowledged INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(game, id)
                ) WITHOUT ROWID
            """.trimIndent())
            db.execSQL("INSERT INTO write_requests SELECT game, id, installation, destination, acknowledged FROM write_requests_v3")
            db.execSQL("DROP TABLE write_requests_v3")
            db.execSQL("UPDATE operations SET data=json_remove(data, '$.installation') WHERE json_extract(data, '$.purpose')='FIRST'")
            db.execSQL("PRAGMA user_version = 2")
        }

        val current = shared.forInstallation(game, "new-install") { "new-install" }
        driver.open(ledger.path).use { assertEquals(2L, pragmaLong(it, "user_version")) }
        assertEquals(WriteState.UNSEEN, current.writeStatus("migrated"))
        assertNull(current.operationResult("migrated"))
        assertEquals(WriteState.CLOSED, current.closeOperation("migrated"))

        driver.open(ledger.path).use { db ->
            assertEquals(3L, pragmaLong(db, "user_version"))
            db.prepare("SELECT json_extract(data, '$.installation') FROM operations WHERE json_extract(data, '$.purpose')='FIRST'").use {
                assertTrue(it.step())
                assertEquals("old-install", it.getText(0))
            }
            db.prepare("SELECT installation, destination IS NULL FROM write_requests ORDER BY installation").use {
                assertTrue(it.step())
                assertEquals("new-install", it.getText(0))
                assertEquals(1L, it.getLong(1))
                assertTrue(it.step())
                assertEquals("old-install", it.getText(0))
                assertEquals(0L, it.getLong(1))
                assertFalse(it.step())
            }
        }
        assertEquals(WriteState.CLOSED, shared.forInstallation(game, "new-install") { "new-install" }.writeStatus("migrated"))
        assertEquals(WriteState.ENDED, shared.forInstallation(game, "old-install") { "old-install" }.writeStatus("migrated"))
    }

    @Test fun `ledger faults never fall through to business writes or empty replies`() {
        val a = store()
        a.setPersistence("key", JsonPrimitive(1))
        val broken = registry(object : JvmSavePlatform(root) {
            override fun identify(file: File, directory: Boolean): FileIdentity {
                if (file == ledger) throw IOException("read failed")
                return super.identify(file, directory)
            }
        }).get(game)
        assertThrows<SaveStoreException> { broken.writeStatus("unknown") }
        assertThrows<SaveStoreException> { broken.pendingWrites() }
        assertThrows<SaveStoreException> { broken.closeOperation("unknown") }
        assertThrows<SaveStoreException> { broken.setPersistence("key", JsonPrimitive(2), "unknown") }
        assertEquals(WriteState.UNSEEN, a.writeStatus("unknown"))
        val failedSync = registry(object : JvmSavePlatform(root) {
            override fun syncDirectory(directory: File) {
                if (directory == stateDirectory) throw IOException("sync failed")
                super.syncDirectory(directory)
            }
        }).get(game)
        assertThrows<SaveStoreException> { failedSync.setPersistence("key", JsonPrimitive(3), "sync") }
        assertEquals(WriteState.ENDED, a.writeStatus("sync"))
        assertNull(a.operationResult("sync"))
        conflict { a.setPersistence("key", JsonPrimitive(3), "sync") }
        assertEquals(JsonPrimitive(1), a.getPersistence("key"))
    }

    @Test fun `rollback group holds only the interrupted writer until recovery is complete`() {
        val a = store()
        a.slot("first", "first")
        a.slot("first", "previous")
        val coordinator = SaveCoordinator(JvmSavePlatform(root), driver, { key, _ -> key })
        coordinator.exclusive { journal ->
            journal.register(game, "stopped", "local", WriteTarget(WriteKind.SLOT, "first"))
            journal.advance(game, "stopped")
        }
        val sidecar = File(a.file.path + "-journal").apply { writeText("retained") }
        val before = snapshot()
        assertEquals(WriteState.ENDED, a.writeStatus("previous"))
        assertEquals(WriteState.PENDING, a.writeStatus("stopped"))
        assertEquals(setOf("stopped"), a.pendingWrites().filter { it.state == WriteState.PENDING }.map { it.operationId }.toSet())
        assertEquals(WriteState.PENDING, a.closeOperation("stopped"))
        conflict { a.acknowledgeWrite("stopped") }
        assertEquals(before, snapshot())
        a.acknowledgeWrite("previous")
        assertTrue(sidecar.renameTo(File(root, "kept")))
        assertEquals(WriteState.ENDED, store().writeStatus("stopped"))
        conflict { a.slot("first", "stopped") }
        a.slot("new", "new")
    }

    @Test fun `failed close and acknowledgement preserve earlier requests and retry safely`() {
        val a = store()
        a.slot("first", "accepted")
        val faulty = registry(object : JvmSavePlatform(root) {
            override fun identify(file: File, directory: Boolean): FileIdentity {
                if (file == ledger) throw java.nio.file.AccessDeniedException(file.path)
                return super.identify(file, directory)
            }
        }).get(game)
        assertEquals(SaveStoreErrorCode.PERMISSION, assertThrows<SaveStoreException> {
            faulty.acknowledgeWrite("accepted")
        }.code)
        assertThrows<SaveStoreException> { faulty.closeOperation("other") }
        assertEquals("accepted", a.pendingWrites().single().operationId)
        assertEquals(WriteState.UNSEEN, a.writeStatus("other"))
        assertEquals(WriteState.CLOSED, a.closeOperation("other"))
        assertEquals(WriteState.ENDED, a.acknowledgeWrite("accepted"))
        assertTrue(store().pendingWrites().isEmpty())
        conflict { store().slot("other", "accepted") }
        conflict { store().slot("other", "other") }
    }

    @Test fun `legacy unresolved first blocks admission until its normal recovery`() {
        val interrupted = registry(object : JvmSavePlatform(root) {
            override fun createExclusive(file: File) {
                if (file.name.startsWith(".save-first-")) throw IOException("interrupted")
                super.createExclusive(file)
            }
        }).get(game)
        assertThrows<SaveStoreException> { interrupted.slot("first", "stopped") }
        driver.open(ledger.path).use {
            it.execSQL("DROP TABLE in_place")
            it.execSQL("DROP TABLE write_requests")
            it.execSQL("PRAGMA user_version = 1")
        }
        val a = store()
        assertEquals(WriteState.PENDING, a.writeStatus("stopped"))
        assertEquals(WriteState.PENDING, a.closeOperation("stopped"))
        conflict { a.slot("first", "stopped") }
        assertEquals(JsonPrimitive("INTENT"), a.operationResult("stopped")?.get("phase"))
        registry().recover()
        assertEquals(WriteState.ENDED, a.writeStatus("stopped"))
        assertEquals(JsonPrimitive("ABORTED"), a.operationResult("stopped")?.get("phase"))
        conflict { a.slot("first", "stopped") }
        a.slot("first", "fresh")
    }

    @Test fun `persistence targets preserve whitespace and UTF16 length boundaries`() {
        val a = store()
        val key = " \t\u0000" + "x".repeat(507) + "😀"
        assertEquals(512, key.length)
        a.setPersistence(key, JsonPrimitive(1), "key")
        assertEquals(JsonPrimitive(1), a.getPersistence(key))
        assertEquals(key, store().pendingWrites().single().destination.target)
        assertThrows<SaveInputException> { a.setPersistence(key + "x", JsonPrimitive(2), "long") }
        assertEquals(WriteState.UNSEEN, a.writeStatus("long"))
        val slot = "😀".repeat(100)
        a.slot("\ufeff$slot\u2029", "slot")
        assertEquals(slot, store().pendingWrites().single { it.operationId == "slot" }.destination.target)
        assertThrows<SaveInputException> { a.slot(slot + "x", "over") }
    }
}
