package cn.mewbaka.narraleaf.player.core

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import kotlin.io.path.createTempDirectory
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class SafeSaveExportTest {
    private lateinit var root: File

    @BeforeEach
    fun setUp() {
        root = createTempDirectory("safe-export-kt-").toFile()
    }

    @AfterEach
    fun tearDown() {
        root.deleteRecursively()
    }

    private class MemoryTarget(
        initial: String,
        private val snapshotReadable: Boolean = true,
        private val syncConfirmed: Boolean = false,
        private val firstWriteLimit: Int? = null,
        private val firstCloseFails: Boolean = false,
    ) : SafeSaveExportTarget {
        var content = initial.toByteArray()
        var outputOpened = 0
        var syncCalls = 0

        override fun snapshotTo(backup: File): Boolean {
            if (!snapshotReadable) return false
            backup.writeBytes(content)
            return true
        }

        override fun openOutput(): OutputStream {
            val open = outputOpened++
            content = ByteArray(0)
            val writeLimit = if (open == 0) firstWriteLimit else null
            val closeFails = open == 0 && firstCloseFails
            return object : ByteArrayOutputStream() {
                override fun write(buffer: ByteArray, offset: Int, length: Int) {
                    if (writeLimit != null && size() + length > writeLimit) {
                        throw IOException("provider short write")
                    }
                    super.write(buffer, offset, length)
                }

                override fun close() {
                    super.close()
                    if (closeFails) throw IOException("provider close failed")
                    content = toByteArray()
                }
            }
        }

        override fun sync(output: OutputStream): Boolean {
            syncCalls += 1
            return syncConfirmed
        }
    }

    private fun source(text: String = "replacement save"): File = File(root, "source.nlsave").apply { writeText(text) }

    @Test
    fun `reports confirmed only when sync succeeds and limited when it is unsupported`() {
        val confirmed = MemoryTarget("old", syncConfirmed = true)
        val first = SafeSaveExport.write(source(), confirmed, File(root, "confirmed.backup"))
        assertEquals(SaveExportDurability.CONFIRMED, first.durability)
        assertEquals("replacement save", confirmed.content.decodeToString())

        val limited = MemoryTarget("old", syncConfirmed = false)
        val second = SafeSaveExport.write(source("new limited"), limited, File(root, "limited.backup"))
        assertEquals(SaveExportDurability.LIMITED, second.durability)
        assertEquals("new limited", limited.content.decodeToString())
        assertEquals(1, limited.syncCalls)
    }

    @Test
    fun `restores the previous target when the provider fails during a write`() {
        val target = MemoryTarget("original export", firstWriteLimit = 4)
        val backup = File(root, "export.backup")

        val error = assertThrows<IOException> {
            SafeSaveExport.write(source(), target, backup)
        }
        assertEquals("provider short write", error.message)
        assertEquals("original export", target.content.decodeToString())
        assertEquals(2, target.outputOpened)
        assertFalse(backup.exists())
    }

    @Test
    fun `restores the previous target when closing the provider stream fails`() {
        val target = MemoryTarget("original close-safe", firstCloseFails = true)
        val backup = File(root, "close.backup")

        assertThrows<IOException> {
            SafeSaveExport.write(source(), target, backup)
        }
        assertEquals("original close-safe", target.content.decodeToString())
        assertEquals(2, target.outputOpened)
        assertFalse(backup.exists())
    }

    @Test
    fun `never opens the destination when its previous content cannot be snapshotted`() {
        val target = MemoryTarget("must survive", snapshotReadable = false)
        assertThrows<IOException> {
            SafeSaveExport.write(source(), target, File(root, "unreadable.backup"))
        }
        assertEquals(0, target.outputOpened)
        assertEquals("must survive", target.content.decodeToString())
        assertFalse(File(root, "unreadable.backup").exists())
    }
}
