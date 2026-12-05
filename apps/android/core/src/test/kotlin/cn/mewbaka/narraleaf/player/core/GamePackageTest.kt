package cn.mewbaka.narraleaf.player.core

import java.io.File
import java.nio.file.Files
import kotlin.io.path.createTempDirectory
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class GamePackageTest {
    private lateinit var root: File

    @BeforeEach
    fun setUp() {
        root = createTempDirectory("nlgame-kt-").toFile()
    }

    @AfterEach
    fun tearDown() {
        root.deleteRecursively()
    }

    private fun assertCode(code: PackageErrorCode, block: () -> Unit) {
        val error = assertThrows<PlayerPackageException> { block() }
        assertEquals(code, error.code, error.message)
    }

    @Test
    fun `reads the committed minimal fixture byte for byte`() {
        assertEquals(
            "82511bedb69d0980a62b8054ec4dd247cd31cd19478127063958fb55b94e257e",
            sha256Hex(Fixtures.minimal.readBytes()),
        )
        val read = GamePackage.read(Fixtures.minimal)
        assertEquals("@narraleaf/fixture", read.manifest.gameId)
        assertEquals("Fixture Game", read.manifest.title)
        assertEquals("#40a8c4", read.manifest.accentColor)
        assertTrue(read.manifest.quickStart)
        assertEquals(listOf("manifest.json", "assets/hello.txt", "index.html", "player.js"), read.index.files.map { it.path })
        assertNull(read.signer)
    }

    @Test
    fun `extracts the minimal fixture to the same bytes as its source directory`() {
        val out = File(root, "out")
        val result = GamePackage.extract(Fixtures.minimal, out)
        assertEquals(4, result.extractedCount)
        for (path in listOf("manifest.json", "assets/hello.txt", "index.html", "player.js")) {
            assertTrue(
                File(Fixtures.minimalSource, path).readBytes().contentEquals(File(out, path).readBytes()),
                "$path differs from the fixture source",
            )
        }
    }

    @Test
    fun `reads a package written by Studio's export pipeline`() {
        assertEquals(
            "19bf9f0f36a63cac3b97e041fc9b9b224d002f2b9d32f99c8e11450f5bb17a8e",
            sha256Hex(Fixtures.studioExport.readBytes()),
        )
        val read = GamePackage.read(Fixtures.studioExport)
        assertEquals("@narraleaf/studio-export", read.manifest.gameId)
        assertTrue(read.manifest.quickStart)
        assertEquals(
            listOf("manifest.json", "assets/hello.txt", "index.html", "pack.json", "player.js"),
            read.index.files.map { it.path },
        )
    }

    @Test
    fun `reads the signed fixture and its fingerprint`() {
        assertEquals(
            "617c18b26f32904bb561c70307e9d4c305f9a7c5b01a2fbd2e1ac17a8579e0d0",
            sha256Hex(Fixtures.minimalSigned.readBytes()),
        )
        val read = GamePackage.read(Fixtures.minimalSigned)
        assertEquals(PackageSigner(Fixtures.SIGNED_PUBLIC_KEY, Fixtures.SIGNED_FINGERPRINT), read.signer)
        val extracted = GamePackage.extract(Fixtures.minimalSigned, File(root, "out"))
        assertEquals(Fixtures.SIGNED_FINGERPRINT, extracted.signer?.fingerprint)
    }

    @Test
    fun `rejects an edit to file bytes at extraction`() {
        val bytes = Fixtures.minimal.readBytes()
        val read = GamePackage.read(Fixtures.minimal)
        val hello = PackageFormat.locate(read.index).first { it.entry.path == "assets/hello.txt" }
        bytes[hello.offset.toInt()] = (bytes[hello.offset.toInt()].toInt() xor 0x01).toByte()
        val target = File(root, "edited.nlgame").apply { writeBytes(bytes) }
        GamePackage.read(target) // the manifest is intact, so describing it still works
        assertCode(PackageErrorCode.CHECKSUM_MISMATCH) { GamePackage.extract(target, File(root, "out")) }
    }

    @Test
    fun `catches a manifest edited in the body before anything shows its title`() {
        val bytes = Fixtures.minimal.readBytes()
        bytes[PackageFormat.BODY_OFFSET + 20] = (bytes[PackageFormat.BODY_OFFSET + 20].toInt() xor 0x01).toByte()
        val target = File(root, "manifest.nlgame").apply { writeBytes(bytes) }
        assertCode(PackageErrorCode.CHECKSUM_MISMATCH) { GamePackage.read(target) }
    }

    @Test
    fun `refuses a package whose manifest names another game than its index`() {
        val file = TestPackages.write(
            File(root, "swapped.nlgame"),
            signWith = TestKeys.generate(),
            indexGameId = "@mewbaka/elsewhere",
        )
        // Reading rejects it already; extraction must too, or a package swapped in while a dialog
        // was open could install files under the name the player approved.
        assertCode(PackageErrorCode.INVALID_MANIFEST) { GamePackage.read(file) }
        assertCode(PackageErrorCode.INVALID_MANIFEST) { GamePackage.extract(file, File(root, "out")) }
    }

    @Test
    fun `rejects a truncated package`() {
        val bytes = Fixtures.minimal.readBytes()
        val target = File(root, "truncated.nlgame").apply { writeBytes(bytes.copyOfRange(0, bytes.size - 10)) }
        assertThrows<PlayerPackageException> { GamePackage.read(target) }
        val tiny = File(root, "tiny.nlgame").apply { writeBytes(byteArrayOf(1, 2, 3)) }
        assertCode(PackageErrorCode.NOT_A_PACKAGE) { GamePackage.read(tiny) }
    }

    @Test
    fun `rejects a package from a newer format version on read and extract`() {
        val bytes = Fixtures.minimal.readBytes()
        bytes[7] = 2
        val target = File(root, "newer.nlgame").apply { writeBytes(bytes) }
        assertCode(PackageErrorCode.UNSUPPORTED_VERSION) { GamePackage.read(target) }
        assertCode(PackageErrorCode.UNSUPPORTED_VERSION) { GamePackage.extract(target, File(root, "out")) }
    }

    @Test
    fun `rejects an index length that would allocate unbounded memory`() {
        val bytes = Fixtures.minimal.readBytes()
        for (offset in 1..4) {
            bytes[bytes.size - offset] = 0x7f
        }
        val target = File(root, "huge.nlgame").apply { writeBytes(bytes) }
        assertCode(PackageErrorCode.CORRUPT_INDEX) { GamePackage.read(target) }
    }

    @Test
    fun `rejects a signature that no longer matches an edited file hash`() {
        val target = File(root, "rehashed.nlgame")
        Fixtures.editIndex(Fixtures.minimalSigned, target) { index ->
            val files = index["files"]!!.jsonArray.toMutableList()
            files[1] = files[1].jsonObject.with("sha256", JsonPrimitive("0".repeat(64)))
            index.with("files", JsonArray(files))
        }
        assertCode(PackageErrorCode.BAD_SIGNATURE) { GamePackage.read(target) }
        assertCode(PackageErrorCode.BAD_SIGNATURE) { GamePackage.extract(target, File(root, "out")) }
    }

    @Test
    fun `rejects a signature presented under somebody else's public key`() {
        val target = File(root, "swapped.nlgame")
        val impostor = TestKeys.generate()
        Fixtures.editIndex(Fixtures.minimalSigned, target) { index ->
            index.with("signature", index["signature"]!!.jsonObject.with("publicKey", JsonPrimitive(impostor.publicKey)))
        }
        assertCode(PackageErrorCode.BAD_SIGNATURE) { GamePackage.read(target) }
    }

    @Test
    fun `treats an unknown algorithm as a newer package, never as unsigned`() {
        val target = File(root, "future.nlgame")
        Fixtures.editIndex(Fixtures.minimalSigned, target) { index ->
            index.with("signature", index["signature"]!!.jsonObject.with("algorithm", JsonPrimitive("ml-dsa-65")))
        }
        assertCode(PackageErrorCode.UNSUPPORTED_VERSION) { GamePackage.read(target) }
    }

    @Test
    fun `rejects a malformed signature field`() {
        val target = File(root, "malformed.nlgame")
        Fixtures.editIndex(Fixtures.minimalSigned, target) { index ->
            index.with("signature", index["signature"]!!.jsonObject.with("value", JsonPrimitive("short")))
        }
        assertCode(PackageErrorCode.BAD_SIGNATURE) { GamePackage.read(target) }
    }

    @Test
    fun `refuses to extract over existing files`() {
        val out = File(root, "out")
        GamePackage.extract(Fixtures.minimal, out)
        assertCode(PackageErrorCode.IO_ERROR) { GamePackage.extract(Fixtures.minimal, out) }
    }

    @Test
    fun `does not follow a symbolic link out of the destination`() {
        val outside = File(root, "outside").apply { mkdirs() }
        val out = File(root, "out").apply { mkdirs() }
        Files.createSymbolicLink(File(out, "assets").toPath(), outside.toPath())
        assertCode(PackageErrorCode.UNSAFE_PATH) { GamePackage.extract(Fixtures.minimal, out) }
        assertTrue(outside.listFiles().isNullOrEmpty())
    }
}
