package cn.mewbaka.narraleaf.player

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import cn.mewbaka.narraleaf.player.core.GameContent
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile

/**
 * Answers a game WebView's requests for its own origin from the install directory, with the
 * desktop server's rules (`GameContent`). Range requests are served from a [RandomAccessFile] so
 * seeking in music and video works without reading whole files.
 */
class GameContentServer(private val hostname: String, private val root: File) {
    fun intercept(request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if (url.scheme != "https" || url.host != hostname) {
            return null
        }
        val method = request.method.uppercase()
        if (method != "GET" && method != "HEAD") {
            return text(405, "Method Not Allowed")
        }
        val file = GameContent.resolve(root, url.path) ?: return text(404, "Not Found")
        if (!file.isFile) {
            return text(404, "Not Found")
        }
        val size = file.length()
        val mime = GameContent.mimeType(file.name)
        val headers = LinkedHashMap(GameContent.baseHeaders(file.name))
        val rangeHeader = request.requestHeaders.entries.firstOrNull { it.key.equals("Range", ignoreCase = true) }?.value
        return when (val range = GameContent.parseRange(rangeHeader, size)) {
            GameContent.RangeRequest.Unsatisfiable -> {
                headers["Content-Range"] = "bytes */$size"
                WebResourceResponse(mime, null, 416, "Range Not Satisfiable", headers, ByteArrayInputStream(ByteArray(0)))
            }
            GameContent.RangeRequest.Whole -> {
                headers["Content-Length"] = size.toString()
                WebResourceResponse(mime, GameContent.encoding(mime), 200, "OK", headers, body(method, file, 0, size))
            }
            is GameContent.RangeRequest.Partial -> {
                headers["Content-Range"] = "bytes ${range.range.start}-${range.range.end}/$size"
                headers["Content-Length"] = range.range.length.toString()
                WebResourceResponse(mime, GameContent.encoding(mime), 206, "Partial Content", headers, body(method, file, range.range.start, range.range.length))
            }
        }
    }

    private fun body(method: String, file: File, start: Long, length: Long): InputStream =
        if (method == "HEAD") ByteArrayInputStream(ByteArray(0)) else FileSlice(file, start, length)

    private fun text(status: Int, reason: String) = WebResourceResponse(
        "text/plain",
        "utf-8",
        status,
        reason,
        mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff"),
        ByteArrayInputStream(reason.toByteArray()),
    )

    /** [length] bytes of [file] from [start]. */
    private class FileSlice(file: File, start: Long, private var remaining: Long) : InputStream() {
        private val handle = RandomAccessFile(file, "r").apply { seek(start) }

        override fun read(): Int {
            if (remaining <= 0) {
                return -1
            }
            val value = handle.read()
            if (value >= 0) {
                remaining -= 1
            }
            return value
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (remaining <= 0) {
                return -1
            }
            val count = handle.read(buffer, offset, minOf(length.toLong(), remaining).toInt())
            if (count > 0) {
                remaining -= count
            }
            return count
        }

        override fun available(): Int = minOf(remaining, Int.MAX_VALUE.toLong()).toInt()

        override fun close() = handle.close()
    }
}
