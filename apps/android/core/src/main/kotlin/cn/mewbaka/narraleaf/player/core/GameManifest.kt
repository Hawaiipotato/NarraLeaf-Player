package cn.mewbaka.narraleaf.player.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** The package's `manifest.json`, matching `PlayerGameManifest` in `@narraleaf/player-protocol`. */
data class GameManifest(
    val gameId: String,
    val title: String,
    val author: String,
    val version: String,
    val hostApi: Int,
    val capabilities: Map<String, Boolean>,
    val entry: String,
    val icons: GameIcons?,
    val accentColor: String?,
) {
    val quickStart: Boolean get() = capabilities["quickStart"] == true

    companion object {
        const val FILENAME = "manifest.json"
        const val SCHEMA_VERSION = 1
    }
}

data class GameIcons(val tile: String?, val wide: String?, val large: String?)

class ManifestException(val code: String, val field: String, message: String) : Exception(message)

/**
 * Validates an untrusted manifest, following `parsePlayerGameManifest`: unknown top-level fields are
 * dropped, unknown capability keys are kept when they are booleans.
 */
object GameManifests {
    private val ACCENT_COLOR = Regex("^#[0-9a-fA-F]{6}$")

    fun parse(value: JsonElement?): GameManifest {
        val record = value.requireObject("manifest")
        val schemaVersion = record["schemaVersion"]
        if (schemaVersion.asSafeIntegerOrNull() != GameManifest.SCHEMA_VERSION.toLong()) {
            val newer = (schemaVersion.asSafeIntegerOrNull() ?: 0L) > GameManifest.SCHEMA_VERSION
            throw ManifestException(
                "unsupported_version",
                "schemaVersion",
                if (newer) "This game needs a newer NarraLeaf Player" else "Unsupported manifest schema version",
            )
        }
        val gameId = record["gameId"].requireString("gameId", 128)
        if (!GameId.isValid(gameId)) {
            throw ManifestException(
                "invalid_value",
                "gameId",
                "gameId must look like @publisher/game, using lowercase letters, digits and hyphens",
            )
        }
        val hostApi = record["hostApi"].asSafeIntegerOrNull()
        if (hostApi == null || hostApi < 1 || hostApi > Int.MAX_VALUE) {
            throw ManifestException("invalid_value", "hostApi", "hostApi must be a positive integer")
        }
        val rawCapabilities = record["capabilities"].requireObject("capabilities")
        val capabilities = LinkedHashMap<String, Boolean>()
        for ((key, enabled) in rawCapabilities) {
            capabilities[key] = enabled.asBooleanOrNull()
                ?: throw ManifestException("invalid_type", "capabilities.$key", "Capability values must be booleans")
        }
        val entry = if ("entry" !in record) "index.html" else record["entry"].requireString("entry", 512)
        if (!PackagePaths.isSafeRelative(entry)) {
            throw ManifestException("unsafe_path", "entry", "entry must be a relative path inside the package")
        }
        val icons = readIcons(record["icons"], "icons" in record)
        val accentColor = if ("accentColor" in record) {
            record["accentColor"].asStringOrNull()?.takeIf { ACCENT_COLOR.matches(it) }
                ?: throw ManifestException("invalid_value", "accentColor", "accentColor must be #rrggbb")
        } else {
            null
        }
        return GameManifest(
            gameId = gameId,
            title = record["title"].requireString("title", 200),
            author = record["author"].requireString("author", 200),
            version = record["version"].requireString("version", 64),
            hostApi = hostApi.toInt(),
            capabilities = capabilities,
            entry = entry,
            icons = icons,
            accentColor = accentColor,
        )
    }

    private fun readIcons(value: JsonElement?, present: Boolean): GameIcons? {
        if (!present) {
            return null
        }
        val raw = value.requireObject("icons")
        fun icon(key: String): String? {
            if (key !in raw) {
                return null
            }
            val path = raw[key].asStringOrNull()
            if (!PackagePaths.isSafeRelative(path)) {
                throw ManifestException("unsafe_path", "icons.$key", "Icon paths must be relative and safe")
            }
            return path
        }
        val icons = GameIcons(icon("tile"), icon("wide"), icon("large"))
        return icons.takeIf { it.tile != null || it.wide != null || it.large != null }
    }

    private fun JsonElement?.requireObject(field: String): JsonObject =
        asObject() ?: throw ManifestException("invalid_type", field, "Expected an object")

    private fun JsonElement?.requireString(field: String, maxLength: Int): String {
        val value = asStringOrNull()
        if (value == null || value.isBlank()) {
            throw ManifestException("invalid_type", field, "Expected a non-empty string")
        }
        if (value.length > maxLength) {
            throw ManifestException("invalid_value", field, "Expected at most $maxLength characters")
        }
        return value
    }
}
