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
        override val installId = "install"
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
        api = HostApi(saves, File(root, "logs"), "0.1.0") { "install" }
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
        assertEquals(listOf(
            "saves.file", "saves.capture", "persistence.store", "launch.quickStart",
            "saves.getWriteStatus", "saves.closeOperation", "saves.listPendingWrites", "saves.acknowledgeWrite",
        ), capabilities)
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
    fun `a lost first reply is queryable across sessions without replaying the request`() {
        val lookup = """{"operationId":"boot-1"}"""
        val params = """{"id":"slot","savedGame":{},"operationId":"boot-1"}"""
        assertEquals(JsonNull, call("saves.getOperation", lookup).result())
        assertEquals("invalid_argument", call("saves.write", """{"savedGame":{},"operationId":7}""").errorCode())
        assertEquals(JsonPrimitive(true), call("saves.write", params).result().jsonObject["written"])
        saves.closeAll()
        saves = SaveStoreRegistry(File(root, "saves"), "0.1.0", BundledSQLiteDriver(), { key, _ -> key }, JvmSavePlatform(root))
        api = HostApi(saves, File(root, "logs"), "0.1.0") { "install" }
        val receipt = call("saves.getOperation", lookup).result().jsonObject
        assertEquals(JsonPrimitive("COMPLETE"), receipt["phase"])
        assertEquals(JsonPrimitive("matches"), receipt["current"])
        assertEquals(JsonNull, call("saves.getOperation", lookup, Session(manifest(gameId = "@other/game"))).result())
        assertEquals("conflict", call("saves.write", params).errorCode())
        call("saves.delete", """{"id":"slot"}""")
        assertEquals(JsonPrimitive("changed"), call("saves.getOperation", lookup).result().jsonObject["current"])
        assertEquals("conflict", call("saves.write", params).errorCode())
        assertTrue(call("saves.list").result().jsonArray.isEmpty())
    }

    @Test
    fun `permission and unsupported refusals remain distinct for persistent first writes`() {
        for ((failure, code, key) in listOf(
            Triple(Publication.PERMISSION, "denied", "errors.noPermission"),
            Triple(Publication.UNSUPPORTED, "unsupported", "errors.saveUnsupported"),
        )) {
            val dir = File(root, code)
            val platform = object : JvmSavePlatform(dir) {
                override fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?) = failure
            }
            saves = SaveStoreRegistry(File(dir, "saves"), "test", BundledSQLiteDriver(), { k, _ -> k }, platform)
            api = HostApi(saves, File(dir, "logs"), "test") { "install" }
            val response = call("persistence.setValue", """{"key":"k","value":1,"operationId":"a"}""")
            assertEquals(code, response.errorCode())
            assertEquals(JsonPrimitive(key), response.getValue("error").jsonObject["message"])
            val result = call("saves.getOperation", """{"operationId":"a"}""").result().jsonObject
            assertEquals(JsonPrimitive(failure.name), result["refusal"])
            assertEquals(JsonPrimitive("RETAINED"), result["phase"])
            assertFalse(saves.fileFor(session.gameId).exists())
        }
    }

    @Test
    fun `write recovery validates exact shapes before touching storage`() {
        for (method in listOf("saves.getWriteStatus", "saves.closeOperation", "saves.acknowledgeWrite")) {
            for (params in listOf(null, "null", "1", "[]", "{}", """{"operationId":"a","extra":0}""",
                """{"operationId":null}""", """{"operationId":1}""", """{"operationId":""}""",
                """{"operationId":" a"}""", """{"operationId":"a/b"}""", """{"operationId":"${"x".repeat(129)}"}""",
            )) assertEquals("invalid_argument", call(method, params).errorCode())
        }
        for (params in listOf(null, "null", "[]", """{"installation":"b"}""")) {
            assertEquals("invalid_argument", call("saves.listPendingWrites", params).errorCode())
        }
        val probe = """{"operationId":"${"A".repeat(128)}"}"""
        assertEquals(JsonPrimitive("unseen"), call("saves.getWriteStatus", probe).result().jsonObject["state"])
        assertTrue(call("saves.listPendingWrites", "{}").result().jsonArray.isEmpty())
        assertTrue(root.listFiles()!!.isEmpty())
    }

    @Test
    fun `reopened page gets only real targets with their exact IDs and distinct kinds`() {
        val other = Session(manifest())
        val lookup = """{"operationId":"Op_19.A-b"}"""
        val slot = """{"id":"\ufeff 序章 \u00a0","savedGame":{"data":"private"},"operationId":"Op_19.A-b"}"""
        val key = """{"key":" flag ","value":false,"operationId":"ref.2"}"""
        val late = """{"operationId":"late"}"""
        assertEquals("conflict", call("saves.acknowledgeWrite", lookup).errorCode())
        assertEquals(JsonPrimitive("closed"), call("saves.closeOperation", late, other).result().jsonObject["state"])
        assertEquals(JsonNull, call("saves.acknowledgeWrite", late).result())
        assertEquals("conflict", call("saves.write", slot.replace("Op_19.A-b", "late")).errorCode())
        assertEquals("invalid_argument", call("saves.write", slot.replace("序章", "\\u001c序章")).errorCode())
        assertEquals(JsonPrimitive(true), call("saves.write", slot).result().jsonObject["written"])
        assertEquals(JsonNull, call("persistence.setValue", key, other).result())
        val second = slot.replace("Op_19.A-b", "op_19.a-b")
        assertEquals(JsonPrimitive(true), call("saves.write", second).result().jsonObject["written"])
        val rows = call("saves.listPendingWrites", "{}", Session(manifest())).result().jsonArray
        assertEquals(3, rows.size)
        assertEquals(Json.parseToJsonElement("""[
            {"operationId":"Op_19.A-b","kind":"slot","target":"序章","state":"ended"},
            {"operationId":"op_19.a-b","kind":"slot","target":"序章","state":"ended"},
            {"operationId":"ref.2","kind":"persistence","target":" flag ","state":"ended"}
        ]""").jsonArray.toSet(), rows.toSet())
        assertEquals(Json.parseToJsonElement("""{"operationId":"Op_19.A-b","state":"ended"}"""),
            call("saves.closeOperation", lookup).result())
        repeat(2) { assertEquals(JsonNull, call("saves.acknowledgeWrite", lookup, other).result()) }
        assertEquals(2, call("saves.listPendingWrites", "{}").result().jsonArray.size)
        assertEquals("conflict", call("persistence.setValue", key.replace("ref.2", "Op_19.A-b")).errorCode())
        assertEquals("conflict", call("saves.write", slot).errorCode())
        assertEquals(JsonPrimitive("COMPLETE"), call("saves.getOperation", lookup).result().jsonObject["phase"])
        assertEquals(JsonNull, call("saves.getOperation", """{"operationId":"ref.2"}""").result())
        assertEquals(JsonPrimitive(false), call("persistence.getValue", """{"key":" flag "}""").result())
        assertEquals(0, session.closed + session.restarted + other.closed + other.restarted)
    }

    @Test
    fun `a busy session cannot claim a live request and diagnostics stay local`() {
        val query = """{"operationId":"held"}"""
        val observer = Session(manifest())
        val platform = object : JvmSavePlatform(root) {
            override fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?): Publication {
                assertEquals("conflict", call("saves.closeOperation", query, observer).errorCode())
                assertEquals("conflict", call("saves.listPendingWrites", "{}", observer).errorCode())
                assertEquals("conflict", call("saves.acknowledgeWrite", query, observer).errorCode())
                return super.publish(temporary, sealed, target, original)
            }
        }
        saves = SaveStoreRegistry(File(root, "saves"), "test", BundledSQLiteDriver(), { k, params -> "$k $params" }, platform)
        api = HostApi(saves, File(root, "logs"), "test") { "install" }
        assertEquals(JsonNull, call("persistence.setValue", """{"key":"k","value":1,"operationId":"held"}""").result())
        assertEquals(JsonPrimitive("ended"), call("saves.closeOperation", query, observer).result().jsonObject["state"])
        assertEquals(JsonNull, call("persistence.setValue", """{"key":"k","value":2,"operationId":"next"}""").result())
        val journal = File(saves.fileFor(session.gameId).path + "-journal")
        journal.writeText("retained")
        val response = call("persistence.setValue", """{"key":"k","value":3,"operationId":"later"}""")
        assertEquals("conflict", response.errorCode())
        assertFalse(response.toString().contains(root.path))
        assertEquals("retained", journal.readText())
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
