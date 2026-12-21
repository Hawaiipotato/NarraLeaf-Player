package cn.mewbaka.narraleaf.player.core

import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import java.io.File
import kotlin.io.path.createTempDirectory
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class GameLibraryTest {
    private lateinit var root: File
    private lateinit var library: GameLibrary

    private class Prompts(var answer: Boolean = true) : InstallPrompts {
        val replaces = mutableListOf<Pair<Boolean, SignatureChange>>()
        val publishers = mutableListOf<String>()
        override fun confirmReplace(existing: InstallGameFacts, incoming: InstallGameFacts, conflict: Boolean, signature: SignatureChange): Boolean {
            replaces += conflict to signature
            return answer
        }
        override fun confirmPublisher(incoming: InstallGameFacts, publisher: String, knownTitle: String, knownFingerprint: String): Boolean {
            publishers += "$publisher:$knownTitle:$knownFingerprint"
            return answer
        }
    }

    @BeforeEach
    fun setUp() {
        root = createTempDirectory("library-kt-").toFile()
        library = GameLibrary(File(root, "games"), { key, params -> if (params.isEmpty()) key else "$key $params" })
    }

    @AfterEach
    fun tearDown() {
        root.deleteRecursively()
    }

    private var counter = 0

    private fun pkg(manifest: String = TestPackages.manifest(), signWith: TestKey? = null, omit: Set<String> = emptySet(), extra: Map<String, ByteArray> = emptyMap(), indexGameId: String? = null): File =
        TestPackages.write(File(root, "in/${counter++}.nlgame"), manifest, extra, signWith, omit, indexGameId)

    private fun install(file: File, prompts: InstallPrompts = Prompts()) = library.install(file, file.name, prompts)

    @Test
    fun `installs, reinstalls and updates`() {
        val first = install(pkg()) as InstallReport.Installed
        assertEquals("installed", first.action)
        val game = library.get("@mewbaka/game")!!
        assertTrue(File(game.installDir, "renderer.js").isFile)
        assertEquals(listOf("@mewbaka/game"), library.list().map { it.gameId })

        val prompts = Prompts()
        assertEquals("reinstalled", (install(pkg(), prompts) as InstallReport.Installed).action)
        assertEquals("updated", (install(pkg(TestPackages.manifest(version = "1.1.0")), prompts) as InstallReport.Installed).action)
        assertEquals(listOf(false to SignatureChange.NONE, false to SignatureChange.NONE), prompts.replaces)
        assertEquals("1.1.0", library.get("@mewbaka/game")!!.manifest.version)
    }

    @Test
    fun `flags a different title or author as a conflict and keeps the old version when cancelled`() {
        install(pkg())
        val prompts = Prompts(answer = false)
        val report = install(pkg(TestPackages.manifest(title = "Other", version = "2.0.0")), prompts)
        assertEquals("cancelled", (report as InstallReport.Failed).error.code)
        assertEquals(listOf(true to SignatureChange.NONE), prompts.replaces)
        assertEquals("1.0.0", library.get("@mewbaka/game")!!.manifest.version)
    }

    @Test
    fun `pins the signing key and warns when it changes or disappears`() {
        val key = TestKeys.generate()
        install(pkg(signWith = key))
        assertEquals(key.publicKey, library.get("@mewbaka/game")!!.current.signer?.publicKey)

        val prompts = Prompts()
        install(pkg(TestPackages.manifest(title = "Renamed"), signWith = key), prompts)
        assertEquals(listOf(false to SignatureChange.SAME), prompts.replaces)

        val changed = Prompts(answer = false)
        install(pkg(signWith = TestKeys.generate()), changed)
        assertEquals(listOf(true to SignatureChange.CHANGED), changed.replaces)

        val removed = Prompts(answer = false)
        install(pkg(), removed)
        assertEquals(listOf(true to SignatureChange.REMOVED), removed.replaces)
        assertEquals(key.publicKey, library.get("@mewbaka/game")!!.current.signer?.publicKey)
    }

    @Test
    fun `warns before a new game borrows a signed publisher segment`() {
        val key = TestKeys.generate()
        install(pkg(TestPackages.manifest(gameId = "@mewbaka/first", title = "First"), signWith = key))
        val prompts = Prompts(answer = false)
        val report = install(pkg(TestPackages.manifest(gameId = "@mewbaka/second")), prompts)
        assertEquals("cancelled", (report as InstallReport.Failed).error.code)
        assertEquals(1, prompts.publishers.size)
        assertTrue(prompts.publishers.single().startsWith("mewbaka:First:"))

        val sameKey = Prompts()
        install(pkg(TestPackages.manifest(gameId = "@mewbaka/third"), signWith = key), sameKey)
        assertTrue(sameKey.publishers.isEmpty())
        assertNull(library.get("@mewbaka/second"))
        assertNotNull(library.get("@mewbaka/third"))
    }

    @Test
    fun `refuses packages it cannot run`() {
        val missing = install(pkg(omit = setOf("renderer.js"))) as InstallReport.Failed
        assertEquals("invalid_argument", missing.error.code)
        assertTrue(missing.error.message.contains("renderer.js"))
        val newer = install(pkg(TestPackages.manifest(hostApi = 2))) as InstallReport.Failed
        assertEquals("unsupported", newer.error.code)
        val notPackage = install(File(root, "x.nlgame").apply { writeText("nope, not a package") }) as InstallReport.Failed
        assertEquals("errors.notPackage", notPackage.error.message)
        assertTrue(library.list().isEmpty())
    }

    @Test
    fun `leaves nothing behind when a file fails its checksum`() {
        val file = pkg()
        val bytes = file.readBytes()
        val offset = PackageFormat.locate(GamePackage.read(file).index).first { it.entry.path == "renderer.js" }.offset.toInt()
        bytes[offset] = (bytes[offset].toInt() xor 1).toByte()
        file.writeBytes(bytes)
        val report = install(file) as InstallReport.Failed
        assertEquals("io_error", report.error.code)
        assertNull(library.get("@mewbaka/game"))
        val versions = File(root, "games/mewbaka__game/versions")
        assertTrue(versions.listFiles().isNullOrEmpty())
    }

    @Test
    fun `refuses a package whose manifest names another game than its index while the prompt was open`() {
        val key = TestKeys.generate()
        install(pkg(signWith = key))
        val file = pkg(TestPackages.manifest(version = "2.0.0"), signWith = key)
        // What the player finds on disk once the confirm dialog is answered: the same key signs it
        // and its index still names the game that was read, but its manifest belongs to another one.
        val other = pkg(
            TestPackages.manifest(gameId = "@mewbaka/other"),
            signWith = key,
            indexGameId = "@mewbaka/game",
        )
        val swapping = object : InstallPrompts {
            override fun confirmReplace(existing: InstallGameFacts, incoming: InstallGameFacts, conflict: Boolean, signature: SignatureChange): Boolean {
                other.copyTo(file, overwrite = true)
                return true
            }
            override fun confirmPublisher(incoming: InstallGameFacts, publisher: String, knownTitle: String, knownFingerprint: String) = true
        }
        val report = install(file, swapping) as InstallReport.Failed
        assertEquals("invalid_argument", report.error.code)
        assertEquals(listOf("@mewbaka/game"), library.list().map { it.gameId })
        assertEquals("1.0.0", library.get("@mewbaka/game")!!.manifest.version)
    }

    @Test
    fun `refuses a same-key package whose manifest changes while the prompt is open`() {
        val key = TestKeys.generate()
        install(pkg(TestPackages.manifest(version = "1.0.0", title = "Approved Game"), signWith = key))
        val file = pkg(TestPackages.manifest(version = "2.0.0", title = "Approved Game"), signWith = key)
        val replacement = pkg(TestPackages.manifest(version = "2.0.0", title = "Swapped Game"), signWith = key)
        val swapping = object : InstallPrompts {
            override fun confirmReplace(existing: InstallGameFacts, incoming: InstallGameFacts, conflict: Boolean, signature: SignatureChange): Boolean {
                replacement.copyTo(file, overwrite = true)
                return true
            }
            override fun confirmPublisher(incoming: InstallGameFacts, publisher: String, knownTitle: String, knownFingerprint: String) = true
        }
        val report = install(file, swapping) as InstallReport.Failed
        assertEquals("invalid_argument", report.error.code)
        assertEquals("1.0.0", library.get("@mewbaka/game")!!.manifest.version)
        assertEquals("Approved Game", library.get("@mewbaka/game")!!.manifest.title)
        assertTrue(File(root, "games/mewbaka__game/versions").listFiles()!!.none { it.name.startsWith(".staging-") })
    }

    @Test
    fun `refuses a same-key package whose body changes while the prompt is open`() {
        val key = TestKeys.generate()
        val manifest = TestPackages.manifest(version = "2.0.0")
        install(pkg(TestPackages.manifest(version = "1.0.0"), signWith = key))
        val file = pkg(manifest, signWith = key)
        val replacement = pkg(manifest, signWith = key, extra = mapOf("renderer.js" to "tampered body".toByteArray()))
        val swapping = object : InstallPrompts {
            override fun confirmReplace(existing: InstallGameFacts, incoming: InstallGameFacts, conflict: Boolean, signature: SignatureChange): Boolean {
                replacement.copyTo(file, overwrite = true)
                return true
            }
            override fun confirmPublisher(incoming: InstallGameFacts, publisher: String, knownTitle: String, knownFingerprint: String) = true
        }
        val report = install(file, swapping) as InstallReport.Failed
        assertEquals("invalid_argument", report.error.code)
        assertEquals("1.0.0", library.get("@mewbaka/game")!!.manifest.version)
    }

    @Test
    fun `cleans up old versions, serves icons from inside the install and removes games`() {
        install(pkg(TestPackages.manifest(icons = mapOf("tile" to "assets/tile.png", "wide" to "assets/missing.png")), extra = mapOf("assets/tile.png" to byteArrayOf(1, 2, 3))))
        install(pkg(TestPackages.manifest(version = "2.0.0", icons = mapOf("tile" to "assets/tile.png")), extra = mapOf("assets/tile.png" to byteArrayOf(4))))
        val versions = File(root, "games/mewbaka__game/versions")
        assertEquals(2, versions.listFiles()!!.size)
        library.cleanupOldVersions()
        assertEquals(listOf(library.get("@mewbaka/game")!!.current.installId), versions.listFiles()!!.map { it.name })
        assertTrue(library.iconFile("@mewbaka/game", "tile")!!.readBytes().contentEquals(byteArrayOf(4)))
        assertNull(library.iconFile("@mewbaka/game", "wide"))
        assertTrue(library.remove("@mewbaka/game"))
        assertFalse(library.remove("@mewbaka/game"))
        assertTrue(library.list().isEmpty())
    }

    @Test
    fun `refuses a package swapped for another of the publisher's games while the prompt was open`() {
        val key = TestKeys.generate()
        install(pkg(signWith = key))
        val file = pkg(TestPackages.manifest(version = "2.0.0"), signWith = key)
        // What the player finds on disk once the confirm dialog is answered: another game from the
        // same publisher, so the same key signs it.
        val other = pkg(TestPackages.manifest(gameId = "@mewbaka/other"), signWith = key)
        val swapping = object : InstallPrompts {
            override fun confirmReplace(existing: InstallGameFacts, incoming: InstallGameFacts, conflict: Boolean, signature: SignatureChange): Boolean {
                other.copyTo(file, overwrite = true)
                return true
            }
            override fun confirmPublisher(incoming: InstallGameFacts, publisher: String, knownTitle: String, knownFingerprint: String) = true
        }
        val report = install(file, swapping) as InstallReport.Failed
        assertEquals("invalid_argument", report.error.code)
        assertEquals(listOf("@mewbaka/game"), library.list().map { it.gameId })
        assertEquals("1.0.0", library.get("@mewbaka/game")!!.manifest.version)
    }

    @Test
    fun `auto-launches only a single successful external package`() {
        val installed = InstallReport.Installed("one.nlgame", "@mewbaka/game", "Game", "1.0.0", "installed")
        val failed = InstallReport.Failed("two.nlgame", LauncherError("invalid_argument", "bad"))
        assertEquals("@mewbaka/game", GameLibrary.autoLaunchTarget(listOf(installed)))
        assertNull(GameLibrary.autoLaunchTarget(listOf(installed, installed)))
        assertNull(GameLibrary.autoLaunchTarget(listOf(installed, failed)))
        assertNull(GameLibrary.autoLaunchTarget(listOf(failed)))
        assertNull(GameLibrary.autoLaunchTarget(emptyList()))
    }

    @Test
    fun `reads a current_json written by the desktop Player`() {
        val desktop = """
            {
              "schemaVersion": 1,
              "gameId": "@narraleaf/fixture",
              "version": "1.0.0",
              "installId": "1.0.0-mi3k2x-a1b2c3",
              "installedAt": "2026-12-02T10:00:00.000Z",
              "packageName": "fixture.nlgame",
              "packageBytes": 1234,
              "signer": null
            }
        """.trimIndent()
        val current = GameLibrary.parseCurrent(desktop.toByteArray())
        assertEquals("1.0.0-mi3k2x-a1b2c3", current.installId)
        assertNull(current.signer)
        assertEquals(Json.parseToJsonElement(desktop), GameLibrary.encodeCurrent(current))
    }

    @Test
    fun `reinstall changes admission identity while concurrent pages share current installation`() {
        val messages = Translator { key, _ -> key }
        val saves = SaveStoreRegistry(File(root, "saves"), "test", BundledSQLiteDriver(), messages, JvmSavePlatform(root))
        library = GameLibrary(File(root, "games"), messages, saves)
        val game = "@mewbaka/game"
        fun page() = saves.forInstallation(game, library.get(game)!!.current.installId, library::currentInstallation)
        install(pkg())
        val a = page()
        val b = page()
        a.setPersistence("one", JsonPrimitive(1), "old")
        b.closeOperation("closed")
        assertEquals("old", b.pendingWrites().single().operationId)
        a.setPersistence("two", JsonPrimitive(2), "also-old")
        install(pkg())
        val c = page()
        assertTrue(c.pendingWrites().isEmpty())
        assertThrows<SaveStoreException> { a.pendingWrites() }
        assertThrows<SaveStoreException> { b.closeOperation("fresh") }
        assertThrows<SaveStoreException> { a.setPersistence("one", JsonPrimitive(3), "fresh") }
        assertEquals(WriteState.CLOSED, c.closeOperation("old"))
        assertEquals(WriteState.CLOSED, c.closeOperation("closed"))
        assertThrows<SaveStoreException> { c.setPersistence("one", JsonPrimitive(3), "old") }
        assertThrows<SaveStoreException> { c.setPersistence("one", JsonPrimitive(3), "closed") }
        assertEquals(JsonPrimitive(1), c.getPersistence("one"))
        c.setPersistence("three", JsonPrimitive(3), "fresh")
        assertTrue(library.remove(game))
        assertThrows<SaveStoreException> { c.acknowledgeWrite("fresh") }
    }
}
