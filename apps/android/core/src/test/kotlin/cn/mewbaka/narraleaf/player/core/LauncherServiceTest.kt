package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import java.io.File
import kotlin.io.path.createTempDirectory
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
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

class LauncherServiceTest {
    private lateinit var root: File
    private lateinit var library: GameLibrary
    private lateinit var saves: SaveStoreRegistry
    private lateinit var service: LauncherService
    private val running = mutableSetOf<String>()
    private val messages = Translator { key, _ -> key }
    private val features = buildJsonObject { put("revealInFileManager", JsonPrimitive(false)) }

    private object Yes : InstallPrompts {
        override fun confirmReplace(existing: InstallGameFacts, incoming: InstallGameFacts, conflict: Boolean, signature: SignatureChange) = true
        override fun confirmPublisher(incoming: InstallGameFacts, publisher: String, knownTitle: String, knownFingerprint: String) = true
    }

    @BeforeEach
    fun setUp() {
        root = createTempDirectory("launcher-kt-").toFile()
        library = GameLibrary(File(root, "games"), messages)
        saves = SaveStoreRegistry(File(root, "saves"), "test", BundledSQLiteDriver(), messages)
        service = newService()
    }

    private fun newService() = LauncherService(
        library = library,
        saves = saves,
        settings = SettingsStore(File(root, "launcher-settings.json")),
        state = LibraryStateStore(File(root, "library-state.json")),
        paths = LauncherPaths(root, File(root, "games"), File(root, "saves")),
        messages = messages,
        playerVersion = "0.1.0",
        iconUrl = { gameId, variant, version -> "https://launcher.player.localhost/icons/$gameId/$variant?v=$version" },
        runningGameIds = { running },
        clock = { 1_700_000_000_000 },
    )

    @AfterEach
    fun tearDown() {
        saves.closeAll()
        root.deleteRecursively()
    }

    private var counter = 0

    private fun install(manifest: String, extra: Map<String, ByteArray> = emptyMap()) {
        val file = TestPackages.write(File(root, "in/${counter++}.nlgame"), manifest, extra)
        assertTrue(library.install(file, file.name, Yes) is InstallReport.Installed)
        service.persistLayout()
    }

    private fun game(snapshot: JsonObject, gameId: String): JsonObject =
        snapshot["games"]!!.jsonArray.map { it.jsonObject }.first { it["gameId"]!!.jsonPrimitive.content == gameId }

    private fun writeSave(gameId: String, id: String, line: String) {
        saves.get(gameId).write(
            id = JsonPrimitive(id),
            savedGame = Json.parseToJsonElement("""{"meta":{"lastSentence":"$line"},"state":{}}"""),
            capture = null,
            metadata = null,
            compatibility = null,
            playtimeSeconds = JsonPrimitive(12),
        )
    }

    private fun JsonObject.isOk() = this["ok"]!!.jsonPrimitive.boolean

    private fun JsonObject.errorCode() = this["error"]!!.jsonObject["code"]!!.jsonPrimitive.content

    @Test
    fun `snapshot describes games the way the desktop does`() {
        install(TestPackages.manifest(quickStart = false, icons = mapOf("wide" to "wide.png")), mapOf("wide.png" to byteArrayOf(1, 2, 3)))
        val snapshot = service.snapshot(features)
        assertEquals("android", snapshot["platform"]!!.jsonPrimitive.content)
        assertFalse(snapshot["saveLocation"]!!.jsonObject["changeable"]!!.jsonPrimitive.boolean)
        assertEquals(features, snapshot["features"])
        val described = game(snapshot, "@mewbaka/game")
        assertEquals(JsonNull, described["lastPlayedAt"])
        assertEquals(0, described["saveCount"]!!.jsonPrimitive.int)
        assertEquals("ok", described["saveHealth"]!!.jsonPrimitive.content)

        saves.fileFor("@mewbaka/game").apply {
            parentFile?.mkdirs()
            writeText("damaged")
        }
        assertEquals("corrupt", game(service.snapshot(features), "@mewbaka/game")["saveHealth"]!!.jsonPrimitive.content)
        assertEquals(JsonNull, described["signer"])
        val wide = described["iconUrls"]!!.jsonObject["wide"]!!.jsonPrimitive.content
        assertTrue(wide.startsWith("https://launcher.player.localhost/icons/@mewbaka/game/wide?v="), wide)
        assertFalse("tile" in described["iconUrls"]!!.jsonObject)
        // A game with wide art gets a wide tile by default.
        val tile = snapshot["layout"]!!.jsonObject["groups"]!!.jsonArray[0].jsonObject["tiles"]!!.jsonArray[0].jsonObject
        assertEquals("wide", tile["size"]!!.jsonPrimitive.content)
        // Quick start is the global default, but this game does not declare it.
        assertTrue(service.setSettings(Json.parseToJsonElement("""{"defaultLaunchMode":"quickStart"}""")).isOk())
        assertEquals("start", game(service.snapshot(features), "@mewbaka/game")["effectiveLaunchMode"]!!.jsonPrimitive.content)
    }

    @Test
    fun `validates settings and launch mode overrides, and keeps them across restarts`() {
        assertEquals("invalid_argument", service.setSettings(Json.parseToJsonElement("""{"theme":"neon"}""")).errorCode())
        assertEquals("invalid_argument", service.setSettings(Json.parseToJsonElement("""{"liveTiles":"yes"}""")).errorCode())
        assertTrue(service.setSettings(Json.parseToJsonElement("""{"theme":"dark","liveTiles":false}""")).isOk())
        install(TestPackages.manifest())
        assertEquals("not_found", service.setGameLaunchMode("@nobody/game", JsonNull).errorCode())
        assertEquals("invalid_argument", service.setGameLaunchMode("@mewbaka/game", JsonPrimitive("continue")).errorCode())
        assertTrue(service.setGameLaunchMode("@mewbaka/game", JsonPrimitive("quickStart")).isOk())

        val reloaded = newService().snapshot(features)
        assertEquals("dark", reloaded["settings"]!!.jsonObject["theme"]!!.jsonPrimitive.content)
        assertFalse(reloaded["settings"]!!.jsonObject["liveTiles"]!!.jsonPrimitive.boolean)
        assertEquals("quickStart", game(reloaded, "@mewbaka/game")["effectiveLaunchMode"]!!.jsonPrimitive.content)
    }

    @Test
    fun `plans launches with the desktop fallbacks`() {
        install(TestPackages.manifest(quickStart = false))
        fun plan(request: String) = service.planLaunch(Json.parseToJsonElement(request))

        assertEquals("start", plan("""{"gameId":"@mewbaka/game","mode":"quickStart"}""").first!!.options.mode)
        assertEquals("invalid_argument", plan("""{"gameId":"@mewbaka/game","mode":"continue"}""").second!!.errorCode())
        assertEquals("not_found", plan("""{"gameId":"@x/y","mode":"start"}""").second!!.errorCode())
        assertEquals("invalid_argument", plan("""{"gameId":"@mewbaka/game","mode":"fly"}""").second!!.errorCode())

        writeSave("@mewbaka/game", "slot-1", "first")
        Thread.sleep(5)
        writeSave("@mewbaka/game", "slot-2", "second")
        val latest = plan("""{"gameId":"@mewbaka/game","mode":"continue"}""").first!!.options
        assertEquals(LaunchOptions("continue", "slot-2"), latest)
        assertEquals("slot-1", plan("""{"gameId":"@mewbaka/game","mode":"continue","saveId":"slot-1"}""").first!!.options.saveId)

        service.recordLaunch("@mewbaka/game")
        val described = game(service.snapshot(features), "@mewbaka/game")
        assertEquals(1, described["launchCount"]!!.jsonPrimitive.int)
        assertEquals(IsoTime.fromMillis(1_700_000_000_000), described["lastPlayedAt"]!!.jsonPrimitive.content)
        assertEquals("second", described["latestLine"]!!.jsonPrimitive.content)
    }

    @Test
    fun `plans an external launch with the effective default mode`() {
        install(TestPackages.manifest(quickStart = true))
        assertTrue(service.setSettings(Json.parseToJsonElement("""{"defaultLaunchMode":"quickStart"}""")).isOk())
        assertEquals("quickStart", service.planExternalLaunch("@mewbaka/game").first!!.options.mode)

        assertTrue(service.setGameLaunchMode("@mewbaka/game", JsonPrimitive("start")).isOk())
        assertEquals("start", service.planExternalLaunch("@mewbaka/game").first!!.options.mode)
        assertEquals("not_found", service.planExternalLaunch("@missing/game").second!!.errorCode())
    }

    @Test
    fun `lists, previews and deletes saves, refusing deletes while the game runs`() {
        install(TestPackages.manifest())
        writeSave("@mewbaka/game", "slot-1", "hello")
        writeSave("@mewbaka/game", "@autosave.3", "auto")
        val slots = service.listSaves("@mewbaka/game")["value"]!!.jsonArray.map { it.jsonObject }.associateBy { it["id"]!!.jsonPrimitive.content }
        assertFalse(slots["slot-1"]!!["reserved"]!!.jsonPrimitive.boolean)
        assertEquals(JsonNull, slots["slot-1"]!!["autoSaveIndex"])
        assertEquals("hello", slots["slot-1"]!!["line"]!!.jsonPrimitive.content)
        assertTrue(slots["@autosave.3"]!!["reserved"]!!.jsonPrimitive.boolean)
        assertEquals(3, slots["@autosave.3"]!!["autoSaveIndex"]!!.jsonPrimitive.int)
        assertEquals(JsonNull, service.readSavePreview("@mewbaka/game", "slot-1")["value"])

        running += "@mewbaka/game"
        assertEquals("conflict", service.deleteSave("@mewbaka/game", "slot-1").errorCode())
        running.clear()
        assertTrue(service.deleteSave("@mewbaka/game", "slot-1")["value"]!!.jsonObject["deleted"]!!.jsonPrimitive.boolean)
        assertEquals("not_found", service.listSaves("@x/y").errorCode())
    }

    @Test
    fun `exports and imports saves through scratch files`() {
        install(TestPackages.manifest())
        writeSave("@mewbaka/game", "slot-1", "kept")
        val exported = File(root, "cache/export.nlsave")
        assertTrue(service.exportSave("@mewbaka/game", exported).isOk())
        assertEquals("mewbaka__game-", service.exportFileName("@mewbaka/game").take(14))
        assertTrue(service.deleteSave("@mewbaka/game", "slot-1").isOk())

        running += "@mewbaka/game"
        assertEquals("conflict", service.importSave("@mewbaka/game", exported).errorCode())
        running.clear()
        val imported = service.importSave("@mewbaka/game", exported)
        assertEquals(1, imported["value"]!!.jsonObject["slotCount"]!!.jsonPrimitive.int)
        assertEquals("kept", saves.get("@mewbaka/game").listHeaders().single().line)
        assertTrue(saves.backupsDirectory.listFiles()!!.isNotEmpty())

        // Another game's file is refused.
        install(TestPackages.manifest(gameId = "@mewbaka/other"))
        assertEquals("conflict", service.importSave("@mewbaka/other", exported).errorCode())
    }

    @Test
    fun `imports a valid save when the live file is damaged`() {
        install(TestPackages.manifest())
        val seed = SaveStoreRegistry(File(root, "seed-service"), "test", BundledSQLiteDriver(), messages)
        val replacement = File(root, "replacement.nlsave")
        seed.get("@mewbaka/game").apply {
            write(JsonPrimitive("slot-1"), Json.parseToJsonElement("""{"meta":{"lastSentence":"recovered"}}"""), null, null, null, null)
            exportTo(replacement)
        }
        seed.closeAll()
        val live = saves.fileFor("@mewbaka/game")
        live.parentFile.mkdirs()
        live.writeText("damaged live save")

        val result = service.importSave("@mewbaka/game", replacement)
        assertTrue(result.isOk())
        assertEquals("recovered", saves.get("@mewbaka/game").listHeaders().single().line)
        assertTrue(saves.backupsDirectory.listFiles()!!.any { it.name.endsWith(".corrupt") })
    }

    @Test
    fun `removes a game, keeping or deleting its saves and backups`() {
        install(TestPackages.manifest())
        install(TestPackages.manifest(gameId = "@mewbaka/other"))
        writeSave("@mewbaka/game", "slot-1", "a")
        writeSave("@mewbaka/other", "slot-1", "b")
        service.recordLaunch("@mewbaka/game")
        File(saves.backupsDirectory, "mewbaka__other-20240101.nlsave").apply {
            parentFile.mkdirs()
            saves.get("@mewbaka/other").exportTo(this)
        }

        val kept = service.removeGame("@mewbaka/game", deleteSaves = false)["value"]!!.jsonObject
        assertFalse(kept["savesDeleted"]!!.jsonPrimitive.boolean)
        assertTrue(saves.fileFor("@mewbaka/game").exists())
        assertNull(library.get("@mewbaka/game"))

        val deleted = service.removeGame("@mewbaka/other", deleteSaves = true)["value"]!!.jsonObject
        assertTrue(deleted["savesDeleted"]!!.jsonPrimitive.boolean)
        assertFalse(saves.fileFor("@mewbaka/other").exists())
        assertTrue(saves.backupsDirectory.listFiles()!!.none { it.name.startsWith("mewbaka__other-") })
        assertEquals(0, service.snapshot(features)["layout"]!!.jsonObject["groups"]!!.jsonArray.size)
        assertEquals("not_found", service.removeGame("@mewbaka/other", deleteSaves = false).errorCode())

        // Reinstalling starts from a clean history.
        install(TestPackages.manifest())
        assertEquals(0, game(service.snapshot(features), "@mewbaka/game")["launchCount"]!!.jsonPrimitive.int)
    }

    @Test
    fun `stores the layout the page sends after fitting it`() {
        install(TestPackages.manifest())
        install(TestPackages.manifest(gameId = "@mewbaka/other"))
        val stored = service.setLayout(
            Json.parseToJsonElement("""{"groups":[{"id":"x","name":" Fav ","tiles":[{"gameId":"@mewbaka/other","size":"large"},{"gameId":"@ghost/game"}]}]}"""),
        )["value"]!!.jsonObject
        val group = stored["groups"]!!.jsonArray.single().jsonObject
        assertEquals("Fav", group["name"]!!.jsonPrimitive.content)
        assertEquals(listOf("@mewbaka/other", "@mewbaka/game"), group["tiles"]!!.jsonArray.map { it.jsonObject["gameId"]!!.jsonPrimitive.content })
        assertEquals(stored, newService().snapshot(features)["layout"])
        assertEquals("invalid_argument", service.setLayout(JsonPrimitive(3)).errorCode())
    }

    @Test
    fun `reads settings and state files forgivingly`() {
        File(root, "launcher-settings.json").writeText("""{"defaultLaunchMode":"warp","theme":"light","liveTiles":1}""")
        File(root, "library-state.json").writeText("""{"games":{"@a/b":{"launchCount":-4,"lastPlayedAt":"yesterday","launchModeOverride":"quickStart"}},"layout":[1]}""")
        assertEquals(LauncherSettings(theme = "light"), SettingsStore(File(root, "launcher-settings.json")).get())
        val state = LibraryStateStore(File(root, "library-state.json"))
        assertEquals(GameLibraryState(null, 0, "quickStart"), state.get("@a/b"))
        assertNull(state.getLayout())
        File(root, "launcher-settings.json").writeText("not json")
        val store = SettingsStore(File(root, "launcher-settings.json"))
        assertEquals(LauncherSettings(), store.get())
        val backup = store.recovery()?.backupPath
        assertTrue(backup?.isFile == true)
        assertTrue(backup!!.name.contains(".corrupt-"))
        assertEquals("not json", backup.readText())
        assertEquals(LauncherSettings(), SettingsStore(File(root, "launcher-settings.json")).get())
        assertNull(SettingsStore(File(root, "launcher-settings.json")).recovery())
    }
}
