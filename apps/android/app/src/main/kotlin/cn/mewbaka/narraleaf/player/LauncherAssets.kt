package cn.mewbaka.narraleaf.player

import android.content.res.AssetManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import cn.mewbaka.narraleaf.player.core.GameContent
import cn.mewbaka.narraleaf.player.core.GameLibrary
import java.io.ByteArrayInputStream
import java.io.IOException

/**
 * Serves the launcher page from `assets/launcher/` at [ORIGIN], plus the installed games' icons at
 * `/icons/<gameId>/<variant>`. An https origin keeps the page a secure context; the host never
 * resolves, and nothing else is answered.
 */
class LauncherAssets(private val assets: AssetManager, private val library: GameLibrary) {
    fun intercept(request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if (url.scheme != "https" || url.host != HOST) {
            return null
        }
        if (request.method != "GET" && request.method != "HEAD") {
            return text(405, "Method Not Allowed")
        }
        val segments = url.pathSegments
        if (segments.size == 3 && segments[0] == "icons") {
            return icon(segments[1], segments[2])
        }
        val relative = url.path?.trimStart('/').orEmpty().ifEmpty { "index.html" }
        if (relative.split('/').any { it.isEmpty() || it == "." || it == ".." } || '\\' in relative) {
            return text(404, "Not Found")
        }
        return try {
            val stream = assets.open("launcher/$relative")
            val mime = GameContent.mimeType(relative)
            WebResourceResponse(mime, GameContent.encoding(mime), 200, "OK", mapOf("Cache-Control" to "no-cache"), stream)
        } catch (missing: IOException) {
            text(404, "Not Found")
        }
    }

    private fun icon(gameId: String, variant: String): WebResourceResponse {
        val file = runCatching { library.iconFile(gameId, variant) }.getOrNull() ?: return text(404, "Not Found")
        val mime = GameContent.mimeType(file.name)
        return WebResourceResponse(mime, null, 200, "OK", mapOf("Cache-Control" to "no-cache"), file.inputStream())
    }

    private fun text(status: Int, reason: String) = WebResourceResponse(
        "text/plain",
        "utf-8",
        status,
        reason,
        mapOf("Cache-Control" to "no-store"),
        ByteArrayInputStream(reason.toByteArray()),
    )

    companion object {
        const val HOST = "launcher.player.localhost"
        const val ORIGIN = "https://$HOST"
        const val ENTRY_URL = "$ORIGIN/index.html"
    }
}
