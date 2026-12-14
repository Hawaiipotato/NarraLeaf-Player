package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import java.io.File
import kotlin.io.path.createTempDirectory
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class HostApiTest {
    private lateinit var root: File
    private lateinit var saves: SaveStoreRegistry
    private lateinit var api: HostApi

    private class Session(override val manifest: GameManifest, override val launchOptions: LaunchOptions = LaunchOptions("start")) : GameSession {
        override val gameId: String get() = manifest.gameId
        var closed = 0
        var restarted = 0
        override fun close() { closed += 1 }
        override fun restart() { restarted += 1 }
    }

    private fun manifest(quickStart: Boolean = true, gameId: String = "@mewbaka/game") =
        GameManifests.parse(Json.parseToJsonElement(TestPackages.manifest(gameId = gameId, quickStart = quickStart)))

    private lateinit var session: Session

    @BeforeEach
    fun setUp() {
        root = createTempDirectory("hostapi-kt-").toFile()
        saves = SaveStoreRegistry(File(root, "saves"), "0.1.0", BundledSQLiteDriver(), { key, _ -> key }, JvmSavePlatform(root))
        api = HostApi(saves, File(root, "logs"), "0.1.0")
        session = Session(manifest())
    }

    @AfterEach
    fun tearDown() {
        saves.closeAll()
        root.deleteRecursively()
    }

    private fun call(method: String?, params: String? = null, on: GameSession = session): JsonObject =
        api.dispatch(on, method, params?.let { Json.parseToJsonElement(it) })

    private fun JsonObject.errorCode(): String? = (this["error"] as? JsonObject)?.get("code")?.jsonPrimitive?.content

    private fun JsonObject.result(): JsonElement = this["result"]!!

    @Test
    fun `reports the protocol and the Android capabilities`() {
        val info = call("host.info").result().jsonObject
        assertEquals(1, info["protocol"]!!.jsonPrimitive.content.toInt())
        assertEquals("android", info["platform"]!!.jsonPrimitive.content)
        val capabilities = info["capabilities"]!!.jsonArray.map { it.jsonPrimitive.content }
        assertEquals(listOf("saves.file", "saves.capture", "persistence.store", "launch.quickStart"), capabilities)
        val withoutQuickStart = call("host.info", on = Session(manifest(quickStart = false))).result().jsonObject
        assertFalse(withoutQuickStart["capabilities"]!!.jsonArray.any { it.jsonPrimitive.content == "launch.quickStart" })
    }

    @Test
    fun `returns the launch options of this session`() {
        val continuing = Session(manifest(), LaunchOptions("continue", "slot-1"))
        assertEquals(Json.parseToJsonElement("""{"mode":"continue","saveId":"slot-1"}"""), call("launch.options", on = continuing).result())
    }

    @Test
    fun `rejects saves_write without a savedGame before touching the store`() {
        assertEquals("invalid_argument", call("saves.write", """{"id":"slot-1"}""").errorCode())
        assertFalse(saves.hasFile(session.gameId))
    }

    @Test
    fun `writes, lists, reads and deletes through the game's own store`() {
        assertEquals(Json.parseToJsonElement("""{"written":true}"""), call("saves.write", """{"id":"slot-1","savedGame":{"meta":{"lastSentence":"Hi"}}}""").result())
        val headers = call("saves.list").result().jsonArray
        assertEquals("slot-1", headers.single().jsonObject["id"]!!.jsonPrimitive.content)
        assertFalse("user" in headers.single().jsonObject)
        val record = call("saves.read", """{"id":"slot-1"}""").result().jsonObject
        assertEquals("save", record["metadata"]!!.jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals(JsonNull, call("saves.readPreview", """{"id":"slot-1"}""").result())
        assertEquals(JsonNull, call("saves.read", """{"id":"missing"}""").result())
        assertEquals(Json.parseToJsonElement("""{"deleted":true}"""), call("saves.delete", """{"id":"slot-1"}""").result())
        assertEquals(Json.parseToJsonElement("""{"deleted":false}"""), call("saves.delete", """{"id":"slot-1"}""").result())
    }

    @Test
    fun `ignores a gameId smuggled into the request`() {
        call("saves.write", """{"gameId":"@other/game","id":"slot-1","savedGame":{}}""")
        call("persistence.setValue", """{"gameId":"@other/game","key":"k","value":1}""")
        assertTrue(saves.hasFile("@mewbaka/game"))
        assertFalse(saves.hasFile("@other/game"))
    }

    @Test
    fun `maps persistence methods`() {
        assertEquals(JsonNull, call("persistence.setValue", """{"key":"k","value":{"a":[1,2]}}""").result())
        assertEquals(Json.parseToJsonElement("""{"a":[1,2]}"""), call("persistence.getValue", """{"key":"k"}""").result())
        assertEquals(setOf("k"), call("persistence.getAll").result().jsonObject.keys)
        assertEquals("invalid_argument", call("persistence.setValue", """{"key":"k"}""").errorCode())
        call("persistence.removeValue", """{"key":"k"}""")
        assertEquals(JsonNull, call("persistence.getValue", """{"key":"k"}""").result())
    }

    @Test
    fun `answers what Android cannot do without pretending`() {
        assertEquals("unsupported", call("progress.read").errorCode())
        assertEquals("unsupported", call("progress.write", "{}").errorCode())
        assertEquals("unsupported", call("window.setScale", """{"scale":2}""").errorCode())
        assertEquals(JsonPrimitive(true), call("window.getFullscreen").result())
        assertEquals(JsonPrimitive(1), call("window.getScale").result())
        assertEquals("invalid_argument", call("window.setFullscreen", """{"fullscreen":"yes"}""").errorCode())
        assertEquals("unsupported", call("screenshot.save").result().jsonObject["outcome"]!!.jsonPrimitive.content)
        assertEquals("unsupported", call("wat.nope", "{}").errorCode())
        assertEquals("invalid_argument", call(null).errorCode())
        assertEquals("invalid_argument", call("saves.read", "[1]").errorCode())
    }

    @Test
    fun `closes and restarts through the session`() {
        call("app.close")
        call("app.restart")
        assertEquals(1, session.closed)
        assertEquals(1, session.restarted)
    }

    @Test
    fun `writes validated log lines to the game's log`() {
        assertEquals("invalid_argument", call("log.write", """{"level":"debug","message":"x"}""").errorCode())
        assertEquals("invalid_argument", call("log.write", """{"level":"info","message":""}""").errorCode())
        assertEquals(JsonNull, call("log.write", """{"level":"warning","message":"careful"}""").result())
        assertTrue(File(root, "logs/mewbaka__game.log").readText().contains("[warning] careful"))
    }
}
