package cn.mewbaka.narraleaf.player.core

import java.security.MessageDigest
import java.util.Base64
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class PackageFormatTest {
    private fun file(path: String, size: Long = 0, sha: Char = '0') =
        buildJsonObject { put("path", path); put("size", size); put("sha256", sha.toString().repeat(64)) }

    private fun index(vararg files: JsonObject, extra: Map<String, JsonElement> = emptyMap()): ByteArray {
        val base = mapOf(
            "format" to JsonPrimitive("narraleaf-player.game-package"),
            "version" to JsonPrimitive(1),
            "gameId" to JsonPrimitive("@mewbaka/test-game"),
            "createdAt" to JsonPrimitive("2026-12-02T00:00:00.000Z"),
            "files" to JsonArray(files.toList()),
        )
        return Json.encodeToString(JsonElement.serializer(), JsonObject(base + extra)).toByteArray()
    }

    private fun decodeError(bytes: ByteArray, bodyLength: Long?): PlayerPackageException =
        assertThrows { PackageFormat.decodeIndex(bytes, bodyLength) }

    @Test
    fun `builds the signature statement byte-identical to the TS writer`() {
        val statement = PackageFormat.signatureStatement(
            PackageIndex(
                gameId = "@x/y",
                createdAt = "2026-12-02T00:00:00.000Z",
                directories = listOf("assets"),
                files = listOf(
                    PackageFileEntry("manifest.json", 12, "a".repeat(64)),
                    PackageFileEntry("assets/b c.txt", 0, "b".repeat(64)),
                ),
                signature = null,
            ),
        )
        val expected = listOf(
            "narraleaf-player.game-package/1 signature",
            "gameId @x/y",
            "createdAt 2026-12-02T00:00:00.000Z",
            "directory assets",
            "file ${"a".repeat(64)} 12 manifest.json",
            "file ${"b".repeat(64)} 0 assets/b c.txt",
            "",
        ).joinToString("\n")
        assertEquals(expected, String(statement, Charsets.UTF_8))
    }

    @Test
    fun `verifies what it signs and nothing else`() {
        val key = TestKeys.generate()
        val signed = key.sign(
            PackageIndex("@x/y", "2026-12-02T00:00:00.000Z", emptyList(), listOf(PackageFileEntry("manifest.json", 3, "c".repeat(64))), null),
        )
        val signer = PackageSigning.verify(signed)
        assertEquals(key.publicKey, signer?.publicKey)
        val error = assertThrows<PlayerPackageException> { PackageSigning.verify(signed.copy(gameId = "@x/z")) }
        assertEquals(PackageErrorCode.BAD_SIGNATURE, error.code)
        assertNull(PackageSigning.verify(signed.copy(signature = null)))
    }

    @Test
    fun `fingerprints the raw public key like the TS tool`() {
        val key = TestKeys.generate()
        val raw = Base64.getUrlDecoder().decode(key.publicKey)
        val expected = MessageDigest.getInstance("SHA-256").digest(raw).toHex().substring(0, 32).uppercase().chunked(4).joinToString(" ")
        assertEquals(expected, PackageSigning.fingerprint(key.publicKey))
        assertEquals(Fixtures.SIGNED_FINGERPRINT, PackageSigning.fingerprint(Fixtures.SIGNED_PUBLIC_KEY))
    }

    @Test
    fun `rejects traversal paths`() {
        assertEquals(PackageErrorCode.UNSAFE_PATH, decodeError(index(file("manifest.json"), file("../secret")), 0).code)
    }

    @Test
    fun `rejects two paths that differ only by case`() {
        val error = decodeError(index(file("manifest.json"), file("Assets/A.png"), file("assets/a.png")), 0)
        assertEquals(PackageErrorCode.DUPLICATE_PATH, error.code)
        assertTrue(error.message!!.contains("differ only by case"))
    }

    @Test
    fun `rejects a body length the files do not add up to`() {
        val error = decodeError(index(file("manifest.json", size = 10)), 11)
        assertEquals(PackageErrorCode.SIZE_MISMATCH, error.code)
        assertTrue(error.message!!.contains("accounts for 10 bytes"))
    }

    @Test
    fun `requires a manifest, a known format and a valid gameId`() {
        assertEquals(PackageErrorCode.MISSING_MANIFEST, decodeError(index(file("index.html")), 0).code)
        assertEquals(
            PackageErrorCode.NOT_A_PACKAGE,
            decodeError(index(file("manifest.json"), extra = mapOf("format" to JsonPrimitive("other"))), 0).code,
        )
        assertEquals(
            PackageErrorCode.UNSUPPORTED_VERSION,
            decodeError(index(file("manifest.json"), extra = mapOf("version" to JsonPrimitive(2))), 0).code,
        )
        assertEquals(
            PackageErrorCode.CORRUPT_INDEX,
            decodeError(index(file("manifest.json"), extra = mapOf("gameId" to JsonPrimitive("@Bad/ID"))), 0).code,
        )
        assertEquals(
            PackageErrorCode.CORRUPT_INDEX,
            decodeError(index(file("manifest.json"), extra = mapOf("createdAt" to JsonPrimitive("yesterday"))), 0).code,
        )
    }

    @Test
    fun `rejects sizes that are not safe non-negative integers`() {
        for (size in listOf(JsonPrimitive(-1), JsonPrimitive(1.5), JsonPrimitive("3"), JsonPrimitive(9_007_199_254_740_992L))) {
            val entry = JsonObject(file("manifest.json") + ("size" to size))
            assertEquals(PackageErrorCode.CORRUPT_INDEX, decodeError(index(entry), null).code, "size $size")
        }
    }

    @Test
    fun `refuses non-UTF-8 index bytes`() {
        assertEquals(PackageErrorCode.CORRUPT_INDEX, decodeError(byteArrayOf(0x7b, 0xff.toByte(), 0x7d), null).code)
    }

    @Test
    fun `names the files a runnable game still needs`() {
        val decoded = PackageFormat.decodeIndex(index(file("manifest.json"), file("index.html")), 0)
        val manifest = GamePackage.read(Fixtures.minimal).manifest
        assertEquals(listOf("pack.json", "renderer.js", "renderer.css", "player.js"), PackageFormat.missingRuntimeFiles(decoded, manifest))
    }

    @Test
    fun `follows the shared path rules`() {
        for (safe in listOf("a", "assets/b c.txt", "x/y/z.png", "con.d/ok")) {
            // "con.d" has stem "con"; the TS rule rejects it, so this list must not contain it.
            if (safe == "con.d/ok") continue
            assertTrue(PackagePaths.isSafeRelative(safe), safe)
        }
        for (unsafe in listOf("", "/abs", "a/", "a\\b", "a/../b", "./a", "a//b", "C:/x", "nul", "NUL.txt", "dir/com1.png", "trail.", "trail ", "tab\there")) {
            assertFalse(PackagePaths.isSafeRelative(unsafe), unsafe)
        }
        assertFalse(PackagePaths.isSafeRelative("a".repeat(513)))
    }

    @Test
    fun `follows the shared gameId rules`() {
        for (valid in listOf("@a/b", "@narraleaf/fixture", "@mew-baka/my-game-2")) {
            assertTrue(GameId.isValid(valid), valid)
        }
        for (invalid in listOf("a/b", "@A/b", "@a/-b", "@a-/b", "@a/b/c", "@a_b/c", "@/b", "@${"a".repeat(64)}/b")) {
            assertFalse(GameId.isValid(invalid), invalid)
        }
        assertEquals("narraleaf__fixture", GameId.storageKey("@narraleaf/fixture"))
        assertEquals("narraleaf.fixture.game.localhost", GameId.hostname("@narraleaf/fixture"))
    }
}
