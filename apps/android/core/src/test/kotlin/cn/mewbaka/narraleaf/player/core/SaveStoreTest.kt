package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.execSQL
import java.io.File
import kotlin.io.path.createTempDirectory
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class SaveStoreTest {
    private val driver = BundledSQLiteDriver()
    private val messages = Translator { key, _ -> key }
    private lateinit var root: File
    private lateinit var registry: SaveStoreRegistry

    private val gameId = "@narraleaf/fixture"
    private val capture =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

    @Test
    fun `reads and absent deletes leave the game without a file`() {
        val store = registry.get(gameId)
        assertEquals(SaveSummary.EMPTY, registry.peek(gameId))
        assertEquals(emptyList<StoredSaveHeader>(), store.listHeaders())
        assertNull(store.read("slot-1"))
        assertNull(store.readPreviewDataUrl("slot-1"))
        assertEquals(JsonNull, store.getPersistence("a"))
        assertEquals(JsonObject(emptyMap()), store.getAllPersistence())
        assertFalse(store.delete("slot-1"))
        store.removePersistence("a")
        assertThrows<SaveStoreException> { store.exportTo(File(root, "new.nlsave")) }
        assertFalse(store.isOpen())
        assertFalse(store.file.exists())
        assertFalse(File(root, "new.nlsave").exists())
    }

    @Test
    fun `preserves unowned targets and refuses missing identity without rewriting metadata`() {
        val store = registry.get(gameId)
        store.setPersistence("seen", JsonNull)
        store.close()
        val original = store.file.readBytes()
        val copy = File(root, "copy.nlsave")
        store.exportTo(copy)
        val bytes = copy.readBytes()
        assertThrows<SaveStoreException> { store.exportTo(copy) }
        assertTrue(bytes.contentEquals(copy.readBytes()))
        assertTrue(original.contentEquals(store.file.readBytes()))
        assertFalse(store.isOpen())
        assertEquals(JsonNull, store.getAllPersistence()["seen"])
        assertThrows<SaveStoreException> { store.exportTo(registry.fileFor("@a/b")) }
        assertThrows<SaveStoreException> { store.exportTo(File(registry.backupsDirectory, "x.nlsave")) }
        driver.open(store.file.path).use { it.execSQL("DELETE FROM meta WHERE key='gameId'") }
        val damaged = store.file.readBytes()
        assertThrows<SaveStoreException> { store.summary() }
        assertThrows<SaveStoreException> { store.setPersistence("seen", JsonPrimitive(1)) }
        assertTrue(damaged.contentEquals(store.file.readBytes()))
    }

    @Test
    fun `distinguishes an absent library from zero bytes or pending companions`() {
        val store = registry.get(gameId)
        registry.directory.mkdirs()
        File(store.file.path + "-journal").writeText("pending")
        assertThrows<SaveStoreException> { store.summary() }
        assertThrows<SaveStoreException> { store.open() }
        assertFalse(store.file.exists())
        val other = registry.get("@a/b")
        assertTrue(other.file.createNewFile())
        assertThrows<SaveStoreException> { other.open() }
        assertEquals(0L, other.file.length())
    }

    @BeforeEach
    fun setUp() {
        root = createTempDirectory("nlsave-kt-").toFile()
        registry = SaveStoreRegistry(File(root, "saves"), "test", driver, messages, JvmSavePlatform(root))
    }

    @AfterEach
    fun tearDown() {
        registry.closeAll()
        root.deleteRecursively()
    }

    private fun json(text: String) = Json.parseToJsonElement(text)

    private fun SaveStore.writeSlot(id: String, savedGame: String, now: Long, capture: String? = null, playtime: Double? = null) =
        write(
            id = JsonPrimitive(id),
            savedGame = json(savedGame),
            capture = capture?.let { JsonPrimitive(it) },
            metadata = null,
            compatibility = null,
            playtimeSeconds = playtime?.let { JsonPrimitive(it) },
            nowMillis = now,
        )

    private fun storeCode(code: SaveStoreErrorCode, block: () -> Unit) {
        val error = assertThrows<SaveStoreException> { block() }
        assertEquals(code, error.code, error.message)
    }

    @Test
    fun `writes, reads and keeps createdAt across overwrites`() {
        val store = registry.get(gameId)
        store.writeSlot("slot-1", """{"meta":{"lastSentence":"Hello","lastSpeaker":"Mio"},"n":1}""", 1_000, capture)
        store.writeSlot("slot-1", """{"meta":{"lastSentence":"Again"},"n":2}""", 5_000, capture, 12.5)
        val record = store.read("slot-1")!!
        val metadata = record["metadata"]!!.jsonObject
        assertEquals(IsoTime.fromMillis(1_000), metadata["createdAt"]!!.jsonPrimitive.content)
        assertEquals(IsoTime.fromMillis(5_000), metadata["updatedAt"]!!.jsonPrimitive.content)
        assertEquals(capture, metadata["capture"]!!.jsonPrimitive.content)
        assertEquals("12.5", metadata["playtimeSeconds"]!!.jsonPrimitive.content)
        assertEquals(json("""{"meta":{"lastSentence":"Again"},"n":2}"""), record["savedGame"])
        assertEquals("Again", store.listHeaders().single().line)
        assertNull(store.read("missing"))
        assertEquals(capture, store.readPreviewDataUrl("slot-1"))
    }

    @Test
    fun `lists newest first and summarizes the newest slot`() {
        val store = registry.get(gameId)
        store.writeSlot("a", """{"meta":{"lastSentence":"old"}}""", 1_000)
        store.writeSlot("b", """{"meta":{"lastSentence":"new","lastSpeaker":"Rin"}}""", 2_000)
        assertEquals(listOf("b", "a"), store.listHeaders().map { it.id })
        assertEquals(SaveSummary(2, IsoTime.fromMillis(2_000), "b", "new", "Rin"), store.summary())
        assertTrue(store.delete("b"))
        assertFalse(store.delete("b"))
        assertEquals("a", store.summary().latestSaveId)
    }

    @Test
    fun `stores persistence values as JSON`() {
        val store = registry.get(gameId)
        store.setPersistence("volume", JsonPrimitive(0.8))
        store.setPersistence("seen", json("""{"endings":["a"]}"""))
        assertEquals(JsonPrimitive(0.8), store.getPersistence("volume"))
        assertEquals(setOf("volume", "seen"), store.getAllPersistence().keys)
        store.removePersistence("volume")
        assertEquals(JsonNull, store.getPersistence("volume"))
        assertThrows<SaveInputException> { store.setPersistence("", JsonPrimitive(1)) }
    }

    @Test
    fun `refuses to initialize an existing empty file or empty database`() {
        val zeroByte = registry.fileFor(gameId)
        zeroByte.parentFile.mkdirs()
        zeroByte.writeBytes(ByteArray(0))
        storeCode(SaveStoreErrorCode.CORRUPT) { registry.get(gameId) }
        assertTrue(zeroByte.isFile)
        assertEquals(0L, zeroByte.length())

        val emptyDatabase = registry.fileFor("@narraleaf/empty-db")
        emptyDatabase.parentFile.mkdirs()
        driver.open(emptyDatabase.path).use { connection ->
            connection.execSQL("CREATE TABLE transient (x INTEGER)")
            connection.execSQL("DROP TABLE transient")
        }
        val originalBytes = emptyDatabase.readBytes()
        assertTrue(originalBytes.isNotEmpty())
        storeCode(SaveStoreErrorCode.CORRUPT) { registry.get("@narraleaf/empty-db") }
        assertTrue(originalBytes.contentEquals(emptyDatabase.readBytes()))
    }

    @Test
    fun `rejects bad input before touching the file`() {
        val store = registry.get(gameId)
        assertThrows<SaveInputException> { store.writeSlot("a/b", "{}", 1) }
        assertThrows<SaveInputException> { store.writeSlot(" ", "{}", 1) }
        assertThrows<SaveInputException> { store.writeSlot("ok", "{}", 1, capture = "data:image/gif;base64,AAAA") }
        assertThrows<SaveInputException> { store.writeSlot("ok", "{}", 1, playtime = -1.0) }
        assertThrows<SaveInputException> {
            store.write(JsonPrimitive("ok"), json("{}"), null, null, json("""{"protocol":1}"""), null)
        }
        assertEquals(0, store.summary().count)
    }

    @Test
    fun `stamps the file and leaves no sidecar after a hundred writes`() {
        val store = registry.get(gameId)
        repeat(100) { index -> store.writeSlot("@autosave.${index % 3}", """{"i":$index}""", index.toLong()) }
        store.close()
        assertEquals(listOf(SaveStore.fileNameFor(gameId)), registry.directory.listFiles()!!.filter { it.isFile }.map { it.name })
        val summary = SaveFiles.validate(registry.fileFor(gameId), gameId, driver, messages)
        assertEquals(3, summary.count)
        driver.open(registry.fileFor(gameId).path).use { connection ->
            connection.prepare("PRAGMA application_id").use { it.step(); assertEquals(0x4E4C5356L, it.getLong(0)) }
            connection.prepare("PRAGMA user_version").use { it.step(); assertEquals(1L, it.getLong(0)) }
            connection.prepare("PRAGMA journal_mode").use { it.step(); assertEquals("delete", it.getText(0)) }
        }
    }

    @Test
    fun `skips backup for absence and includes a healthy empty file`() {
        val candidate = File(root, "candidate.nlsave")
        val other = SaveStoreRegistry(File(root, "other"), "test", driver, messages, JvmSavePlatform(root))
        other.get(gameId).open().close()
        other.get(gameId).exportTo(candidate)
        val store = registry.get(gameId)
        store.importFrom(candidate)
        assertTrue(registry.backupsDirectory.listFiles().isNullOrEmpty())
        store.importFrom(candidate)
        val backup = registry.backupsDirectory.listFiles()!!.single()
        assertEquals(0, SaveFiles.validate(backup, gameId, driver, messages).count)
    }

    @Test
    fun `summary and snapshot list agree for simultaneous saves`() {
        val store = registry.get(gameId)
        store.writeSlot("b", "{}", 10)
        store.writeSlot("a", "{}", 10)
        val snapshot = File(root, "snapshot.nlsave")
        store.exportTo(snapshot)
        assertEquals("a", store.summary().latestSaveId)
        assertEquals("a", SaveFiles.validate(snapshot, gameId, driver, messages).latestSaveId)
        assertEquals(listOf("a", "b"), store.listHeaders().map { it.id })
    }

    @Test
    fun `rejects an invalid candidate payload before creating a backup`() {
        val store = registry.get(gameId)
        store.writeSlot("one", "{}", 1)
        val candidate = File(root, "candidate.nlsave")
        store.exportTo(candidate)
        store.setPersistence("existing", JsonPrimitive(true))
        store.close()
        driver.open(candidate.path).use { it.execSQL("UPDATE slots SET saved_game_json = '{'") }
        storeCode(SaveStoreErrorCode.CORRUPT) { store.importFrom(candidate) }
        assertTrue(registry.backupsDirectory.listFiles().isNullOrEmpty())
        assertEquals(JsonPrimitive(true), store.getPersistence("existing"))
    }

    @Test
    fun `failed backup leaves the current file and its progress intact`() {
        val store = registry.get(gameId)
        store.open().close()
        val candidate = File(root, "candidate.nlsave")
        store.exportTo(candidate)
        store.setPersistence("seen", JsonPrimitive(true))
        store.close()
        val before = store.file.readBytes()
        registry.backupsDirectory.writeText("keep")
        assertThrows<SaveStoreException> { store.importFrom(candidate) }
        assertTrue(before.contentEquals(store.file.readBytes()))
        assertEquals(JsonPrimitive(true), store.getPersistence("seen"))
        assertEquals("keep", registry.backupsDirectory.readText())
    }

    @Test
    fun `marks damaged persistence with and without a readable slot`() {
        val store = registry.get(gameId)
        store.setPersistence("good", JsonPrimitive(true))
        store.setPersistence("bad", JsonPrimitive(false))
        store.writeSlot("slot", "{}", 1)
        store.close()
        driver.open(store.file.path).use { it.execSQL("UPDATE persistence SET value_json='{' WHERE key='bad'") }
        assertEquals("incomplete", store.listForLauncher().fileState)
        assertEquals(listOf("slot"), store.listForLauncher().headers.map { it.id })
        driver.open(store.file.path).use { it.execSQL("DELETE FROM slots") }
        assertEquals("incomplete", store.listForLauncher().fileState)
    }

    @Test
    fun `rejects corrupt older slots and invalid persistence before export`() {
        val store = registry.get(gameId)
        store.writeSlot("old", "{}", 1)
        store.writeSlot("new", "{}", 2)
        store.setPersistence("key", JsonPrimitive(true))
        store.close()
        val target = File(root, "copy.nlsave")
        for (sql in listOf(
            "UPDATE slots SET saved_game_json='{' WHERE id='old'",
            "UPDATE slots SET updated_at=0 WHERE id='old'",
            "UPDATE slots SET capture=x'01' WHERE id='old'",
            "UPDATE persistence SET value_json='{'",
            "UPDATE persistence SET value_json=CAST(value_json AS BLOB)",
            "UPDATE meta SET value='2' WHERE key='schemaVersion'",
        )) {
            val copy = File(root, "saved-${sql.hashCode()}")
            store.file.copyTo(copy)
            driver.open(store.file.path).use { it.execSQL(sql) }
            assertThrows<SaveStoreException> { store.exportTo(target) }
            assertFalse(target.exists())
            copy.copyTo(store.file, overwrite = true)
        }
    }

    @Test
    fun `same size changes to payload capture and persistence alter the manifest`() {
        val store = registry.get(gameId)
        store.writeSlot("slot", "1", 123, capture)
        store.setPersistence("key", JsonPrimitive(1))
        store.close()
        driver.open(store.file.path).use { db ->
            db.execSQL("BEGIN")
            db.execSQL("UPDATE slots SET capture=x'01'")
            val hashes = mutableSetOf(saveManifest(db, gameId).toList())
            for (sql in listOf(
                "UPDATE slots SET capture=x'02'",
                "UPDATE slots SET saved_game_json='2'",
                "UPDATE persistence SET value_json='2'",
            )) {
                db.execSQL(sql)
                hashes.add(saveManifest(db, gameId).toList())
            }
            assertEquals(4, hashes.size)
            db.execSQL("ROLLBACK")
        }
    }

    @Test
    fun `exports a snapshot and imports it with a backup of the current file`() {
        val store = registry.get(gameId)
        store.writeSlot("slot-1", """{"v":"exported"}""", 1_000)
        val exported = File(root, "out/export.nlsave")
        store.exportTo(exported)
        store.writeSlot("slot-1", """{"v":"later"}""", 2_000)
        val summary = store.importFrom(exported)
        assertEquals(1, summary.count)
        assertEquals(json("""{"v":"exported"}"""), store.read("slot-1")!!["savedGame"])
        assertEquals(1, registry.backupsDirectory.listFiles()!!.size)
        storeCode(SaveStoreErrorCode.CONFLICT) { store.exportTo(store.file) }
    }

    @Test
    fun `imports over a damaged live save and quarantines the original`() {
        val seed = SaveStoreRegistry(File(root, "seed"), "test", driver, messages, JvmSavePlatform(root, "seed-state"))
        val imported = File(root, "replacement.nlsave").also { destination ->
            val source = seed.get(gameId)
            source.writeSlot("slot-1", """{"v":"recovered"}""", 1_000)
            source.exportTo(destination)
        }
        seed.closeAll()

        val brokenBytes = "truncated sqlite save".toByteArray()
        val live = registry.fileFor(gameId)
        live.parentFile.mkdirs()
        live.writeBytes(brokenBytes)

        val summary = registry.importFrom(gameId, imported)
        assertEquals(1, summary.count)
        assertEquals(json("""{"v":"recovered"}"""), registry.get(gameId).read("slot-1")!!["savedGame"])
        val quarantined = registry.backupsDirectory.listFiles()!!.single { it.name.endsWith(".corrupt") }
        assertTrue(brokenBytes.contentEquals(quarantined.readBytes()))
        assertFalse(registry.directory.listFiles()!!.any { it.name.startsWith(".import-") || ".old-" in it.name })
    }

    @Test
    fun `refuses to import another game's save, a non-save and a damaged save`() {
        val other = SaveStoreRegistry(File(root, "other"), "test", driver, messages, JvmSavePlatform(root)).get("@someone/else")
        other.writeSlot("x", "{}", 1)
        val otherFile = File(root, "other.nlsave").also { other.exportTo(it) }
        other.close()
        val store = registry.get(gameId)
        storeCode(SaveStoreErrorCode.CONFLICT) { store.importFrom(otherFile) }

        val text = File(root, "text.nlsave").apply { writeText("not sqlite at all, just text that is long enough") }
        storeCode(SaveStoreErrorCode.CORRUPT) { store.importFrom(text) }

        val plain = File(root, "plain.nlsave")
        driver.open(plain.path).use { it.execSQL("CREATE TABLE t (x)") }
        storeCode(SaveStoreErrorCode.CORRUPT) { store.importFrom(plain) }

        store.writeSlot("slot-1", "{}", 1)
        val good = File(root, "good.nlsave").also { store.exportTo(it) }
        val bytes = good.readBytes()
        for (offset in 100 until bytes.size step 97) {
            bytes[offset] = (bytes[offset].toInt() xor 0x5a).toByte()
        }
        val damaged = File(root, "damaged.nlsave").apply { writeBytes(bytes) }
        assertThrows<SaveStoreException> { store.importFrom(damaged) }
        assertEquals(1, store.summary().count)
    }

    @Test
    fun `claims only the backups that record the game's own id`() {
        val store = registry.get("@a/b")
        store.writeSlot("slot-1", "{}", 1)
        val neighbour = registry.get("@a/b-extra")
        neighbour.writeSlot("slot-1", "{}", 1)

        val backups = registry.backupsDirectory.apply { mkdirs() }
        val mine = File(backups, "a__b-2026-12-05_00-00-00-000-abc123.nlsave").also { store.file.copyTo(it) }
        val theirs = File(backups, "a__b-extra-2026-12-05_00-00-00-000-def456.nlsave").also { neighbour.file.copyTo(it) }
        val stray = File(backups, "notes.txt").apply { writeText("not a save") }

        assertEquals(listOf(mine), registry.backupsFor("@a/b"))
        assertEquals(listOf(theirs), registry.backupsFor("@a/b-extra"))
        assertFalse(registry.backupsFor("@a/b").contains(stray))
    }

    @Test
    fun `reads the save file the desktop Player wrote`() {
        val fixture = File(Fixtures.root, "saves/desktop.nlsave")
        val summary = SaveFiles.validate(fixture, gameId, driver, messages)
        assertEquals(2, summary.count)
        assertEquals("@autosave.0", summary.latestSaveId)
        assertEquals("Autosaved line", summary.latestLine)

        val copy = fixture.copyTo(registry.fileFor(gameId))
        val store = registry.get(gameId)
        assertEquals(copy, store.file)
        val headers = store.listHeaders()
        assertEquals(listOf("@autosave.0", "slot-1"), headers.map { it.id })
        val slot = store.read("slot-1")!!
        val metadata = slot["metadata"]!!.jsonObject
        assertEquals(capture, metadata["capture"]!!.jsonPrimitive.content)
        assertEquals(json("""{"protocol":1,"storyId":"story-1","storyHash":"abc123","gameVersion":"1.0.0"}"""), metadata["compatibility"])
        assertEquals("754.5", metadata["playtimeSeconds"]!!.jsonPrimitive.content)
        assertEquals(json("""{"note":"user metadata survives"}"""), metadata["user"])
        assertEquals("桜の下で、また会おう。", headers[1].line)
        assertEquals("Mio", headers[1].speaker)
        val state = slot["savedGame"]!!.jsonObject["state"]!!.jsonObject
        assertEquals(2, state["chapter"]!!.jsonPrimitive.content.toInt())
        assertEquals(2, state["flags"]!!.jsonArray.size)
        assertEquals(JsonPrimitive(0.8).content, store.getPersistence("volume").jsonPrimitive.content)
        assertEquals(json("""{"endings":["a","b"]}"""), store.getPersistence("seen"))
    }

    @Test
    fun `writes a file for the desktop reader to check`() {
        val out = File(System.getProperty("nl.crossOut") ?: return).apply { mkdirs() }
        val store = registry.get(gameId)
        store.write(
            id = JsonPrimitive("slot-1"),
            savedGame = json("""{"meta":{"lastSentence":"桜の下で、また会おう。","lastSpeaker":"Mio"},"state":{"chapter":2,"flags":[true,false]}}"""),
            capture = JsonPrimitive(capture),
            metadata = json("""{"note":"user metadata survives"}"""),
            compatibility = json("""{"protocol":1,"storyId":"story-1","storyHash":"abc123","gameVersion":"1.0.0"}"""),
            playtimeSeconds = JsonPrimitive(754.5),
        )
        store.setPersistence("volume", JsonPrimitive(0.8))
        val exported = File(root, "android.nlsave")
        store.exportTo(exported)
        exported.copyTo(File(out, "android.nlsave"), overwrite = true)
    }

    private fun SaveStore.change(vararg statements: String) {
        driver.open(file.path).use { db -> statements.forEach { db.execSQL(it) } }
    }

    private fun fixture(): SaveStore = registry.get(gameId).apply {
        writeSlot("slot-1", "{}", 1)
        setPersistence("key", JsonNull)
    }

    @Test
    fun `protects even a cached store and keeps evidence per table`() {
        val cases = listOf(
            "payloadOnly" to listOf("UPDATE slots SET header_json='{'"),
            "damaged" to listOf("UPDATE slots SET saved_game_json='!'"),
            "damaged" to listOf("UPDATE slots SET saved_game_json=CAST(X'22FF22' AS TEXT)"),
            "invalidPersistence" to listOf("UPDATE persistence SET value_json='!'"),
            "invalidPersistence" to listOf("UPDATE persistence SET value_json=CAST(X'22FF22' AS TEXT)"),
            "captureIssues" to listOf("UPDATE slots SET capture=X'01'"),
            "captureIssues" to listOf("UPDATE slots SET capture=X'01', capture_mime='image/unknown'"),
            "payloadOnly" to listOf("UPDATE slots SET updated_at=updated_at+1"),
            "payloadOnly" to listOf("ALTER TABLE slots DROP COLUMN header_json"),
            "metadata" to listOf("DELETE FROM meta WHERE key='createdAt'"),
            "version" to listOf("PRAGMA user_version=-1"),
            "version" to listOf("UPDATE meta SET value='2' WHERE key='schemaVersion'"),
            "identity" to listOf("UPDATE meta SET value='@other/game' WHERE key='gameId'"),
            "identity" to listOf("DELETE FROM meta WHERE key='gameId'"),
            "identity" to listOf("UPDATE meta SET value=CAST(value AS BLOB) WHERE key='gameId'"),
            "identity" to listOf("DROP TABLE meta"),
            "slots" to listOf("DROP TABLE slots"),
            "persistence" to listOf("DROP TABLE persistence"),
            "structure" to listOf("CREATE TRIGGER extra AFTER INSERT ON persistence BEGIN DELETE FROM slots; END"),
            "index" to listOf("DROP INDEX slots_updated_at", "CREATE INDEX slots_updated_at ON slots(id DESC)"),
            "index" to listOf("DROP INDEX slots_updated_at", "CREATE INDEX slots_updated_at ON slots(updated_at ASC)"),
            "index" to listOf("CREATE UNIQUE INDEX extra ON slots(header_json)"),
            "structure" to listOf("DROP TABLE persistence", "CREATE TABLE persistence(key TEXT, value_json TEXT NOT NULL)"),
            "index" to listOf("DROP TABLE persistence", "CREATE TABLE persistence(key TEXT COLLATE NOCASE PRIMARY KEY, value_json TEXT NOT NULL)"),
            "structure" to listOf("DROP TABLE persistence", "CREATE TABLE persistence(key TEXT PRIMARY KEY, value_json TEXT NOT NULL CHECK(length(key)>0))"),
            "damaged" to listOf("ALTER TABLE slots RENAME TO old", "CREATE TABLE slots AS SELECT id,header_json,NULL AS saved_game_json,capture,capture_mime,updated_at FROM old", "DROP TABLE old"),
        )
        for ((index, case) in cases.withIndex()) {
            val (issue, statements) = case
            val store = registry.get("@narraleaf/sample-$index")
            store.writeSlot("slot-1", "{}", 1)
            store.setPersistence("key", JsonNull)
            store.change(*statements.toTypedArray())
            val original = store.file.readBytes()
            val listing = store.listForLauncher()
            assertEquals("incomplete", listing.fileState, statements.toString())
            val evidence = checkNotNull(listing.evidence)
            fun count(key: String) = evidence[key]?.jsonPrimitive?.content
            when (issue) {
                "damaged", "payloadOnly", "captureIssues", "invalidPersistence" -> assertEquals("1", count(issue), statements.toString())
                else -> assertTrue(JsonPrimitive(issue) in evidence["issues"]!!.jsonArray, statements.toString())
            }
            when (issue) {
                "identity", "version" -> {
                    assertTrue(listing.headers.isEmpty())
                    assertEquals("1", count("readable"))
                    assertEquals("1", count("validPersistence"))
                    assertThrows<SaveStoreException> { store.read("slot-1") }
                }
                "slots" -> {
                    assertEquals("false", count("slotsComplete"))
                    assertEquals("1", count("validPersistence"))
                }
                "persistence" -> {
                    assertEquals("false", count("persistenceComplete"))
                    assertEquals("1", count("readable"))
                }
                "captureIssues" -> assertEquals(json("{}"), store.read("slot-1")!!["savedGame"])
                "damaged", "payloadOnly" -> {
                    assertEquals(0, store.summary().count)
                    assertThrows<SaveStoreException> { store.read("slot-1") }
                }
                "invalidPersistence" -> assertThrows<SaveStoreException> { store.getPersistence("key") }
            }
            val output = File(root, "out.db")
            assertThrows<SaveStoreException> { store.setPersistence("probe", JsonPrimitive(41)) }
            assertThrows<SaveStoreException> { store.delete("slot-1") }
            assertThrows<SaveStoreException> { store.exportTo(output) }
            assertFalse(output.exists())
            store.close()
            assertThrows<SaveStoreException> { store.open() }
            assertTrue(original.contentEquals(store.file.readBytes()), statements.toString())
        }
    }

    @Test
    fun `verifies index pages in empty and populated libraries`() {
        for (empty in listOf(true, false)) {
            val store = registry.get("@narraleaf/empty-$empty").open()
            if (!empty) store.writeSlot("slot-1", "{}", 1)
            store.close()
            val offset = driver.open(store.file.path).use { db ->
                db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='slots_updated_at'").use {
                    check(it.step())
                    (it.getLong(0) - 1) * pragmaLong(db, "page_size")
                }
            }
            val original = store.file.readBytes()
            original[offset.toInt()] = 0
            store.file.writeBytes(original)
            val listing = store.listForLauncher()
            assertEquals("incomplete", listing.fileState)
            assertTrue(JsonPrimitive("integrity") in listing.evidence!!["issues"]!!.jsonArray)
            assertEquals(if (empty) 0 else 1, listing.headers.size)
            assertThrows<SaveStoreException> { store.setPersistence("probe", JsonPrimitive(41)) }
            assertTrue(original.contentEquals(store.file.readBytes()))
        }
    }

    @Test
    fun `supports legal JSON values and a missing optional index`() {
        val store = fixture()
        store.change("DROP INDEX slots_updated_at", "UPDATE slots SET saved_game_json='null'",
            """INSERT INTO persistence VALUES ('bang','"!"'), ('replacement', CAST(X'22EFBFBD22' AS TEXT))""")
        assertEquals(JsonNull, store.read("slot-1")!!["savedGame"])
        assertEquals(json("""{"key":null,"bang":"!","replacement":"�"}"""), store.getAllPersistence())
        store.setPersistence("probe", JsonPrimitive(41))
        store.exportTo(File(root, "ok.db"))
    }

    @Test
    fun `busy is retryable after an exclusive transaction`() {
        val store = fixture()
        driver.open(store.file.path).use { db ->
            db.execSQL("BEGIN EXCLUSIVE")
            storeCode(SaveStoreErrorCode.BUSY) { store.setPersistence("probe", JsonPrimitive(41)) }
            storeCode(SaveStoreErrorCode.BUSY) { store.listForLauncher() }
            db.execSQL("ROLLBACK")
        }
        store.setPersistence("probe", JsonPrimitive(41))
        store.exportTo(File(root, "ok.db"))
    }

    @Test
    fun `upgrades a v0 import privately and preserves legacy data`() {
        val store = fixture()
        store.close()
        store.change("PRAGMA user_version=0", "DELETE FROM meta WHERE key!='gameId'", "DROP TABLE persistence",
            "ALTER TABLE slots RENAME TO old", "CREATE TABLE slots(id TEXT UNIQUE, header_json TEXT NOT NULL, saved_game_json TEXT NOT NULL, capture BLOB, capture_mime TEXT, updated_at INTEGER NOT NULL, legacy TEXT)",
            "INSERT INTO slots SELECT *, 'extra' FROM old", "DROP TABLE old")
        val copy = store.file.copyTo(File(root, "source.db"))
        val original = copy.readBytes()
        val target = SaveStore(gameId, File(root, "target.db"), File(root, "other"), "test", driver, messages, JvmSavePlatform(root))
        assertEquals(1, target.importFrom(copy).count)
        assertTrue(original.contentEquals(copy.readBytes()))
        assertEquals(json("{}"), target.read("slot-1")!!["savedGame"])
        driver.open(target.file.path).use { db ->
            db.prepare("SELECT legacy FROM slots").use { check(it.step()); assertEquals("extra", it.getText(0)) }
        }
        target.close()
    }

    @Test
    fun `WAL stays standalone during inspection`() {
        val store = fixture()
        store.close()
        store.change("PRAGMA journal_mode=WAL")
        val original = store.file.readBytes()
        val names = store.file.parentFile!!.list()!!.toSet()
        assertThrows<SaveStoreException> { store.listForLauncher() }
        assertThrows<SaveStoreException> { store.open() }
        assertTrue(original.contentEquals(store.file.readBytes()))
        assertEquals(names, store.file.parentFile!!.list()!!.toSet())
    }

    @Test
    fun `keeps a lower bound on a later leaf page failure`() {
        val store = fixture()
        store.close()
        store.change("""WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<120)
            INSERT INTO persistence SELECT 'item-'||i, json_quote(hex(zeroblob(100))) FROM n""")
        val original = store.file.readBytes()
        driver.open(store.file.path).use { db ->
            val size = pragmaLong(db, "page_size").toInt()
            db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='persistence'").use {
                check(it.step())
                val leaf = java.nio.ByteBuffer.wrap(original).getInt((it.getLong(0).toInt() - 1) * size + 8)
                original[(leaf - 1) * size] = 0
            }
        }
        store.file.writeBytes(original)
        val evidence = checkNotNull(store.listForLauncher().evidence)
        assertEquals(JsonPrimitive(1), evidence["readable"])
        assertEquals(JsonPrimitive(false), evidence["persistenceComplete"])
        assertTrue(evidence["validPersistence"]!!.jsonPrimitive.content.toInt() in 1..120)
        assertThrows<SaveStoreException> { store.setPersistence("probe", JsonPrimitive(41)) }
        assertTrue(original.contentEquals(store.file.readBytes()))
    }
}
