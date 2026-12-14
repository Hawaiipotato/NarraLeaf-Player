package cn.mewbaka.narraleaf.player

import android.app.Application
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import cn.mewbaka.narraleaf.player.core.CatalogTranslator
import cn.mewbaka.narraleaf.player.core.GameLibrary
import cn.mewbaka.narraleaf.player.core.HostApi
import cn.mewbaka.narraleaf.player.core.LauncherPaths
import cn.mewbaka.narraleaf.player.core.LauncherService
import cn.mewbaka.narraleaf.player.core.LibraryStateStore
import cn.mewbaka.narraleaf.player.core.SaveStoreRegistry
import cn.mewbaka.narraleaf.player.core.SettingsStore
import cn.mewbaka.narraleaf.player.core.saveMessages
import java.io.File
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Owns the shared stores. Save operations also take the private storage lock.
 * Activities dispatch work to [io] and post results back to [main].
 *
 * Layout under `filesDir`, matching the desktop data directory:
 *
 *     games/                      installed games (GameLibrary)
 *     saves/<pub>__<game>.nlsave  one save file per game, backups in saves/backups
 *     logs/                       log.write output
 *     launcher-settings.json, library-state.json
 */
class PlayerApp : Application() {
    val io: ExecutorService = Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "player-io") }
    private val exports = Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "player-export") }

    // Drain previously queued game requests before dispatching the export. Only the snapshot
    // and short publication transitions need the store owner lock on the export worker.
    fun executeExport(task: Runnable) {
        io.execute { exports.execute(task) }
    }

    val main = Handler(Looper.getMainLooper())

    lateinit var messages: CatalogTranslator
        private set
    lateinit var library: GameLibrary
        private set
    lateinit var saves: SaveStoreRegistry
        private set
    lateinit var settings: SettingsStore
        private set
    lateinit var service: LauncherService
        private set
    lateinit var hostApi: HostApi
        private set

    val launching = CopyOnWriteArraySet<String>()

    @Volatile
    var runningGameId: String? = null
        private set

    private val listeners = CopyOnWriteArraySet<LauncherEvents>()

    override fun onCreate() {
        super.onCreate()
        // Canonical, so paths shown to the user agree (filesDir is /data/user/0/…, which links to /data/data/…).
        val data = filesDir.canonicalFile
        val paths = LauncherPaths(data, File(data, "games"), File(data, "saves"))
        messages = CatalogTranslator(loadCatalogs(), Locale.getDefault().toLanguageTag())
        library = GameLibrary(paths.gamesDir, messages)
        saves = SaveStoreRegistry(
            paths.savesDir, BuildConfig.VERSION_NAME, BundledSQLiteDriver(),
            saveMessages(messages), AndroidSavePlatform(this),
        )
        settings = SettingsStore(File(data, "launcher-settings.json"))
        service = LauncherService(
            library = library,
            saves = saves,
            settings = settings,
            state = LibraryStateStore(File(data, "library-state.json")),
            paths = paths,
            messages = messages,
            playerVersion = BuildConfig.VERSION_NAME,
            iconUrl = { gameId, variant, version -> "${LauncherAssets.ORIGIN}/icons/${encode(gameId)}/$variant?v=$version" },
            runningGameIds = { launching.toSet() + listOfNotNull(runningGameId) },
        )
        hostApi = HostApi(saves, File(data, "logs"), BuildConfig.VERSION_NAME)
        // No game can be running yet, so versions an update replaced can go now.
        io.execute {
            runCatching { saves.recover() }
                .onSuccess { notices -> notices.forEach(::showSaveNotice) }
                .onFailure { showSaveNotice(saveMessages(messages).t("errors.saveJournal")) }
            runCatching { library.cleanupOldVersions() }
        }
    }

    private var lastSaveNotice: String? = null

    fun showSaveNotice(message: String?) {
        main.post {
            if (message != null && message != lastSaveNotice) {
                Toast.makeText(this, message, Toast.LENGTH_LONG).show()
                notifyLibraryChanged()
            }
            lastSaveNotice = message
        }
    }

    fun addListener(listener: LauncherEvents) {
        listeners += listener
    }

    fun removeListener(listener: LauncherEvents) {
        listeners -= listener
    }

    /** Called by [GameActivity] when it starts and when it is destroyed. */
    fun setRunningGame(gameId: String?) {
        val previous = runningGameId
        runningGameId = gameId
        if (gameId != null) launching.remove(gameId)
        previous?.takeIf { it != gameId }?.let { stopped -> listeners.forEach { it.onGameStateChanged(stopped, false) } }
        gameId?.let { started -> listeners.forEach { it.onGameStateChanged(started, true) } }
        listeners.forEach { it.onLibraryChanged() }
    }

    fun notifyLibraryChanged() {
        main.post { listeners.forEach { it.onLibraryChanged() } }
    }

    private fun loadCatalogs(): JsonObject =
        runCatching { assets.open("i18n/catalogs.json").use { Json.parseToJsonElement(it.readBytes().decodeToString()) } }
            .getOrNull() as? JsonObject ?: JsonObject(emptyMap())

    interface LauncherEvents {
        fun onLibraryChanged()

        fun onGameStateChanged(gameId: String, running: Boolean)
    }

    companion object {
        fun encode(value: String): String = URLEncoder.encode(value, "UTF-8").replace("+", "%20")

        fun of(context: android.content.Context): PlayerApp = context.applicationContext as PlayerApp
    }
}

internal fun JsonElement?.stringOrNull(): String? =
    (this as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content
