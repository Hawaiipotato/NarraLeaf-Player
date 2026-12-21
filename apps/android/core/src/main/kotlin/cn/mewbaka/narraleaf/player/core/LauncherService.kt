package cn.mewbaka.narraleaf.player.core

import java.io.File
import java.net.URLEncoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** Where the launcher keeps things, shown in Settings and the game-info sheet. */
data class LauncherPaths(val dataDir: File, val gamesDir: File, val savesDir: File)

/** A resolved launch: which game, and the options its Host API will report. */
data class LaunchPlan(val game: InstalledGame, val options: LaunchOptions)

/**
 * The platform-independent half of the desktop's `AppController`: everything the launcher page asks
 * for that does not need a dialog, a picker or a window. Results are `Result<T>` JSON as the
 * `LauncherApi` returns them, so the app only forwards them to the page.
 *
 * The app owns the questions (remove: keep saves?), the pickers (import, export) and the game
 * activity, and calls in here with the answers.
 */
class LauncherService(
    private val library: GameLibrary,
    private val saves: SaveStoreRegistry,
    private val settings: SettingsStore,
    private val state: LibraryStateStore,
    private val paths: LauncherPaths,
    private val messages: Translator,
    private val playerVersion: String,
    /** The page URL of an installed icon. */
    private val iconUrl: (gameId: String, variant: String, version: String) -> String,
    private val runningGameIds: () -> Set<String>,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    // Startup and launcher reads run on the same serial executor. Keep the batch for page reloads.
    private var startupNotices = JsonArray(emptyList())

    fun recoverSavesAtStartup() {
        val notices = try {
            saves.recover()
        } catch (e: Exception) {
            val translator = if (messages is CatalogTranslator) saveMessages(messages) else messages
            listOf(translator.t("errors.saveJournal"))
        }
        startupNotices = JsonArray(notices.map { message ->
            buildJsonObject {
                put("kind", JsonPrimitive("info"))
                put("message", JsonPrimitive(message))
            }
        })
    }

    fun saveRecoveryNotices(): JsonObject = ok(startupNotices)

    /** `LauncherSnapshot`. */
    fun snapshot(features: JsonObject): JsonObject {
        val current = settings.get()
        val games = library.list()
        return buildJsonObject {
            put("saveRecoveryNotices", startupNotices)
            put("appVersion", JsonPrimitive(playerVersion))
            put("platform", JsonPrimitive("android"))
            put("dataDir", JsonPrimitive(paths.dataDir.absolutePath))
            put("savesDir", JsonPrimitive(saves.directory.absolutePath))
            put(
                "saveLocation",
                buildJsonObject {
                    put("path", JsonPrimitive(saves.directory.absolutePath))
                    put("defaultPath", JsonPrimitive(saves.directory.absolutePath))
                    put("custom", JsonPrimitive(false))
                    put("available", JsonPrimitive(true))
                    put("changeable", JsonPrimitive(false))
                },
            )
            put("gamesDir", JsonPrimitive(paths.gamesDir.absolutePath))
            put("portable", JsonPrimitive(false))
            put("settings", current.toJson())
            put("games", JsonArray(games.map { describeGame(it, current) }))
            put("layout", LibraryLayout.normalize(state.getLayout(), layoutHints(games)))
            put("runningGameIds", JsonArray(runningGameIds().map(::JsonPrimitive)))
            settings.recovery()?.let { recovery ->
                put("notices", JsonArray(listOf(buildJsonObject {
                    put("kind", JsonPrimitive("warning"))
                    put("message", JsonPrimitive(messages.t("errors.settingsRecoveredDetailNoDirectory", mapOf("backup" to recovery.backupPath.absolutePath))))
                })))
            }
            put("features", features)
        }
    }

    fun setLayout(value: JsonElement?): JsonObject {
        if (value !is JsonObject) {
            return fail("invalid_argument", messages.t("errors.invalidLayout"))
        }
        val normalized = LibraryLayout.normalize(value, layoutHints(library.list()))
        state.setLayout(normalized)
        return ok(normalized)
    }

    /**
     * Fix the stored arrangement after the set of games changed, so a new game keeps the place it
     * first appeared in and a removed game's old place is forgotten.
     */
    fun persistLayout() {
        val next = LibraryLayout.normalize(state.getLayout(), layoutHints(library.list()))
        if (state.getLayout() != next) {
            state.setLayout(next)
        }
    }

    fun setSettings(patch: JsonElement?): JsonObject {
        if (patch !is JsonObject) {
            return fail("invalid_argument", messages.t("errors.invalidSettings"))
        }
        val current = settings.get()
        var next = current
        patch["defaultLaunchMode"]?.let { value ->
            val mode = value.asStringOrNull()?.takeIf { it in LauncherSettings.DEFAULT_LAUNCH_MODES }
                ?: return fail("invalid_argument", messages.t("errors.invalidLaunchMode"))
            next = next.copy(defaultLaunchMode = mode)
        }
        patch["theme"]?.let { value ->
            val theme = value.asStringOrNull()?.takeIf { it in LauncherSettings.THEMES }
                ?: return fail("invalid_argument", messages.t("errors.invalidTheme"))
            next = next.copy(theme = theme)
        }
        patch["liveTiles"]?.let { value ->
            val enabled = value.asBooleanOrNull() ?: return fail("invalid_argument", messages.t("errors.invalidSettings"))
            next = next.copy(liveTiles = enabled)
        }
        return ok(settings.update(next).toJson())
    }

    fun setGameLaunchMode(gameId: String?, mode: JsonElement?): JsonObject {
        if (gameId == null || library.get(gameId) == null) {
            return fail("not_found", messages.t("errors.notInstalled"))
        }
        val override = when {
            mode == null || mode is JsonNull -> null
            else -> mode.asStringOrNull()?.takeIf { it in LauncherSettings.DEFAULT_LAUNCH_MODES }
                ?: return fail("invalid_argument", messages.t("errors.invalidLaunchMode"))
        }
        state.setLaunchModeOverride(gameId, override)
        return ok(JsonNull)
    }

    /**
     * Turn a `LaunchRequest` into a plan, or a failed `Result` to send back. `continue` needs at least
     * one save and falls back to the newest; `quickStart` falls back to `start` for a game that does
     * not declare it.
     */
    fun planLaunch(request: JsonElement?): Pair<LaunchPlan?, JsonObject?> {
        val record = request as? JsonObject
            ?: return null to fail("invalid_argument", messages.t("errors.notInstalled"))
        val game = record["gameId"].asStringOrNull()?.let(library::get)
            ?: return null to fail("not_found", messages.t("errors.notInstalled"))
        if (game.manifest.hostApi > HostApi.PROTOCOL) {
            return null to fail("unsupported", messages.t("errors.newerPlayer"))
        }
        val requested = record["mode"].asStringOrNull()?.takeIf { it in LaunchOptions.MODES }
            ?: return null to fail("invalid_argument", messages.t("errors.invalidLaunchMode"))
        val options = when (requested) {
            "continue" -> {
                val listing = try {
                    saves.get(game.gameId).listForLauncher()
                } catch (error: SaveStoreException) {
                    return null to saveFailure(error)
                } catch (error: Exception) {
                    return null to fail("io_error", messages.t("errors.saveReadFailed"))
                }
                val requestedId = record["saveId"].asStringOrNull()?.takeIf { it.isNotEmpty() }
                val target = listing.headers.firstOrNull { requestedId == null || it.id == requestedId }
                if (target == null) {
                    if (listing.fileState == "incomplete" || requestedId != null) {
                        return null to fail("io_error", messages.t("errors.saveReadFailed"))
                    }
                    return null to fail("invalid_argument", messages.t("errors.noSaves"))
                }
                LaunchOptions("continue", target.id)
            }
            "quickStart" -> LaunchOptions(if (game.manifest.quickStart) "quickStart" else "start")
            else -> LaunchOptions("start")
        }
        return LaunchPlan(game, options) to null
    }

    /** Plan the launch of a freshly installed package opened from outside the launcher. */
    fun planExternalLaunch(gameId: String): Pair<LaunchPlan?, JsonObject?> {
        val game = library.get(gameId) ?: return null to fail("not_found", messages.t("errors.notInstalled"))
        val configured = state.get(gameId).launchModeOverride ?: settings.get().defaultLaunchMode
        val mode = if (configured == "quickStart" && !game.manifest.quickStart) "start" else configured
        return planLaunch(
            buildJsonObject {
                put("gameId", JsonPrimitive(gameId))
                put("mode", JsonPrimitive(mode))
            },
        )
    }

    fun recordLaunch(gameId: String) {
        state.recordLaunch(gameId, IsoTime.fromMillis(clock()))
    }

    fun listSaveRecovery(gameId: String?): JsonObject {
        if (gameId == null || library.get(gameId) == null) return fail("not_found", messages.t("errors.notInstalled"))
        return guarded { ok(saves.get(gameId).recoveryDetails()) }
    }

    fun listSaves(gameId: String?): JsonObject {
        if (gameId == null || library.get(gameId) == null) {
            return fail("not_found", messages.t("errors.notInstalled"))
        }
        return guarded {
            val listing = saves.get(gameId).listForLauncher()
            val result = ok(JsonArray(listing.headers.map(::slotSummary)))
            val response = result + ("fileState" to JsonPrimitive(listing.fileState))
            JsonObject(listing.evidence?.let { response + ("evidence" to it) } ?: response)
        }
    }

    fun readSavePreview(gameId: String?, id: String?): JsonObject {
        if (gameId == null || library.get(gameId) == null) {
            return fail("not_found", messages.t("errors.notInstalled"))
        }
        if (id.isNullOrEmpty()) {
            return fail("invalid_argument", messages.t("errors.saveReadFailed"))
        }
        return guarded { ok(saves.get(gameId).readPreviewDataUrl(id)?.let(::JsonPrimitive) ?: JsonNull) }
    }

    fun deleteSave(gameId: String?, id: String?): JsonObject {
        if (gameId == null || library.get(gameId) == null) {
            return fail("not_found", messages.t("errors.notInstalled"))
        }
        if (gameId in runningGameIds()) {
            return fail("conflict", messages.t("errors.gameRunningDelete"))
        }
        if (id.isNullOrEmpty()) {
            return fail("invalid_argument", messages.t("errors.saveReadFailed"))
        }
        return guarded { ok(buildJsonObject { put("deleted", JsonPrimitive(saves.get(gameId).delete(id))) }) }
    }

    /** The file name offered when exporting, like the desktop's `<storageKey>-<date>.nlsave`. */
    fun exportFileName(gameId: String): String =
        "${GameId.storageKey(gameId)}-${IsoTime.forFileName(clock())}${SaveFormat.FILE_EXTENSION}"

    /** Hand the verified private snapshot to the document writer through its pinned input. */
    fun exportSave(gameId: String, destination: File, deliver: ((java.io.InputStream) -> Unit)? = null): JsonObject {
        val installId = library.get(gameId)?.current?.installId
            ?: return fail("not_found", messages.t("errors.notInstalled"))
        return guarded {
            saves.get(gameId).exportSnapshot(destination, deliver) { library.get(gameId)?.current?.installId == installId }
            // Android hands the snapshot to a Storage Access Framework provider document. The
            // provider API does not let us confirm that the bytes reached durable storage.
            ok(buildJsonObject { put("durability", JsonPrimitive("limited")) })
        }
    }

    /** Validate [source], a local copy of the picked file, back up the current saves and replace them. */
    fun importSave(gameId: String, source: File): JsonObject {
        if (library.get(gameId) == null) {
            return fail("not_found", messages.t("errors.notInstalled"))
        }
        if (gameId in runningGameIds()) {
            return fail("conflict", messages.t("errors.gameRunningImport"))
        }
        return guarded {
            val summary = saves.importFrom(gameId, source) { library.get(gameId) != null && gameId !in runningGameIds() }
            ok(
                buildJsonObject {
                    put("imported", JsonPrimitive(true))
                    put("slotCount", JsonPrimitive(summary.count))
                },
            )
        }
    }

    /**
     * Remove an installed game after the player answered the keep-saves question. The game must not
     * be running; the app closes it first.
     */
    fun removeGame(gameId: String, deleteSaves: Boolean): JsonObject {
        if (library.get(gameId) == null) {
            return fail("not_found", messages.t("errors.notInstalled"))
        }
        val cleanup = try {
            if (deleteSaves) saves.prepareRemoval(gameId) else null
        } catch (error: SaveStoreException) {
            return saveFailure(error)
        } catch (_: java.io.IOException) {
            return fail("io_error", messages.t("errors.saveCleanupChanged"))
        }
        val removed = try {
            library.remove(gameId)
        } catch (error: Exception) {
            return fail("io_error", error.message ?: messages.t("errors.removeFailed"))
        }
        if (!removed) {
            return fail("io_error", messages.t("errors.removeFailed"))
        }
        state.forget(gameId)
        persistLayout()
        val retained = try {
            cleanup?.invoke() ?: false
        } catch (_: SaveStoreException) {
            return fail("io_error", messages.t("errors.saveCleanupIncomplete"))
        } catch (_: java.io.IOException) {
            return fail("io_error", messages.t("errors.saveCleanupIncomplete"))
        }
        return ok(buildJsonObject {
            put("removed", JsonPrimitive(true))
            put("savesDeleted", JsonPrimitive(deleteSaves))
            put("retained", JsonPrimitive(retained))
        })
    }

    private fun describeGame(game: InstalledGame, current: LauncherSettings): JsonObject {
        val gameState = state.get(game.gameId)
        val override = gameState.launchModeOverride
        var effective = override ?: current.defaultLaunchMode
        if (effective == "quickStart" && !game.manifest.quickStart) {
            effective = "start"
        }
        // A damaged save file must not hide the game from the launcher.
        val saveResult = runCatching { saves.peek(game.gameId) }
        val summary = saveResult.getOrDefault(SaveSummary.EMPTY)
        val saveHealth = if (saveResult.isFailure) "corrupt" else "ok"
        val version = encode(game.current.installedAt)
        return buildJsonObject {
            put("gameId", JsonPrimitive(game.gameId))
            put("title", JsonPrimitive(game.manifest.title))
            put("author", JsonPrimitive(game.manifest.author))
            put("version", JsonPrimitive(game.manifest.version))
            put("hostApi", JsonPrimitive(game.manifest.hostApi))
            put("accentColor", game.manifest.accentColor?.let(::JsonPrimitive) ?: JsonNull)
            put("capabilities", buildJsonObject { put("quickStart", JsonPrimitive(game.manifest.quickStart)) })
            put("installedAt", JsonPrimitive(game.current.installedAt))
            put("installDir", JsonPrimitive(game.installDir.absolutePath))
            put("saveFilePath", JsonPrimitive(saves.fileFor(game.gameId).absolutePath))
            put("lastPlayedAt", gameState.lastPlayedAt?.let(::JsonPrimitive) ?: JsonNull)
            put("launchCount", JsonPrimitive(gameState.launchCount))
            put("launchModeOverride", override?.let(::JsonPrimitive) ?: JsonNull)
            put("effectiveLaunchMode", JsonPrimitive(effective))
            put("saveCount", JsonPrimitive(summary.count))
            put("saveHealth", JsonPrimitive(saveHealth))
            put("latestSaveAt", summary.latestUpdatedAt?.let(::JsonPrimitive) ?: JsonNull)
            put("latestSaveId", summary.latestSaveId?.let(::JsonPrimitive) ?: JsonNull)
            put("latestLine", summary.latestLine?.let(::JsonPrimitive) ?: JsonNull)
            put("latestSpeaker", summary.latestSpeaker?.let(::JsonPrimitive) ?: JsonNull)
            put(
                "signer",
                game.current.signer?.let { signer -> buildJsonObject { put("fingerprint", JsonPrimitive(signer.fingerprint)) } }
                    ?: JsonNull,
            )
            put(
                "iconUrls",
                buildJsonObject {
                    for (variant in ICON_VARIANTS) {
                        if (library.iconFile(game.gameId, variant) != null) {
                            put(variant, JsonPrimitive(iconUrl(game.gameId, variant, version)))
                        }
                    }
                },
            )
        }
    }

    private fun layoutHints(games: List<InstalledGame>): List<LayoutGameHint> =
        games.map { LayoutGameHint(it.gameId, library.iconFile(it.gameId, "wide") != null) }

    private inline fun guarded(block: () -> JsonObject): JsonObject = try {
        block()
    } catch (error: SaveStoreException) {
        saveFailure(error)
    } catch (error: Exception) {
        fail("io_error", error.message ?: messages.t("errors.saveReadFailed"))
    }

    private fun saveFailure(error: SaveStoreException): JsonObject = fail(
        when (error.code) {
            SaveStoreErrorCode.CONFLICT -> "conflict"
            SaveStoreErrorCode.PERMISSION -> "denied"
            SaveStoreErrorCode.UNSUPPORTED -> "unsupported"
            else -> "io_error"
        },
        error.message ?: messages.t("errors.saveReadFailed"),
    )

    companion object {
        val ICON_VARIANTS = listOf("tile", "wide", "large")
        private val AUTOSAVE = Regex("^@autosave\\.(\\d+)$")

        fun ok(value: JsonElement): JsonObject = buildJsonObject {
            put("ok", JsonPrimitive(true))
            put("value", value)
        }

        fun fail(code: String, message: String): JsonObject = buildJsonObject {
            put("ok", JsonPrimitive(false))
            put(
                "error",
                buildJsonObject {
                    put("code", JsonPrimitive(code))
                    put("message", JsonPrimitive(message))
                },
            )
        }

        fun fail(error: LauncherError): JsonObject = fail(error.code, error.message)

        /** `SaveSlotSummary`. */
        fun slotSummary(header: StoredSaveHeader): JsonObject = buildJsonObject {
            put("id", JsonPrimitive(header.id))
            put("createdAt", JsonPrimitive(header.createdAt))
            put("updatedAt", JsonPrimitive(header.updatedAt))
            header.playtimeSeconds?.let { put("playtimeSeconds", it) }
            header.compatibility?.let { put("compatibility", it) }
            header.line?.takeIf { it.isNotEmpty() }?.let { put("line", JsonPrimitive(it)) }
            header.speaker?.takeIf { it.isNotEmpty() }?.let { put("speaker", JsonPrimitive(it)) }
            put("reserved", JsonPrimitive(header.id.startsWith("@")))
            put("autoSaveIndex", AUTOSAVE.find(header.id)?.groupValues?.get(1)?.toIntOrNull()?.let(::JsonPrimitive) ?: JsonNull)
        }

        /** `InstallReport`. */
        fun installReport(report: InstallReport): JsonObject = when (report) {
            is InstallReport.Installed -> buildJsonObject {
                put("ok", JsonPrimitive(true))
                put("file", JsonPrimitive(report.file))
                put("gameId", JsonPrimitive(report.gameId))
                put("title", JsonPrimitive(report.title))
                put("version", JsonPrimitive(report.version))
                put("action", JsonPrimitive(report.action))
            }
            is InstallReport.Failed -> buildJsonObject {
                put("ok", JsonPrimitive(false))
                put("file", JsonPrimitive(report.file))
                put(
                    "error",
                    buildJsonObject {
                        put("code", JsonPrimitive(report.error.code))
                        put("message", JsonPrimitive(report.error.message))
                    },
                )
            }
        }

        private fun encode(value: String): String = URLEncoder.encode(value, Charsets.UTF_8).replace("+", "%20")
    }
}
