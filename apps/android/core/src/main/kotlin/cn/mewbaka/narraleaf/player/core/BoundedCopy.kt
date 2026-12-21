package cn.mewbaka.narraleaf.player.core

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

/**
 * Streaming limits for files copied out of a content URI before format validation.
 *
 * The package and save formats bound their internal records but do not set a total container ceiling.
 * Android still has to stop an arbitrary provider stream before it fills the app cache; these limits
 * are generous enough for real games and saves while keeping imported scratch copies bounded.
 */
object BoundedCopy {
    const val MAX_GAME_PACKAGE_BYTES = 2L * 1024 * 1024 * 1024
    const val MAX_SAVE_FILE_BYTES = 512L * 1024 * 1024
    const val DEFAULT_BUFFER_BYTES = 64 * 1024

    class LimitExceededException(val limit: Long) :
        IOException("Input exceeds the $limit-byte import limit")

    /**
     * Copy [input] to [output] while counting bytes. The over-limit chunk is rejected before it is
     * written, so an oversized stream never materialises past [maxBytes] on disk.
     */
    fun copy(
        input: InputStream,
        output: OutputStream,
        maxBytes: Long,
        bufferSize: Int = DEFAULT_BUFFER_BYTES,
    ): Long {
        require(maxBytes >= 0) { "maxBytes must not be negative" }
        require(bufferSize > 0) { "bufferSize must be positive" }
        val buffer = ByteArray(bufferSize)
        var total = 0L
        while (true) {
            val read = input.read(buffer)
            if (read < 0) {
                return total
            }
            if (read == 0) {
                continue
            }
            if (read.toLong() > maxBytes - total) {
                throw LimitExceededException(maxBytes)
            }
            output.write(buffer, 0, read)
            total += read
        }
    }

    /** Copy into a fresh temporary file or target, removing the partial file on any failure. */
    fun copyToFile(
        input: InputStream,
        target: File,
        maxBytes: Long,
        bufferSize: Int = DEFAULT_BUFFER_BYTES,
    ): Long {
        if (target.exists()) {
            throw IOException("The temporary copy already exists: ${target.path}")
        }
        try {
            target.parentFile?.mkdirs()
            target.outputStream().use { output -> return copy(input, output, maxBytes, bufferSize) }
        } catch (error: Exception) {
            target.delete()
            throw error
        }
    }
}
