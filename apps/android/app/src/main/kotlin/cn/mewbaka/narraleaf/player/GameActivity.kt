package cn.mewbaka.narraleaf.player

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import cn.mewbaka.narraleaf.player.core.GameId
import cn.mewbaka.narraleaf.player.core.GameManifest
import cn.mewbaka.narraleaf.player.core.GameSession
import cn.mewbaka.narraleaf.player.core.HostApi
import cn.mewbaka.narraleaf.player.core.LaunchOptions
import cn.mewbaka.narraleaf.player.core.WebAccessibility
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/**
 * One running game, full screen. The page is served from `https://<publisher>.<game>.game.localhost`
 * (the desktop's hostname rule), so each game has its own origin and its own IndexedDB.
 *
 * Host API v1 reaches [HostApi] through a message channel limited to that origin; requests from
 * any other origin or from a subframe are dropped, and the gameId is this activity's, never one
 * read from the request (the desktop's `resolveGameSender` rule).
 */
class GameActivity : Activity() {
    private lateinit var app: PlayerApp
    private lateinit var webView: WebView
    private lateinit var dialogs: Dialogs
    private lateinit var session: Session
    private lateinit var origin: String
    private lateinit var entryUrl: String
    private var backCallback: Any? = null
    private var webViewDestroyed = false
    private var failureShown = false

    @SuppressLint("RequiresFeature")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = PlayerApp.of(this)
        dialogs = Dialogs(this)
        val gameId = intent.getStringExtra(EXTRA_GAME_ID)
        val game = gameId?.takeIf(GameId::isValid)?.let(app.library::get)
        if (game == null) {
            showGameFailure(app.messages.t("errors.notInstalled"))
            return
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            gameId?.let { app.launching.remove(it) }
            showGameFailure(app.messages.t("errors.requestFailed"))
            return
        }
        val mode = intent.getStringExtra(EXTRA_MODE)?.takeIf { it in LaunchOptions.MODES } ?: "start"
        val options = LaunchOptions(mode, intent.getStringExtra(EXTRA_SAVE_ID)?.takeIf { mode == "continue" })
        session = Session(game.gameId, game.current.installId, game.manifest, options)
        val hostname = GameId.hostname(game.gameId)
        origin = "https://$hostname"
        entryUrl = "$origin/" + game.manifest.entry.split('/').joinToString("/") { PlayerApp.encode(it) }

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        val server = GameContentServer(hostname, game.installDir)
        webView = WebView(this).apply {
            setBackgroundColor(android.graphics.Color.BLACK)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.mediaPlaybackRequiresUserGesture = false
            settings.textZoom = WebAccessibility.textZoomPercent(resources.configuration.fontScale)
            // Games own their touch gestures; system font scaling still follows accessibility settings.
            settings.setSupportZoom(false)
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                    server.intercept(request)
                        ?: WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), "".byteInputStream())

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                    // A game is one document on its own origin; it never navigates elsewhere.
                    request.url.host != hostname

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (request.isForMainFrame) {
                        Log.w(TAG, "Game document failed to load (${error.errorCode})")
                        showGameFailure(app.messages.t("errors.requestFailed"))
                    }
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    // The renderer crashed or was reclaimed for memory. The page cannot come back, and
                    // its unsaved progress is gone with it, so clean up the dead WebView and show a
                    // recoverable return path instead of silently killing the Activity.
                    Log.w(TAG, "Game renderer gone (crashed=${detail.didCrash()})")
                    destroyGameView()
                    if (::session.isInitialized && app.runningGameId == session.gameId) {
                        app.setRunningGame(null)
                    }
                    showGameFailure(
                        app.messages.t("game.crashed.detail"),
                        retryable = true,
                        title = app.messages.t("game.crashed.title"),
                    )
                    return true
                }
            }
        }
        val origins = setOf(origin)
        WebViewCompat.addWebMessageListener(webView, "__nlHostBridge", origins) { _, message, sourceOrigin, isMainFrame, proxy ->
            onHostMessage(message, sourceOrigin, isMainFrame, proxy)
        }
        WebViewCompat.addDocumentStartJavaScript(webView, hostScript(game.manifest, options), origins)
        setContentView(webView)
        registerBack()
        app.setRunningGame(game.gameId)
        webView.loadUrl(entryUrl)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::webView.isInitialized && !webViewDestroyed) {
            webView.settings.textZoom = WebAccessibility.textZoomPercent(newConfig.fontScale)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            enterImmersiveMode()
        }
    }

    override fun onPause() {
        super.onPause()
        if (::webView.isInitialized) {
            webView.onPause()
        }
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) {
            webView.onResume()
        }
    }

    override fun onDestroy() {
        dialogs.dismissAll()
        if (::webView.isInitialized) {
            unregisterBack()
            destroyGameView()
        }
        if (::session.isInitialized && app.runningGameId == session.gameId) {
            app.setRunningGame(null)
        }
        super.onDestroy()
    }

    private fun destroyGameView() {
        if (!::webView.isInitialized || webViewDestroyed) {
            return
        }
        webViewDestroyed = true
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
    }

    /**
     * A dead renderer cannot draw the game itself. Retry recreates this Activity with the same
     * Intent, which keeps the original launch mode and saveId; Back leaves the game.
     */
    private fun showGameFailure(message: String, retryable: Boolean = false, title: String? = null) {
        if (failureShown || isFinishing || isDestroyed) {
            return
        }
        failureShown = true
        unregisterBack()
        val t = app.messages
        val heading = title ?: t.t("launcher.errors.launchFailed")
        val buttons = if (retryable) {
            listOf(t.t("common.retry"), t.t("common.back"))
        } else {
            listOf(t.t("common.back"))
        }
        dialogs.choose(heading, message, buttons) { choice ->
            when {
                retryable && choice == 0 -> {
                    failureShown = false
                    recreate()
                }
                else -> if (!isFinishing) finish()
            }
        }
    }

    @SuppressLint("RequiresFeature") // onCreate refuses to run without WEB_MESSAGE_LISTENER.
    private fun onHostMessage(message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, proxy: JavaScriptReplyProxy) {
        if (!isMainFrame || sourceOrigin.toString().trimEnd('/') != origin) {
            return
        }
        val request = runCatching { Json.parseToJsonElement(message.data ?: "") }.getOrNull() as? JsonObject ?: return
        val id = (request["id"] as? JsonPrimitive)?.content?.toIntOrNull() ?: return
        val method = request["method"].stringOrNull()
        val params = request["params"]
        app.io.execute {
            val response = app.hostApi.dispatch(session, method, params)
            if (method in setOf("saves.write", "saves.delete", "persistence.setValue", "persistence.removeValue")) {
                val error = response["error"] as? JsonObject
                app.showSaveNotice(error?.get("message").stringOrNull())
            }
            app.main.post {
                if (!isDestroyed) {
                    proxy.postMessage(buildJsonObject { put("id", JsonPrimitive(id)); put("response", response) }.toString())
                }
            }
        }
    }

    private fun hostScript(manifest: GameManifest, options: LaunchOptions): String {
        val boot = buildJsonObject {
            put("protocol", JsonPrimitive(HostApi.PROTOCOL))
            put("capabilities", JsonArray(app.hostApi.capabilitiesFor(manifest).map(::JsonPrimitive)))
            put("launchOptions", options.toJson())
        }
        val template = assets.open("bridge/game-host.js").use { it.readBytes().decodeToString() }
        return template.replace("/*__NL_BOOT__*/", boot.toString())
    }

    /** Back asks before leaving: an Activity that just finished would drop everything since the last save. */
    private fun registerBack() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val callback = OnBackInvokedCallback { confirmLeave() }
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
            backCallback = callback
        }
    }

    private fun unregisterBack() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            (backCallback as? OnBackInvokedCallback)?.let(onBackInvokedDispatcher::unregisterOnBackInvokedCallback)
        }
    }

    /** Back before Android 13; from 13 on [registerBack]'s callback answers it (the manifest opts in). */
    @Deprecated("Back before Android 13")
    @SuppressLint("MissingSuperCall", "GestureBackNavigation")
    override fun onBackPressed() {
        confirmLeave()
    }

    private fun confirmLeave() {
        if (failureShown) {
            finish()
            return
        }
        val t = app.messages
        dialogs.choose(t.t("game.leave.title"), t.t("game.leave.detail"), listOf(t.t("game.leave.confirm"), t.t("common.cancel"))) { choice ->
            if (choice == 0) {
                finish()
            }
        }
    }

    private fun enterImmersiveMode() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false)
            window.insetsController?.apply {
                hide(WindowInsets.Type.systemBars())
                systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        }
    }

    private inner class Session(
        override val gameId: String,
        override val installId: String,
        override val manifest: GameManifest,
        override val launchOptions: LaunchOptions,
    ) : GameSession {
        override fun close() {
            app.main.post { finish() }
        }

        override fun restart() {
            app.main.post {
                if (!isDestroyed) {
                    webView.loadUrl(entryUrl)
                }
            }
        }
    }

    companion object {
        private const val TAG = "NarraLeafGame"
        private const val EXTRA_GAME_ID = "gameId"
        private const val EXTRA_MODE = "mode"
        private const val EXTRA_SAVE_ID = "saveId"

        fun intent(context: Context, gameId: String, options: LaunchOptions): Intent =
            Intent(context, GameActivity::class.java)
                .putExtra(EXTRA_GAME_ID, gameId)
                .putExtra(EXTRA_MODE, options.mode)
                .putExtra(EXTRA_SAVE_ID, options.saveId)
    }
}
