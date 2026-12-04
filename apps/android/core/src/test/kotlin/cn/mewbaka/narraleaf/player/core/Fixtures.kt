package cn.mewbaka.narraleaf.player.core

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/** The repository's shared byte-level fixtures (see `fixtures/README.md`). */
object Fixtures {
    val root: File = File(
        System.getProperty("nl.fixtures") ?: error("nl.fixtures is not set; run the tests through Gradle"),
    )
    val minimal = File(root, "minimal.nlgame")
    val minimalSigned = File(root, "minimal-signed.nlgame")
    val studioExport = File(root, "studio-export.nlgame")
    val minimalSource = File(root, "minimal")

    const val SIGNED_PUBLIC_KEY = "pGny6KCTG4UXFKjDZWyMNRVumbGfD-Icc0hEV3Z5wI8"
    const val SIGNED_FINGERPRINT = "B692 B234 BEE2 409D 105C 1BD0 E4F9 7B06"

    /** Rewrite the trailing JSON index of [source] with [edit], keeping the body as it is. */
    fun editIndex(source: File, target: File, edit: (JsonObject) -> JsonElement) {
        val bytes = source.readBytes()
        val indexLength = ByteBuffer.wrap(bytes, bytes.size - 4, 4).order(ByteOrder.LITTLE_ENDIAN).int
        val indexStart = bytes.size - 4 - indexLength
        val index = Json.parseToJsonElement(String(bytes, indexStart, indexLength, Charsets.UTF_8)).jsonObject
        val indexBytes = Json.encodeToString(JsonElement.serializer(), edit(index)).toByteArray(Charsets.UTF_8)
        val trailer = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(indexBytes.size).array()
        target.writeBytes(bytes.copyOfRange(0, indexStart) + indexBytes + trailer)
    }
}

fun JsonObject.with(key: String, value: JsonElement): JsonObject = JsonObject(this + (key to value))
