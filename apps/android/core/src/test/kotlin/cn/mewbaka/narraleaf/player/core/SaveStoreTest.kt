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

    @BeforeEach
    fun setUp() {
        root = createTempDirectory("nlsave-kt-").toFile()
        registry = SaveStoreRegistry(File(root, "saves"), "test", driver, messages)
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
        val seed = SaveStoreRegistry(File(root, "seed"), "test", driver, messages)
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
        val other = SaveStoreRegistry(File(root, "other"), "test", driver, messages).get("@someone/else")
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
        val mine = File(backups, "a__b-2026-12-05_00-00-00-000-abc123.nlsave").also { store.exportTo(it) }
        val theirs = File(backups, "a__b-extra-2026-12-05_00-00-00-000-def456.nlsave").also { neighbour.exportTo(it) }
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
        store.exportTo(File(out, "android.nlsave"))
    }
}
