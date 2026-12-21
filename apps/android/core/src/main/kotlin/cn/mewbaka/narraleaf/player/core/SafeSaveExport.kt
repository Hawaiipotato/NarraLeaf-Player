package cn.mewbaka.narraleaf.player.core

import java.io.File
import java.io.IOException
import java.io.OutputStream

enum class SaveExportDurability(val wireValue: String) {
    CONFIRMED("confirmed"),
    LIMITED("limited"),
}

data class SafeSaveExportResult(val durability: SaveExportDurability)

/**
 * The small platform surface needed to replace a user-visible export safely.
 *
 * Android's Storage Access Framework cannot atomically rename one document over another. A target is
 * therefore snapshotted before it is opened for writing, and restored if the write or its close
 * fails. [sync] reports whether the platform confirmed the bytes reached storage; providers that
 * cannot promise that (for example SAF providers backed by a pipe) return false and produce a
 * `limited` durability result instead of an unconditional success.
 */
interface SafeSaveExportTarget {
    /** Copy the current target content into [backup]. Return false if it cannot be read. */
    fun snapshotTo(backup: File): Boolean

    /** Open the target for replacement. Called only after a complete snapshot succeeded. */
    fun openOutput(): OutputStream

    /** Flush/sync [output] before it is closed; true means the platform confirmed durability. */
    fun sync(output: OutputStream): Boolean
}

object SafeSaveExport {
    fun write(source: File, target: SafeSaveExportTarget, backup: File): SafeSaveExportResult {
        try {
            if (!target.snapshotTo(backup)) {
                throw IOException("Cannot snapshot the export destination before replacing it")
            }
            return try {
                val durability = target.openOutput().use { output ->
                    source.inputStream().use { input -> input.copyTo(output) }
                    output.flush()
                    if (target.sync(output)) {
                        SaveExportDurability.CONFIRMED
                    } else {
                        SaveExportDurability.LIMITED
                    }
                }
                SafeSaveExportResult(durability)
            } catch (error: Exception) {
                val restored = runCatching {
                    target.openOutput().use { output ->
                        backup.inputStream().use { input -> input.copyTo(output) }
                        output.flush()
                        target.sync(output)
                    }
                }
                if (restored.isFailure) {
                    error.addSuppressed(restored.exceptionOrNull()!!)
                }
                throw error
            }
        } finally {
            backup.delete()
        }
    }
}
