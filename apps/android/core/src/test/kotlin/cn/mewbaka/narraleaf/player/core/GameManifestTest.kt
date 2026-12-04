package cn.mewbaka.narraleaf.player.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class GameManifestTest {
    private val base: JsonObject = Json.parseToJsonElement(
        """{"schemaVersion":1,"gameId":"@a/b","title":"T","author":"A","version":"1.0.0","hostApi":1,"capabilities":{}}""",
    ).jsonObject

    private fun parse(extra: Map<String, JsonElement> = emptyMap()) = GameManifests.parse(JsonObject(base + extra))

    @Test
    fun `fills defaults and keeps unknown boolean capabilities`() {
        val manifest = parse(mapOf("capabilities" to Json.parseToJsonElement("""{"future":true}"""), "extra" to JsonPrimitive(1)))
        assertEquals("index.html", manifest.entry)
        assertEquals(mapOf("future" to true), manifest.capabilities)
        assertFalse(manifest.quickStart)
        assertNull(manifest.icons)
        assertNull(manifest.accentColor)
    }

    @Test
    fun `asks for a newer Player on a newer schema`() {
        val error = assertThrows<ManifestException> { parse(mapOf("schemaVersion" to JsonPrimitive(2))) }
        assertEquals("unsupported_version", error.code)
        assertEquals("This game needs a newer NarraLeaf Player", error.message)
    }

    @Test
    fun `rejects bad values`() {
        val cases = mapOf(
            "hostApi" to JsonPrimitive(0),
            "capabilities" to Json.parseToJsonElement("""{"quickStart":"yes"}"""),
            "entry" to JsonPrimitive("../x.html"),
            "accentColor" to JsonPrimitive("red"),
            "title" to JsonPrimitive("   "),
            "icons" to Json.parseToJsonElement("""{"tile":"/abs.png"}"""),
        )
        for ((key, value) in cases) {
            assertThrows<ManifestException>("$key=$value") { parse(mapOf(key to value)) }
        }
        assertThrows<ManifestException> { GameManifests.parse(JsonObject(base - "capabilities")) }
    }
}
