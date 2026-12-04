package cn.mewbaka.narraleaf.player.core

import java.util.Base64
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** Invalid input from the game; the Host API answers `invalid_argument`. */
class SaveInputException(message: String) : Exception(message)

/** A save header as stored in `slots.header_json`, including the record-only `user` blob. */
data class StoredSaveHeader(
    val id: String,
    val createdAt: String,
    val updatedAt: String,
    /** Kept as the game sent it, so numbers round-trip exactly as the desktop writes them. */
    val compatibility: JsonObject? = null,
    val playtimeSeconds: JsonPrimitive? = null,
    val line: String? = null,
    val speaker: String? = null,
    /** Absent and JSON null are different to a reader that copies the row; both are preserved. */
    val user: JsonElement? = null,
    val hasUser: Boolean = false,
)

class StoredCapture(val bytes: ByteArray, val mime: String)

/**
 * Pure conversions between Host API JSON and `.nlsave` rows, ported from the desktop's
 * `save-format.ts`. Field order and shapes match it so a file written on either side reads the same.
 */
object SaveFormat {
    /** SQLite `application_id` for `.nlsave`: the ASCII bytes "NLSV". */
    const val APPLICATION_ID = 0x4E4C5356
    const val SCHEMA_VERSION = 1
    const val FILE_EXTENSION = ".nlsave"

    private const val MAX_CAPTURE_BYTES = 8 * 1024 * 1024
    const val MAX_SAVED_GAME_JSON_BYTES = 32 * 1024 * 1024
    const val MAX_USER_METADATA_BYTES = 1024 * 1024
    const val MAX_PERSISTENCE_VALUE_BYTES = 5 * 1024 * 1024

    private val CAPTURE = Regex("^data:(image/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$", RegexOption.IGNORE_CASE)
    private val ID_FORBIDDEN = Regex("[\\\\/\\u0000-\\u001f\\u007f]")

    fun normalizeSaveId(value: JsonElement?): String {
        val raw = value.asStringOrNull() ?: throw SaveInputException("Save id must be a string")
        return normalizeSaveId(raw)
    }

    fun normalizeSaveId(raw: String): String {
        val id = raw.trim()
        if (id.isEmpty() || id.length > 200 || id == "." || id == "..") {
            throw SaveInputException("Invalid save id")
        }
        if (ID_FORBIDDEN.containsMatchIn(id)) {
            throw SaveInputException("Save id cannot contain path separators or control characters")
        }
        return id
    }

    fun parseCaptureDataUrl(value: JsonElement?): StoredCapture? {
        if (value == null || value is JsonNull) {
            return null
        }
        val text = value.asStringOrNull() ?: throw SaveInputException("Capture must be a data URL")
        val match = CAPTURE.matchEntire(text)
            ?: throw SaveInputException("Capture must be a base64 data URL of PNG, JPEG or WebP")
        val bytes = runCatching { Base64.getDecoder().decode(match.groupValues[2]) }.getOrNull()
            ?: throw SaveInputException("Capture must be a base64 data URL of PNG, JPEG or WebP")
        if (bytes.size > MAX_CAPTURE_BYTES) {
            throw SaveInputException("Capture is larger than 8 MiB")
        }
        return StoredCapture(bytes, match.groupValues[1].lowercase())
    }

    fun captureToDataUrl(capture: StoredCapture): String =
        "data:${capture.mime};base64,${Base64.getEncoder().encodeToString(capture.bytes)}"

    /** `savedGame.meta.lastSentence` / `lastSpeaker`, for the live tile and the slot list. */
    fun readSavedGameLine(savedGame: JsonElement?): Pair<String?, String?> {
        val meta = (savedGame as? JsonObject)?.get("meta") as? JsonObject ?: return null to null
        val line = meta["lastSentence"].asStringOrNull()?.takeIf { it.isNotEmpty() }
        val speaker = meta["lastSpeaker"].asStringOrNull()?.takeIf { it.isNotEmpty() }
        return line to speaker
    }

    fun readCompatibilityStamp(value: JsonElement?): JsonObject? {
        if (value == null || value is JsonNull) {
            return null
        }
        val record = value as? JsonObject ?: throw SaveInputException("compatibility must be an object")
        val protocol = record["protocol"] as? JsonPrimitive
        val finite = protocol != null && record["protocol"].isJsonNumber() &&
            protocol.content.toDoubleOrNull()?.isFinite() == true
        if (!finite ||
            record["storyId"].asStringOrNull() == null ||
            record["storyHash"].asStringOrNull() == null ||
            record["gameVersion"].asStringOrNull() == null
        ) {
            throw SaveInputException("compatibility is incomplete")
        }
        return buildJsonObject {
            put("protocol", protocol!!)
            put("storyId", record["storyId"]!!)
            put("storyHash", record["storyHash"]!!)
            put("gameVersion", record["gameVersion"]!!)
        }
    }

    fun normalizePlaytimeSeconds(value: JsonElement?): JsonPrimitive? {
        if (value == null || value is JsonNull) {
            return null
        }
        val number = (value as? JsonPrimitive)?.takeIf { value.isJsonNumber() }?.content?.toDoubleOrNull()
        if (number == null || !number.isFinite() || number < 0) {
            throw SaveInputException("playtimeSeconds must be a non-negative number")
        }
        return value as JsonPrimitive
    }

    /** A missing value becomes JSON null, like `JSON.stringify(undefined)` in the desktop writer. */
    fun normalizeJsonValue(value: JsonElement?, label: String, maxBytes: Int): JsonElement {
        if (value == null) {
            return JsonNull
        }
        val serialized = encode(value)
        if (serialized.toByteArray(Charsets.UTF_8).size > maxBytes) {
            throw SaveInputException("$label is too large")
        }
        return value
    }

    data class StoredRecord(
        val header: StoredSaveHeader,
        val savedGameJson: String,
        val capture: StoredCapture?,
        val updatedAtMillis: Long,
    )

    fun buildStoredRecord(
        id: String,
        savedGame: JsonElement?,
        capture: StoredCapture?,
        user: JsonElement,
        compatibility: JsonObject?,
        playtimeSeconds: JsonPrimitive?,
        nowMillis: Long,
        previousCreatedAt: String?,
    ): StoredRecord {
        val (line, speaker) = readSavedGameLine(savedGame)
        val normalized = normalizeJsonValue(savedGame, "savedGame", MAX_SAVED_GAME_JSON_BYTES)
        val now = IsoTime.fromMillis(nowMillis)
        val header = StoredSaveHeader(
            id = id,
            createdAt = previousCreatedAt ?: now,
            updatedAt = now,
            compatibility = compatibility,
            playtimeSeconds = playtimeSeconds,
            line = line,
            speaker = speaker,
            user = user,
            hasUser = true,
        )
        return StoredRecord(header, encode(normalized), capture, nowMillis)
    }

    /** Same key order as the desktop's `JSON.stringify(header)`. */
    fun encodeHeader(header: StoredSaveHeader): String = encode(
        buildJsonObject {
            put("id", JsonPrimitive(header.id))
            put("createdAt", JsonPrimitive(header.createdAt))
            put("updatedAt", JsonPrimitive(header.updatedAt))
            header.compatibility?.let { put("compatibility", it) }
            header.playtimeSeconds?.let { put("playtimeSeconds", it) }
            header.line?.let { put("line", JsonPrimitive(it)) }
            header.speaker?.let { put("speaker", JsonPrimitive(it)) }
            if (header.hasUser) {
                put("user", header.user ?: JsonNull)
            }
        },
    )

    /** Read a stored header, rejecting rows no reader could trust. */
    fun parseStoredHeader(json: String): StoredSaveHeader {
        val record = JsonValues.parseUtf8(json.toByteArray(Charsets.UTF_8)) as? JsonObject
            ?: throw SaveInputException("The stored save header is damaged")
        val id = normalizeSaveId(record["id"])
        val createdAt = requireIsoDate(record["createdAt"])
        val updatedAt = requireIsoDate(record["updatedAt"])
        val compatibility = readCompatibilityStamp(record["compatibility"])
        val playtime = if ("playtimeSeconds" in record) normalizePlaytimeSeconds(record["playtimeSeconds"]) else null
        return StoredSaveHeader(
            id = id,
            createdAt = createdAt,
            updatedAt = updatedAt,
            compatibility = compatibility,
            playtimeSeconds = playtime,
            line = record["line"].asStringOrNull()?.takeIf { it.isNotEmpty() },
            speaker = record["speaker"].asStringOrNull()?.takeIf { it.isNotEmpty() },
            user = record["user"],
            hasUser = "user" in record,
        )
    }

    /** `PlayerSaveHeader`: the stored header without `user`. */
    fun headerToPublic(header: StoredSaveHeader): JsonObject = buildJsonObject {
        put("id", JsonPrimitive(header.id))
        put("createdAt", JsonPrimitive(header.createdAt))
        put("updatedAt", JsonPrimitive(header.updatedAt))
        header.compatibility?.let { put("compatibility", it) }
        header.playtimeSeconds?.let { put("playtimeSeconds", it) }
        header.line?.let { put("line", JsonPrimitive(it)) }
        header.speaker?.let { put("speaker", JsonPrimitive(it)) }
    }

    /** `PlayerSaveRecord`, with the capture re-encoded as a data URL. */
    fun headerToSaveRecord(header: StoredSaveHeader, savedGame: JsonElement, capture: StoredCapture?): JsonObject =
        buildJsonObject {
            put("version", JsonPrimitive(1))
            put(
                "metadata",
                buildJsonObject {
                    put("id", JsonPrimitive(header.id))
                    put("type", JsonPrimitive("save"))
                    put("createdAt", JsonPrimitive(header.createdAt))
                    put("updatedAt", JsonPrimitive(header.updatedAt))
                    capture?.let { put("capture", JsonPrimitive(captureToDataUrl(it))) }
                    header.compatibility?.let { put("compatibility", it) }
                    header.playtimeSeconds?.let { put("playtimeSeconds", it) }
                    header.user?.takeIf { it !is JsonNull }?.let { put("user", it) }
                },
            )
            put("savedGame", savedGame)
        }

    fun encode(value: JsonElement): String = JsonValues.json.encodeToString(JsonElement.serializer(), value)

    private fun requireIsoDate(value: JsonElement?): String {
        val text = value.asStringOrNull()
        if (text == null || IsoTime.parseMillis(text) == null) {
            throw SaveInputException("The stored save timestamp is damaged")
        }
        return text
    }
}
