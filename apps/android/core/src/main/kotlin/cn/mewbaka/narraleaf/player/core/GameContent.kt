package cn.mewbaka.narraleaf.player.core

import java.io.File

/**
 * The request rules of the desktop's `game-server.ts`, without the transport: which file a path
 * names inside an install directory, how a `Range` header is read, and which headers go out. The
 * Android app answers WebView requests with these.
 */
object GameContent {
    /** Loose enough for a Studio web build, tight enough to keep remote script out of the page. */
    val CSP = listOf(
        "default-src 'self' data: blob:",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' data: blob: http: https:",
        "worker-src 'self' blob:",
    ).joinToString("; ")

    private val MIME_TYPES = mapOf(
        "html" to "text/html", "htm" to "text/html", "js" to "text/javascript", "mjs" to "text/javascript",
        "css" to "text/css", "json" to "application/json", "png" to "image/png", "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg", "webp" to "image/webp", "gif" to "image/gif", "svg" to "image/svg+xml",
        "ico" to "image/x-icon", "woff" to "font/woff", "woff2" to "font/woff2", "ttf" to "font/ttf",
        "otf" to "font/otf", "mp3" to "audio/mpeg", "ogg" to "audio/ogg", "wav" to "audio/wav",
        "m4a" to "audio/mp4", "mp4" to "video/mp4", "webm" to "video/webm", "txt" to "text/plain",
        "wasm" to "application/wasm",
    )
    private val TEXTUAL = setOf("text/html", "text/javascript", "text/css", "application/json", "text/plain", "image/svg+xml")

    data class ByteRange(val start: Long, val end: Long) {
        val length: Long get() = end - start + 1
    }

    /** What a `Range` header asks for: nothing (whole file), a satisfiable range, or a 416. */
    sealed interface RangeRequest {
        data object Whole : RangeRequest
        data object Unsatisfiable : RangeRequest
        data class Partial(val range: ByteRange) : RangeRequest
    }

    fun mimeType(name: String): String = MIME_TYPES[name.substringAfterLast('.', "").lowercase()] ?: "application/octet-stream"

    /** The charset a WebView response needs for [mime], or null for binary types. */
    fun encoding(mime: String): String? = if (mime in TEXTUAL) "utf-8" else null

    fun isHtml(name: String): Boolean = mimeType(name) == "text/html"

    /**
     * The file a decoded URL path names inside [root], or null when the path is empty, carries a NUL
     * or a backslash, or resolves outside the root. `/` names nothing: the entry is requested by name.
     */
    fun resolve(root: File, decodedPath: String?): File? {
        val relative = decodedPath?.trimStart('/') ?: return null
        if (relative.isEmpty() || '\u0000' in relative || '\\' in relative) {
            return null
        }
        val base = root.canonicalFile
        val target = File(base, relative).canonicalFile
        return target.takeIf { it.path.startsWith(base.path + File.separator) }
    }

    /** `parseRange` from `game-server.ts`. */
    fun parseRange(value: String?, size: Long): RangeRequest {
        if (value == null) {
            return RangeRequest.Whole
        }
        val match = RANGE.matchEntire(value.trim()) ?: return RangeRequest.Unsatisfiable
        val (rawStart, rawEnd) = match.destructured
        if (rawStart.isEmpty() && rawEnd.isEmpty()) {
            return RangeRequest.Unsatisfiable
        }
        if (rawStart.isEmpty()) {
            val suffix = rawEnd.toLongOrNull() ?: return RangeRequest.Unsatisfiable
            if (suffix <= 0 || size == 0L) {
                return RangeRequest.Unsatisfiable
            }
            return RangeRequest.Partial(ByteRange(maxOf(0, size - suffix), size - 1))
        }
        val start = rawStart.toLongOrNull() ?: return RangeRequest.Unsatisfiable
        val end = if (rawEnd.isEmpty()) size - 1 else rawEnd.toLongOrNull() ?: return RangeRequest.Unsatisfiable
        if (start > end || start >= size) {
            return RangeRequest.Unsatisfiable
        }
        return RangeRequest.Partial(ByteRange(start, minOf(end, size - 1)))
    }

    /** Headers every served file carries; the CSP only on HTML documents. */
    fun baseHeaders(name: String): Map<String, String> = buildMap {
        put("Accept-Ranges", "bytes")
        put("Cache-Control", "no-cache")
        put("X-Content-Type-Options", "nosniff")
        if (isHtml(name)) {
            put("Content-Security-Policy", CSP)
        }
    }

    private val RANGE = Regex("^bytes=(\\d*)-(\\d*)$")
}
