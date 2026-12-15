package cn.mewbaka.narraleaf.player.core

import java.io.File
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** `PlayerLaunchOptions`: how the game should start. */
data class LaunchOptions(val mode: String, val saveId: String? = null) {
    fun toJson(): JsonObject = buildJsonObject {
        put("mode", JsonPrimitive(mode))
        saveId?.let { put("saveId", JsonPrimitive(it)) }
    }

    companion object {
        val MODES = setOf("start", "quickStart", "continue")
    }
}

/**
 * One running game as the Host API sees it. The app builds it from the window that is showing the
 * game; the gameId here is the only one the dispatcher ever uses.
 */
interface GameSession {
    val installId: String
    val gameId: String
    val manifest: GameManifest
    val launchOptions: LaunchOptions

    /**
     * Close the game and return to the launcher. Called while the request is still being answered,
     * so implementations post the work instead of doing it inline.
     */
    fun close()

    /** Reload the game; saves and persistence are kept. Posted like [close]. */
    fun restart()
}

/** Host API capability keys, matching `PLAYER_CAPABILITY` in `@narraleaf/player-protocol`. */
object HostCapability {
    const val QUICK_START = "launch.quickStart"
    const val SAVE_FILE = "saves.file"
    const val SAVE_CAPTURE = "saves.capture"
    const val PERSISTENCE = "persistence.store"
    const val WRITE_STATUS = "saves.getWriteStatus"
    const val CLOSE_OPERATION = "saves.closeOperation"
    const val LIST_PENDING_WRITES = "saves.listPendingWrites"
    const val ACKNOWLEDGE_WRITE = "saves.acknowledgeWrite"

    internal val writeRecovery = listOf(WRITE_STATUS, CLOSE_OPERATION, LIST_PENDING_WRITES, ACKNOWLEDGE_WRITE)
}

/**
 * The Host API v1 dispatcher for Android, following the desktop's `host-api.ts` and
 * `docs/spec/host-api-v1.md`.
 *
 * The caller has already decided which game sent the request from the origin and frame it came
 * from; this layer never reads a gameId from the request. Every method validates its own parameters
 * because the game is external input.
 *
 * What Android does not offer: the game always runs full screen and at the WebView's own scale, so
 * `window.*` reports that and refuses changes it cannot make; there is no Studio edition on the
 * device to share a progress folder with, so `progress.*` is unsupported; screenshots are not saved.
 */
class HostApi(
    private val saves: SaveStoreRegistry,
    private val logsDir: File,
    private val playerVersion: String,
    private val currentInstallation: (String) -> String?,
) {
    fun capabilitiesFor(manifest: GameManifest): List<String> {
        val capabilities = mutableListOf(HostCapability.SAVE_FILE, HostCapability.SAVE_CAPTURE, HostCapability.PERSISTENCE)
        if (manifest.quickStart) {
            capabilities += HostCapability.QUICK_START
        }
        return capabilities + HostCapability.writeRecovery
    }

    fun hostInfo(manifest: GameManifest): JsonObject = buildJsonObject {
        put("protocol", JsonPrimitive(PROTOCOL))
        put("playerVersion", JsonPrimitive(playerVersion))
        put("platform", JsonPrimitive("android"))
        put("capabilities", JsonArray(capabilitiesFor(manifest).map(::JsonPrimitive)))
    }

    /** A `PlayerHostResponse` as JSON. Never throws. */
    fun dispatch(session: GameSession, method: String?, params: JsonElement?): JsonObject = try {
        if (method.isNullOrEmpty()) {
            fail("invalid_argument", "Method name is required")
        } else {
            run(session, method, params)
        }
    } catch (error: HostMethodException) {
        fail(error.code, error.message ?: "")
    } catch (error: SaveInputException) {
        fail("invalid_argument", error.message ?: "")
    } catch (error: SaveStoreException) {
        fail(
            when (error.code) {
                SaveStoreErrorCode.PERMISSION -> "denied"
                SaveStoreErrorCode.UNSUPPORTED -> "unsupported"
                SaveStoreErrorCode.CONFLICT -> "conflict"
                SaveStoreErrorCode.BUSY -> if (method in HostCapability.writeRecovery) "conflict" else "io_error"
                else -> "io_error"
            },
            error.message.orEmpty(),
        )
    } catch (error: Exception) {
        val message = if (method in HostCapability.writeRecovery || method == "saves.write" || method == "persistence.setValue") {
            "Unexpected host error"
        } else error.message ?: "Unknown error"
        fail("internal", message)
    }

    private fun run(session: GameSession, method: String, params: JsonElement?): JsonObject {
        val store = { saves.forInstallation(session.gameId, session.installId, currentInstallation) }
        return when (method) {
            "host.info" -> ok(hostInfo(session.manifest))
            "launch.options" -> ok(session.launchOptions.toJson())
            "saves.list" -> ok(JsonArray(store().listHeaders().map(SaveFormat::headerToPublic)))
            "saves.read" -> ok(store().read(requireString(requireObject(params)["id"], "id")) ?: JsonNull)
            "saves.getOperation" -> {
                val id = requireString(requireObject(params)["operationId"], "operationId")
                ok(store().operationResult(id) ?: JsonNull)
            }
            HostCapability.WRITE_STATUS, HostCapability.CLOSE_OPERATION, HostCapability.ACKNOWLEDGE_WRITE -> {
                val record = requireObject(params)
                val id = operationId(record)
                if (record.size != 1 || id == null) return fail("invalid_argument", "Expected only operationId")
                when (method) {
                    HostCapability.WRITE_STATUS -> ok(writeStatus(id, store().writeStatus(id)))
                    HostCapability.CLOSE_OPERATION -> ok(writeStatus(id, store().closeOperation(id)))
                    else -> {
                        store().acknowledgeWrite(id)
                        ok(JsonNull)
                    }
                }
            }
            HostCapability.LIST_PENDING_WRITES -> {
                if (requireObject(params).isNotEmpty()) return fail("invalid_argument", "Expected an empty object")
                ok(JsonArray(store().pendingWrites().map { entry ->
                    buildJsonObject {
                        put("operationId", JsonPrimitive(entry.operationId))
                        put("state", JsonPrimitive(entry.state.name.lowercase()))
                        put("kind", JsonPrimitive(entry.destination.kind.name.lowercase()))
                        put("target", JsonPrimitive(entry.destination.target))
                    }
                }))
            }
            "saves.write" -> {
                val record = requireObject(params)
                val savedGame = record["savedGame"]
                if (savedGame == null) {
                    return fail("invalid_argument", "savedGame is required")
                }
                store().write(
                    operationId = operationId(record),
                    id = record["id"],
                    savedGame = savedGame,
                    capture = record["capture"],
                    metadata = record["metadata"],
                    compatibility = record["compatibility"],
                    playtimeSeconds = record["playtimeSeconds"],
                )
                ok(buildJsonObject { put("written", JsonPrimitive(true)) })
            }
            "saves.delete" -> {
                val deleted = store().delete(requireString(requireObject(params)["id"], "id"))
                ok(buildJsonObject { put("deleted", JsonPrimitive(deleted)) })
            }
            "saves.readPreview" ->
                ok(store().readPreviewDataUrl(requireString(requireObject(params)["id"], "id"))?.let(::JsonPrimitive) ?: JsonNull)
            "persistence.getAll" -> ok(store().getAllPersistence())
            "persistence.getValue" -> ok(store().getPersistence(requireString(requireObject(params)["key"], "key")))
            "persistence.setValue" -> {
                val record = requireObject(params)
                val key = requireString(record["key"], "key")
                if ("value" !in record) {
                    return fail("invalid_argument", "value is required")
                }
                store().setPersistence(key, record["value"], operationId(record))
                ok(JsonNull)
            }
            "persistence.removeValue" -> {
                store().removePersistence(requireString(requireObject(params)["key"], "key"))
                ok(JsonNull)
            }
            "progress.read", "progress.write" ->
                fail("unsupported", "Progress transfer is not available on Android")
            "window.getFullscreen" -> ok(JsonPrimitive(true))
            "window.setFullscreen" -> {
                if (requireObject(params)["fullscreen"].asBooleanOrNull() == null) {
                    return fail("invalid_argument", "fullscreen must be a boolean")
                }
                // Games always run full screen here; there is no windowed mode to switch to.
                ok(JsonNull)
            }
            "window.getScale" -> ok(JsonPrimitive(1))
            "window.setScale" -> fail("unsupported", "The game scale cannot be changed on Android")
            "app.close" -> {
                session.close()
                ok(JsonNull)
            }
            "app.restart" -> {
                session.restart()
                ok(JsonNull)
            }
            "log.write" -> {
                writeLog(session.gameId, params)
                ok(JsonNull)
            }
            "screenshot.save" -> ok(
                buildJsonObject {
                    put("outcome", JsonPrimitive("unsupported"))
                    put("path", JsonNull)
                    put("error", JsonNull)
                },
            )
            else -> fail("unsupported", "Unknown method: $method")
        }
    }

    private fun writeLog(gameId: String, params: JsonElement?) {
        val record = requireObject(params)
        val level = record["level"].asStringOrNull()
        val message = record["message"].asStringOrNull()
        if (level !in setOf("info", "warning", "error")) {
            throw HostMethodException("invalid_argument", "level must be info, warning or error")
        }
        if (message == null || message.isEmpty() || message.length > 10_000) {
            throw HostMethodException("invalid_argument", "message must be a non-empty string")
        }
        // Logging is best effort; a full disk must not fail the game's Log node.
        runCatching {
            logsDir.mkdirs()
            val file = File(logsDir, "${GameId.storageKey(gameId)}.log")
            if (file.exists() && file.length() > 2 * 1024 * 1024) {
                file.renameTo(File(logsDir, "${file.name}.1"))
            }
            file.appendText("${IsoTime.now()} [$level] $message\n")
        }
    }

    private class HostMethodException(val code: String, message: String) : Exception(message)

    private fun writeStatus(id: String, state: WriteState) = buildJsonObject {
        put("operationId", JsonPrimitive(id))
        put("state", JsonPrimitive(state.name.lowercase()))
    }

    private fun operationId(params: JsonObject): String? = params["operationId"]?.let {
        requireString(it, "operationId").also { id ->
            if (!validOperationId(id)) throw HostMethodException("invalid_argument", "Invalid operationId")
        }
    }

    private fun requireObject(value: JsonElement?): JsonObject =
        value as? JsonObject ?: throw HostMethodException("invalid_argument", "Parameters must be an object")

    private fun requireString(value: JsonElement?, field: String): String {
        val text = value.asStringOrNull()
        if (text.isNullOrEmpty()) {
            throw HostMethodException("invalid_argument", "$field must be a non-empty string")
        }
        return text
    }

    companion object {
        const val PROTOCOL = 1

        fun ok(result: JsonElement): JsonObject = buildJsonObject {
            put("ok", JsonPrimitive(true))
            put("result", result)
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
    }
}
