package cn.mewbaka.narraleaf.player

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.util.Log
import android.graphics.Bitmap
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import android.widget.FrameLayout
import android.widget.TextView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import cn.mewbaka.narraleaf.player.core.BoundedCopy
import cn.mewbaka.narraleaf.player.core.GameLibrary
import cn.mewbaka.narraleaf.player.core.InstallReport
import cn.mewbaka.narraleaf.player.core.LaunchPlan
import cn.mewbaka.narraleaf.player.core.LauncherError
import cn.mewbaka.narraleaf.player.core.LauncherService
import cn.mewbaka.narraleaf.player.core.SafeSaveExport
import cn.mewbaka.narraleaf.player.core.SafeSaveExportTarget
import cn.mewbaka.narraleaf.player.core.SaveExportDurability
import cn.mewbaka.narraleaf.player.core.SettingsStore
import cn.mewbaka.narraleaf.player.core.WebAccessibility
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/**
 * The tile launcher: `packages/launcher-ui` in a WebView, with `window.launcher` provided by
 * `assets/bridge/launcher.js` and answered here. Also the entry point for packages opened from other
 * apps (VIEW and SEND intents).
 *
 * Only the launcher origin's main frame can reach the bridge: the message listener and the injected
 * script are both limited to [LauncherAssets.ORIGIN], and [onBridgeMessage] checks again.
 */
class LauncherActivity : Activity(), PlayerApp.LauncherEvents {
    private lateinit var app: PlayerApp
    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var dialogs: Dialogs
    private var replyProxy: JavaScriptReplyProxy? = null
    private val queuedEvents = mutableListOf<String>()
    private var pendingPick: Pair<Int, (List<Uri>) -> Unit>? = null
    private var pendingPickRequest: Int? = null
    /** Whether the page has a sheet or page open that Back should close (`setBackHandler`). */
    private var backClaimed = false
    private var backCallback: Any? = null
    /** The status bar and gesture bar heights in CSS pixels, handed to the page as `--nl-inset-*`. */
    private var pageInsets = 0f to 0f
    private var webViewDestroyed = false
    /** The preference this Activity's base configuration was built for; changes recreate it. */
    private var configuredTheme = "system"

    /**
     * Apply a fixed light/dark preference to this Activity's resources on every supported Android
     * version. `UiModeManager.setApplicationNightMode` exists only on Android 12+, while the WebView
     * reads `prefers-color-scheme` from its host context's `uiMode`; this is the platform equivalent
     * of AppCompat's night-mode configuration override without adding a dependency.
     */
    override fun attachBaseContext(newBase: Context) {
        val theme = SettingsStore(File(newBase.filesDir, "launcher-settings.json")).get().theme
        configuredTheme = theme
        if (theme != "light" && theme != "dark") {
            super.attachBaseContext(newBase)
            return
        }
        val configuration = Configuration(newBase.resources.configuration)
        val night = if (theme == "dark") Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
        configuration.uiMode = (configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or night
        super.attachBaseContext(newBase.createConfigurationContext(configuration))
    }

    @SuppressLint("RequiresFeature")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pendingPickRequest = savedInstanceState?.getInt(STATE_PENDING_PICK, 0)?.takeIf { it != 0 }
        if (pendingPickRequest != null) {
            // The callback belongs to the destroyed Activity. The WebView reloads after recreation,
            // so fail the interrupted picker visibly instead of silently hanging the page request.
            root.post { toast("info", app.messages.t("errors.pickerInterrupted")) }
        }
        app = PlayerApp.of(this)
        dialogs = Dialogs(this)
        root = FrameLayout(this)
        setContentView(root)
        drawBehindSystemBars()
        root.setOnApplyWindowInsetsListener { view, insets -> applyInsets(view, insets) }

        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            // An outdated system WebView cannot host the launcher safely; say so instead of half-working.
            root.addView(TextView(this).apply { text = app.messages.t("errors.requestFailed"); setPadding(48, 48, 48, 48) })
            return
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        val assets = LauncherAssets(assets, app.library)
        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.textZoom = WebAccessibility.textZoomPercent(resources.configuration.fontScale)
            settings.setSupportZoom(true)
            settings.builtInZoomControls = true
            settings.displayZoomControls = false
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                    assets.intercept(request) ?: blocked()

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    // The launcher is one document; links leave through openExternal.
                    return request.url.host != LauncherAssets.HOST
                }

                override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                    // A new document starts with nothing open; a claim left by the old one would
                    // swallow Back with nothing to close.
                    claimBack(false)
                }

                override fun onPageCommitVisible(view: WebView, url: String?) = pushInsets()

                override fun onPageFinished(view: WebView, url: String?) = pushInsets()

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    // The page cannot be revived in this WebView; destroy it before recreating so no
                    // dead renderer stays attached while the Activity lifecycle replaces it.
                    Log.w(TAG, "Launcher renderer gone (crashed=${detail.didCrash()})")
                    destroyLauncherWebView()
                    recreate()
                    return true
                }
            }
        }
        val origins = setOf(LauncherAssets.ORIGIN)
        WebViewCompat.addWebMessageListener(webView, "__nlLauncherBridge", origins) { _, message, sourceOrigin, isMainFrame, proxy ->
            onBridgeMessage(message, sourceOrigin, isMainFrame, proxy)
        }
        WebViewCompat.addDocumentStartJavaScript(webView, readAsset("bridge/launcher.js"), origins)
        root.addView(webView, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        applyTheme(app.settings.get().theme)
        app.addListener(this)
        webView.loadUrl(LauncherAssets.ENTRY_URL)
        if (savedInstanceState == null) {
            handlePackageIntent(intent)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handlePackageIntent(intent)
    }

    /**
     * While the page claims Back, the gesture closes its top sheet or page (a `back` event) instead
     * of leaving the launcher. From Android 13 a registered callback takes Back (the manifest opts
     * in); before that [onBackPressed] checks the flag.
     */
    private fun claimBack(claimed: Boolean) {
        if (claimed == backClaimed) {
            return
        }
        backClaimed = claimed
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (claimed) {
                val callback = OnBackInvokedCallback { send("back") }
                onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
                backCallback = callback
            } else {
                (backCallback as? OnBackInvokedCallback)?.let(onBackInvokedDispatcher::unregisterOnBackInvokedCallback)
                backCallback = null
            }
        }
    }

    /** Back before Android 13; from 13 on [claimBack]'s callback answers it. */
    @Deprecated("Back before Android 13")
    @SuppressLint("GestureBackNavigation")
    override fun onBackPressed() {
        if (backClaimed) {
            send("back")
        } else {
            super.onBackPressed()
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        pendingPickRequest?.let { outState.putInt(STATE_PENDING_PICK, it) }
    }

    override fun onDestroy() {
        app.removeListener(this)
        dialogs.dismissAll()
        pendingPick?.second?.invoke(emptyList())
        pendingPick = null
        pendingPickRequest = null
        destroyLauncherWebView()
        super.onDestroy()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val theme = app.settings.get().theme
        if (theme != "system") {
            val actualDark = (newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
            if (actualDark != (theme == "dark")) {
                // A fixed preference must not be overwritten when the system theme changes; rebuild
                // the configuration context so the WebView keeps the selected appearance.
                recreate()
                return
            }
        }
        if (::webView.isInitialized && !webViewDestroyed) {
            webView.settings.textZoom = WebAccessibility.textZoomPercent(newConfig.fontScale)
            applyTheme(theme)
        }
    }

    // region Bridge

    @SuppressLint("RequiresFeature") // onCreate refuses to run without WEB_MESSAGE_LISTENER.
    private fun onBridgeMessage(message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, proxy: JavaScriptReplyProxy) {
        if (!isMainFrame || sourceOrigin.toString().trimEnd('/') != LauncherAssets.ORIGIN) {
            return
        }
        if (replyProxy !== proxy) {
            replyProxy = proxy
            queuedEvents.forEach(proxy::postMessage)
            queuedEvents.clear()
        }
        val request = runCatching { Json.parseToJsonElement(message.data ?: "") }.getOrNull() as? JsonObject ?: return
        val id = (request["id"] as? JsonPrimitive)?.content?.toIntOrNull() ?: return
        val method = request["method"].stringOrNull() ?: return
        val args = request["args"] as? JsonArray ?: JsonArray(emptyList())
        val reply = { result: JsonElement ->
            app.main.post {
                proxy.postMessage(buildJsonObject { put("id", JsonPrimitive(id)); put("result", result) }.toString())
            }
            Unit
        }
        try {
            dispatch(method, args, reply)
        } catch (error: Exception) {
            reply(LauncherService.fail("internal", error.message ?: app.messages.t("errors.requestFailed")))
        }
    }

    private fun dispatch(method: String, args: JsonArray, reply: (JsonElement) -> Unit) {
        val service = app.service
        val arg = { index: Int -> args.getOrNull(index) }
        val gameIdArg = { arg(0).stringOrNull() }
        when (method) {
            "getSnapshot" -> background(reply) { service.snapshot(FEATURES) }
            "installFromDialog" -> pickDocuments(REQUEST_INSTALL, multiple = true) { uris ->
                if (uris.isEmpty()) {
                    reply(JsonArray(emptyList()))
                } else {
                    app.io.execute { reply(JsonArray(install(uris).map(LauncherService::installReport))) }
                }
            }
            // Android hands the launcher content URIs, never paths; the page has none to send.
            "installPaths" -> reply(JsonArray(emptyList()))
            "removeGame" -> removeGame(gameIdArg(), reply)
            "launchGame" -> launchGame(arg(0), reply)
            "setGameLaunchMode" -> background(reply, notify = true) { service.setGameLaunchMode(gameIdArg(), arg(1)) }
            "setSettings" -> background(reply, notify = true) {
                service.setSettings(arg(0)).also { result ->
                    if (result.isOk()) {
                        val theme = app.settings.get().theme
                        app.main.post { updateTheme(theme) }
                    }
                }
            }
            "setLayout" -> background(reply, notify = true) { service.setLayout(arg(0)) }
            "getSaveRecoveryNotices" -> background(reply) { service.saveRecoveryNotices() }
            "listSaveRecovery" -> background(reply) { service.listSaveRecovery(gameIdArg()) }
            "listSaves" -> background(reply) { service.listSaves(gameIdArg()) }
            "readSavePreview" -> background(reply) { service.readSavePreview(gameIdArg(), arg(1).stringOrNull()) }
            "deleteSave" -> background(reply, notify = true) { service.deleteSave(gameIdArg(), arg(1).stringOrNull()) }
            "exportSave" -> exportSave(gameIdArg(), reply)
            "importSave" -> importSave(gameIdArg(), reply)
            "openExternal" -> openExternal(arg(0).stringOrNull(), reply)
            "setBackHandler" -> {
                claimBack((arg(0) as? JsonPrimitive)?.content == "true")
                reply(LauncherService.ok(JsonNull))
            }
            "chooseSaveLocation", "resetSaveLocation", "revealSaveLocation", "revealSave", "revealGameFolder", "revealDataFolder" ->
                reply(LauncherService.fail("unsupported", app.messages.t("errors.requestFailed")))
            else -> reply(LauncherService.fail("unsupported", app.messages.t("errors.requestFailed")))
        }
    }

    private fun background(reply: (JsonElement) -> Unit, notify: Boolean = false, block: () -> JsonObject) {
        app.io.execute {
            val result = try {
                block()
            } catch (error: Exception) {
                LauncherService.fail("internal", error.message ?: app.messages.t("errors.requestFailed"))
            }
            if (notify && result.isOk()) {
                app.notifyLibraryChanged()
            }
            reply(result)
        }
    }

    @SuppressLint("RequiresFeature") // As above: the bridge exists only when the feature does.
    private fun send(event: String, payload: JsonElement? = null) {
        val message = buildJsonObject {
            put("event", JsonPrimitive(event))
            payload?.let { put("payload", it) }
        }.toString()
        val proxy = replyProxy
        if (proxy == null) {
            queuedEvents += message
        } else {
            proxy.postMessage(message)
        }
    }

    private fun toast(kind: String, message: String) {
        app.main.post {
            send("toast", buildJsonObject { put("kind", JsonPrimitive(kind)); put("message", JsonPrimitive(message)) })
        }
    }

    override fun onLibraryChanged() = send("libraryChanged")

    override fun onGameStateChanged(gameId: String, running: Boolean) = send(
        "gameStateChanged",
        buildJsonObject {
            put("gameId", JsonPrimitive(gameId))
            put("running", JsonPrimitive(running))
            put("windowId", JsonNull)
        },
    )

    // endregion

    // region Games

    private fun launchGame(request: JsonElement?, reply: (JsonElement) -> Unit) {
        app.io.execute {
            val (plan, failure) = app.service.planLaunch(request)
            if (plan == null) {
                reply(failure ?: LauncherService.fail("internal", app.messages.t("launcher.errors.launchFailed")))
                return@execute
            }
            startPlannedGame(plan, reply)
        }
    }

    /** Start [plan] on the main thread, record the launch and optionally answer a bridge request. */
    private fun startPlannedGame(plan: LaunchPlan, reply: ((JsonElement) -> Unit)? = null) {
        app.launching.add(plan.game.gameId)
        app.main.post {
            try {
                startActivity(GameActivity.intent(this, plan.game.gameId, plan.options))
            } catch (error: Exception) {
                app.launching.remove(plan.game.gameId)
                if (reply != null) {
                    reply(LauncherService.fail("internal", app.messages.t("launcher.errors.launchFailed")))
                } else {
                    toast("error", app.messages.t("launcher.errors.launchFailed"))
                }
                return@post
            }
            app.io.execute {
                app.service.recordLaunch(plan.game.gameId)
                app.notifyLibraryChanged()
                reply?.invoke(LauncherService.ok(JsonNull))
            }
        }
    }

    private fun removeGame(gameId: String?, reply: (JsonElement) -> Unit) {
        app.io.execute {
            val game = gameId?.let(app.library::get)
            if (game == null) {
                reply(LauncherService.fail("not_found", app.messages.t("errors.notInstalled")))
                return@execute
            }
            val t = app.messages
            app.main.post {
                dialogs.choose(
                    t.t("launcher.dialog.remove.title"),
                    "${t.t("launcher.dialog.remove.message", mapOf("title" to game.manifest.title))}\n\n${t.t("launcher.dialog.remove.detail")}",
                    listOf(t.t("launcher.dialog.remove.keepSaves"), t.t("launcher.dialog.remove.deleteSaves"), t.t("common.cancel")),
                ) { choice ->
                    if (choice == 2) {
                        reply(LauncherService.ok(buildJsonObject { put("removed", JsonPrimitive(false)); put("savesDeleted", JsonPrimitive(false)) }))
                        return@choose
                    }
                    background(reply, notify = true) { app.service.removeGame(game.gameId, deleteSaves = choice == 1) }
                }
            }
        }
    }

    private fun handlePackageIntent(intent: Intent?) {
        val uris = intent?.documentUris().orEmpty()
        if (uris.isEmpty()) {
            return
        }
        app.io.execute {
            val reports = install(uris)
            reportInstallResults(reports)
            val gameId = GameLibrary.autoLaunchTarget(reports) ?: return@execute
            val (plan, _) = app.service.planExternalLaunch(gameId)
            if (plan == null) {
                toast("error", app.messages.t("launcher.errors.launchFailed"))
                return@execute
            }
            startPlannedGame(plan)
        }
    }

    /** Copy each document to the cache and install it, asking the library's questions as dialogs. */
    private fun install(uris: List<Uri>): List<InstallReport> {
        val prompts = InstallDialogs(dialogs, app.messages)
        val reports = uris.map { uri ->
            val name = displayName(uri) ?: uri.lastPathSegment ?: "package.nlgame"
            val copy = File(cacheDir, "imports/${UUID.randomUUID()}.nlgame")
            try {
                copyToFile(uri, copy, BoundedCopy.MAX_GAME_PACKAGE_BYTES)
                app.library.install(copy, name, prompts)
            } catch (error: Exception) {
                Log.w(TAG, "Cannot install $name", error)
                InstallReport.Failed(name, LauncherError("io_error", app.messages.t("errors.readPackage")))
            } finally {
                copy.delete()
            }
        }
        reports.filterIsInstance<InstallReport.Failed>().forEach { Log.i(TAG, "Not installed: ${it.file}: ${it.error.code} ${it.error.message}") }
        if (reports.any { it is InstallReport.Installed }) {
            app.service.persistLayout()
            app.notifyLibraryChanged()
        }
        return reports
    }

    /** The desktop's `reportInstallResults`, for packages that arrived from other apps. */
    private fun reportInstallResults(reports: List<InstallReport>) {
        val t = app.messages
        val succeeded = reports.filterIsInstance<InstallReport.Installed>()
        if (succeeded.size == 1) {
            val only = succeeded.single()
            val key = when (only.action) {
                "updated" -> "launcher.install.updated"
                "reinstalled" -> "launcher.install.reinstalled"
                else -> "launcher.install.imported"
            }
            toast("success", t.t(key, mapOf("title" to only.title)))
        } else if (succeeded.size > 1) {
            toast("success", t.tn("launcher.install.importedMany", succeeded.size))
        }
        reports.filterIsInstance<InstallReport.Failed>().firstOrNull()?.let { toast("error", it.error.message) }
    }

    // endregion

    // region Saves

    private fun exportSave(gameId: String?, reply: (JsonElement) -> Unit) {
        if (gameId == null || app.library.get(gameId) == null) {
            reply(LauncherService.fail("not_found", app.messages.t("errors.notInstalled")))
            return
        }
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("application/octet-stream")
            .putExtra(Intent.EXTRA_TITLE, app.service.exportFileName(gameId))
        startPick(REQUEST_EXPORT, intent) { uris ->
            val target = uris.firstOrNull()
            if (target == null) {
                reply(LauncherService.ok(JsonNull))
                return@startPick
            }
            app.executeExport {
                val scratch = File(cacheDir, "exports/${UUID.randomUUID()}.nlsave")
                val previous = File(cacheDir, "exports/${UUID.randomUUID()}.previous")
                try {
                    var durability: SaveExportDurability? = null
                    // The service hands over a verified, pinned snapshot; SafeSaveExport snapshots the
                    // picked document before replacing it and restores it if the provider fails.
                    val result = app.service.exportSave(gameId, scratch) { input ->
                        try {
                            val exported = SafeSaveExport.write(SafExportTarget(target), previous) { output ->
                                input.copyTo(output)
                            }
                            durability = exported.durability
                        } catch (error: Exception) {
                            throw java.io.IOException(app.messages.t("errors.exportFailed"), error)
                        }
                    }
                    if (!result.isOk()) {
                        reply(result)
                        return@executeExport
                    }
                    val name = displayName(target) ?: target.lastPathSegment.orEmpty()
                    reply(
                        LauncherService.ok(
                            buildJsonObject {
                                put("path", JsonPrimitive(name))
                                put("durability", JsonPrimitive((durability ?: SaveExportDurability.LIMITED).wireValue))
                            },
                        ),
                    )
                } catch (error: Exception) {
                    Log.w(TAG, "Cannot export save to $target", error)
                    reply(LauncherService.fail("io_error", app.messages.t("errors.exportFailed")))
                } finally {
                    scratch.delete()
                    previous.delete()
                }
            }
        }
    }

    private fun importSave(gameId: String?, reply: (JsonElement) -> Unit) {
        if (gameId == null || app.library.get(gameId) == null) {
            reply(LauncherService.fail("not_found", app.messages.t("errors.notInstalled")))
            return
        }
        if (app.runningGameId == gameId) {
            reply(LauncherService.fail("conflict", app.messages.t("errors.gameRunningImport")))
            return
        }
        pickDocuments(REQUEST_IMPORT, multiple = false) { uris ->
            val source = uris.firstOrNull()
            if (source == null) {
                reply(LauncherService.ok(JsonNull))
                return@pickDocuments
            }
            app.io.execute {
                val scratch = File(cacheDir, "imports/${UUID.randomUUID()}.nlsave")
                try {
                    copyToFile(source, scratch, BoundedCopy.MAX_SAVE_FILE_BYTES)
                    val result = app.service.importSave(gameId, scratch)
                    if (result.isOk()) {
                        app.notifyLibraryChanged()
                    }
                    reply(result)
                } catch (error: Exception) {
                    reply(LauncherService.fail("io_error", app.messages.t("errors.importFailed")))
                } finally {
                    scratch.delete()
                }
            }
        }
    }

    // endregion

    // region Documents

    private fun pickDocuments(requestCode: Int, multiple: Boolean, onResult: (List<Uri>) -> Unit) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            // Providers rarely know the .nlgame and .nlsave types, so every file is offered and the
            // library or the save validator rejects the wrong ones.
            .setType("*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
        startPick(requestCode, intent, onResult)
    }

    private fun startPick(requestCode: Int, intent: Intent, onResult: (List<Uri>) -> Unit) {
        // One picker at a time; a second request cancels the first.
        pendingPick?.second?.invoke(emptyList())
        pendingPick = requestCode to onResult
        pendingPickRequest = requestCode
        try {
            startActivityForResult(intent, requestCode)
        } catch (missing: ActivityNotFoundException) {
            pendingPick = null
            pendingPickRequest = null
            onResult(emptyList())
        }
    }

    @Deprecated("Activity results without androidx.activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val pending = pendingPick?.takeIf { it.first == requestCode } ?: return
        pendingPick = null
        pendingPickRequest = null
        val uris = if (resultCode != RESULT_OK || data == null) {
            emptyList()
        } else {
            val clip = data.clipData
            if (clip != null) (0 until clip.itemCount).map { clip.getItemAt(it).uri } else listOfNotNull(data.data)
        }
        pending.second(uris)
    }

    /**
     * SAF has no portable atomic rename. [SafeSaveExport] snapshots the chosen document before
     * replacing it and restores it if writing fails; FD sync confirms durability where the provider
     * exposes a file descriptor, otherwise the result is explicitly `limited`.
     */
    private inner class SafExportTarget(private val uri: Uri) : SafeSaveExportTarget {
        override fun snapshotTo(backup: File): Boolean {
            val input = runCatching { contentResolver.openInputStream(uri) }.getOrNull() ?: return false
            return runCatching {
                input.use { source ->
                    BoundedCopy.copyToFile(source, backup, BoundedCopy.MAX_SAVE_FILE_BYTES)
                }
            }.isSuccess
        }

        override fun openOutput(): OutputStream {
            val descriptor = contentResolver.openFileDescriptor(uri, "wt")
            if (descriptor != null) {
                return ParcelFileDescriptor.AutoCloseOutputStream(descriptor)
            }
            return contentResolver.openOutputStream(uri, "wt") ?: error("No output stream for $uri")
        }

        override fun sync(output: OutputStream): Boolean {
            val fileOutput = output as? FileOutputStream ?: return false
            return runCatching { fileOutput.fd.sync() }.isSuccess
        }
    }

    private fun copyToFile(uri: Uri, target: File, maxBytes: Long) {
        val declared = declaredSize(uri)
        if (declared != null && declared > maxBytes) {
            throw BoundedCopy.LimitExceededException(maxBytes)
        }
        val input = contentResolver.openInputStream(uri) ?: error("No input stream for $uri")
        input.use { stream -> BoundedCopy.copyToFile(stream, target, maxBytes) }
    }

    private fun declaredSize(uri: Uri): Long? = runCatching {
        contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null
        }
    }.getOrNull()

    private fun displayName(uri: Uri): String? = runCatching {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }.getOrNull()

    // endregion

    private fun openExternal(url: String?, reply: (JsonElement) -> Unit) {
        val uri = url?.let(Uri::parse)
        if (uri == null || uri.scheme !in setOf("http", "https", "mailto")) {
            reply(LauncherService.fail("invalid_argument", app.messages.t("errors.externalUrl")))
            return
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
            reply(LauncherService.ok(JsonNull))
        } catch (missing: ActivityNotFoundException) {
            reply(LauncherService.fail("unsupported", app.messages.t("errors.requestFailed")))
        }
    }

    private fun destroyLauncherWebView() {
        if (!::webView.isInitialized || webViewDestroyed) {
            return
        }
        webViewDestroyed = true
        replyProxy = null
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
    }

    /**
     * The page follows prefers-color-scheme, which the WebView takes from this Activity's
     * configuration: [attachBaseContext] supplies a fixed light/dark mode, while `system` uses the
     * current configuration. Updating the preference recreates the Activity so the WebView picks up
     * the new configuration on every supported Android version.
     */
    private fun updateTheme(theme: String) {
        applyTheme(theme)
        if (theme != configuredTheme && !isFinishing) {
            configuredTheme = theme
            recreate()
        }
    }

    private fun applyTheme(theme: String) {
        val dark = when (theme) {
            "dark" -> true
            "light" -> false
            else -> (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        }
        val color = getColor(if (dark) R.color.surface_dark else R.color.surface_light)
        root.setBackgroundColor(color)
        if (::webView.isInitialized && !webViewDestroyed) {
            webView.setBackgroundColor(color)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (dark) 0 else light, light)
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = LAYOUT_BEHIND_BARS or
                (if (dark) 0 else View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR)
        }
    }

    /**
     * The page runs edge to edge: its app bar sits under the status bar and its lists scroll under
     * the gesture bar, padded by `--nl-inset-top` and `--nl-inset-bottom`. The sides (a display
     * cutout, a landscape navigation bar) and the keyboard are still padded here, so the page only
     * ever deals with the top and bottom bars.
     */
    @Suppress("DEPRECATION") // statusBarColor and navigationBarColor: what Android 14 and earlier read.
    private fun drawBehindSystemBars() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false)
        } else {
            window.decorView.systemUiVisibility = window.decorView.systemUiVisibility or LAYOUT_BEHIND_BARS
        }
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            window.isStatusBarContrastEnforced = false
        }
    }

    private fun applyInsets(view: View, insets: WindowInsets): WindowInsets {
        val left: Int
        val right: Int
        val top: Int
        val bottom: Int
        val keyboard: Int
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            left = bars.left
            right = bars.right
            top = bars.top
            bottom = bars.bottom
            keyboard = insets.getInsets(WindowInsets.Type.ime()).bottom
        } else {
            @Suppress("DEPRECATION")
            val stableBottom = insets.stableInsetBottom
            @Suppress("DEPRECATION")
            val windowBottom = insets.systemWindowInsetBottom
            @Suppress("DEPRECATION")
            left = insets.systemWindowInsetLeft
            @Suppress("DEPRECATION")
            right = insets.systemWindowInsetRight
            @Suppress("DEPRECATION")
            top = insets.systemWindowInsetTop
            bottom = stableBottom
            keyboard = if (windowBottom > stableBottom) windowBottom else 0
        }
        // With the keyboard up the WebView ends above it, so nothing of the page is under the
        // gesture bar any more.
        view.setPadding(left, 0, right, keyboard)
        val density = resources.displayMetrics.density
        pageInsets = top / density to (if (keyboard > 0) 0 else bottom) / density
        pushInsets()
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsets.CONSUMED
        } else {
            @Suppress("DEPRECATION")
            insets.consumeSystemWindowInsets()
        }
    }

    private fun pushInsets() {
        if (!::webView.isInitialized || webViewDestroyed) {
            return
        }
        val (top, bottom) = pageInsets
        webView.evaluateJavascript(
            "(s=>{s.setProperty('--nl-inset-top','${top}px');s.setProperty('--nl-inset-bottom','${bottom}px')})(document.documentElement.style)",
            null,
        )
    }

    private fun readAsset(path: String): String = assets.open(path).use { it.readBytes().decodeToString() }

    companion object {
        private const val TAG = "NarraLeafLauncher"
        private const val REQUEST_INSTALL = 1
        private const val REQUEST_EXPORT = 2
        private const val REQUEST_IMPORT = 3
        private const val STATE_PENDING_PICK = "pending-pick"

        @Suppress("DEPRECATION")
        private const val LAYOUT_BEHIND_BARS = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
            View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION

        /** What this host offers beyond the common API (`LauncherFeatures`). */
        val FEATURES = buildJsonObject {
            put("revealInFileManager", JsonPrimitive(false))
            put("dragAndDrop", JsonPrimitive(false))
        }

        private fun blocked() = WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), "".byteInputStream())
    }
}

internal fun JsonObject.isOk(): Boolean = (this["ok"] as? JsonPrimitive)?.content == "true"

/**
 * Documents delivered by VIEW or SEND. Some share targets put the URI only in ClipData, and
 * ACTION_SEND_MULTIPLE can use either EXTRA_STREAM or ClipData, so collect all sources and remove
 * duplicates while preserving order.
 */
internal fun Intent.documentUris(): List<Uri> {
    val candidates = when (action) {
        Intent.ACTION_VIEW -> listOfNotNull(data)
        Intent.ACTION_SEND -> listOfNotNull(streamExtra())
        Intent.ACTION_SEND_MULTIPLE -> streamExtras()
        else -> emptyList()
    }.toMutableList()
    val clip = clipData
    if (clip != null) {
        for (index in 0 until clip.itemCount) {
            clip.getItemAt(index).uri?.let(candidates::add)
        }
    }
    return candidates.distinct()
}

@Suppress("DEPRECATION")
private fun Intent.streamExtra(): Uri? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java) else getParcelableExtra(Intent.EXTRA_STREAM)

@Suppress("DEPRECATION")
private fun Intent.streamExtras(): List<Uri> =
    (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java) else getParcelableArrayListExtra(Intent.EXTRA_STREAM))
        .orEmpty()
