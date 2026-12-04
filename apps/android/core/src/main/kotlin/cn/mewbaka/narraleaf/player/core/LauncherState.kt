package cn.mewbaka.narraleaf.player.core

import java.io.File
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** `LauncherSettings` from `@narraleaf/player-launcher-protocol`. */
data class LauncherSettings(
    val defaultLaunchMode: String = "start",
    val theme: String = "system",
    val liveTiles: Boolean = true,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("defaultLaunchMode", JsonPrimitive(defaultLaunchMode))
        put("theme", JsonPrimitive(theme))
        put("liveTiles", JsonPrimitive(liveTiles))
    }

    companion object {
        val DEFAULT_LAUNCH_MODES = setOf("start", "quickStart")
        val THEMES = setOf("system", "light", "dark")

        /** Same forgiving read as the desktop's `normalizeSettings`: anything unknown is the default. */
        fun from(value: JsonElement?): LauncherSettings {
            val record = value as? JsonObject ?: return LauncherSettings()
            return LauncherSettings(
                defaultLaunchMode = if (record["defaultLaunchMode"].asStringOrNull() == "quickStart") "quickStart" else "start",
                theme = record["theme"].asStringOrNull()?.takeIf { it == "light" || it == "dark" } ?: "system",
                liveTiles = record["liveTiles"].asBooleanOrNull() ?: true,
            )
        }
    }
}

/** `launcher-settings.json`. */
class SettingsStore(private val file: File) {
    private var settings: LauncherSettings = LauncherSettings.from(readJson(file))

    @Synchronized
    fun get(): LauncherSettings = settings

    @Synchronized
    fun update(next: LauncherSettings): LauncherSettings {
        settings = next
        AtomicFiles.writeJson(file, next.toJson())
        return next
    }
}

data class GameLibraryState(
    val lastPlayedAt: String? = null,
    val launchCount: Int = 0,
    val launchModeOverride: String? = null,
)

/** `library-state.json`: per-game launch history and the stored tile layout. */
class LibraryStateStore(private val file: File) {
    private val games = LinkedHashMap<String, GameLibraryState>()
    private var layout: JsonElement? = null

    init {
        val raw = readJson(file) as? JsonObject
        layout = (raw?.get("layout") as? JsonObject)
        (raw?.get("games") as? JsonObject)?.forEach { (gameId, value) ->
            val record = value as? JsonObject ?: return@forEach
            val count = record["launchCount"].takeIf { it.isJsonNumber() }?.let { (it as JsonPrimitive).content.toDoubleOrNull() }
            games[gameId] = GameLibraryState(
                lastPlayedAt = record["lastPlayedAt"].asStringOrNull()?.takeIf { IsoTime.parseMillis(it) != null },
                launchCount = if (count != null && count.isFinite()) maxOf(0, count.toLong().coerceAtMost(Int.MAX_VALUE.toLong()).toInt()) else 0,
                launchModeOverride = record["launchModeOverride"].asStringOrNull()?.takeIf { it in LauncherSettings.DEFAULT_LAUNCH_MODES },
            )
        }
    }

    @Synchronized
    fun get(gameId: String): GameLibraryState = games[gameId] ?: GameLibraryState()

    @Synchronized
    fun recordLaunch(gameId: String, now: String) {
        val previous = get(gameId)
        games[gameId] = previous.copy(lastPlayedAt = now, launchCount = previous.launchCount + 1)
        save()
    }

    @Synchronized
    fun setLaunchModeOverride(gameId: String, mode: String?) {
        games[gameId] = get(gameId).copy(launchModeOverride = mode)
        save()
    }

    @Synchronized
    fun forget(gameId: String) {
        games.remove(gameId)
        save()
    }

    @Synchronized
    fun getLayout(): JsonElement? = layout

    @Synchronized
    fun setLayout(next: JsonObject) {
        layout = next
        save()
    }

    private fun save() {
        AtomicFiles.writeJson(
            file,
            buildJsonObject {
                put("schemaVersion", JsonPrimitive(1))
                put(
                    "games",
                    buildJsonObject {
                        for ((gameId, state) in games) {
                            put(
                                gameId,
                                buildJsonObject {
                                    state.lastPlayedAt?.let { put("lastPlayedAt", JsonPrimitive(it)) }
                                    put("launchCount", JsonPrimitive(state.launchCount))
                                    state.launchModeOverride?.let { put("launchModeOverride", JsonPrimitive(it)) }
                                },
                            )
                        }
                    },
                )
                layout?.let { put("layout", it) }
            },
        )
    }
}

private fun readJson(file: File): JsonElement? =
    runCatching { JsonValues.parseUtf8(file.readBytes()) }.getOrNull()
