package cn.mewbaka.narraleaf.player.core

import java.io.File
import java.util.UUID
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

/** What happened when a damaged `launcher-settings.json` was preserved and reset. */
data class SettingsRecovery(val backupPath: File)

/** `launcher-settings.json`. */
class SettingsStore(private val file: File) {
    private var settings: LauncherSettings
    private var recovery: SettingsRecovery? = null

    init {
        val loaded = readSettingsDocument(file)
        settings = when (loaded.status) {
            SettingsDocumentStatus.VALID -> LauncherSettings.from(loaded.value)
            SettingsDocumentStatus.MISSING -> LauncherSettings()
            SettingsDocumentStatus.INVALID -> LauncherSettings().also {
                recovery = SettingsRecovery(preserveCorruptSettings(file))
                AtomicFiles.writeJson(file, it.toJson())
            }
        }
    }

    @Synchronized
    fun get(): LauncherSettings = settings

    @Synchronized
    fun recovery(): SettingsRecovery? = recovery

    @Synchronized
    fun update(next: LauncherSettings): LauncherSettings {
        settings = next
        AtomicFiles.writeJson(file, next.toJson())
        recovery = null
        return next
    }
}

private enum class SettingsDocumentStatus { MISSING, VALID, INVALID }

private data class SettingsDocument(
    val status: SettingsDocumentStatus,
    val value: JsonElement? = null,
)

private fun readSettingsDocument(file: File): SettingsDocument {
    if (!file.exists()) return SettingsDocument(SettingsDocumentStatus.MISSING)
    val text = runCatching { file.readText() }.getOrNull()
        ?: return SettingsDocument(SettingsDocumentStatus.INVALID)
    val value = readSettingsRecord(text)
    return if (value != null) {
        SettingsDocument(SettingsDocumentStatus.VALID, value)
    } else {
        SettingsDocument(SettingsDocumentStatus.INVALID)
    }
}

private fun readSettingsRecord(text: String): JsonObject? =
    runCatching { JsonValues.parseUtf8(text.toByteArray(Charsets.UTF_8)) as? JsonObject }.getOrNull()

private fun preserveCorruptSettings(file: File): File {
    val stamp = java.time.Instant.now().toString().replace(Regex("[:.]"), "-")
    val backup = File(file.parentFile, "${file.name}.corrupt-$stamp-${UUID.randomUUID().toString().take(8)}")
    file.copyTo(backup, overwrite = false)
    return backup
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
