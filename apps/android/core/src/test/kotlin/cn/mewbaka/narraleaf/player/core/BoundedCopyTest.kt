package cn.mewbaka.narraleaf.player.core

import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import kotlin.io.path.createTempDirectory
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class BoundedCopyTest {
    private lateinit var root: File

    @BeforeEach
    fun setUp() {
        root = createTempDirectory("bounded-copy-kt-").toFile()
    }

    @AfterEach
    fun tearDown() {
        root.deleteRecursively()
    }

    @Test
    fun `copies a stream at the exact limit`() {
        val target = File(root, "exact.nlsave")
        val bytes = ByteArray(64) { index -> (index * 7).toByte() }
        val copied = ByteArrayInputStream(bytes).use {
            BoundedCopy.copyToFile(it, target, maxBytes = bytes.size.toLong(), bufferSize = 5)
        }
        assertEquals(bytes.size.toLong(), copied)
        assertTrue(bytes.contentEquals(target.readBytes()))
    }

    @Test
    fun `rejects an oversized stream and removes the partial temporary file`() {
        val target = File(root, "too-large.nlgame")
        val source = ByteArray(128) { it.toByte() }
        val error = assertThrows<BoundedCopy.LimitExceededException> {
            ByteArrayInputStream(source).use {
                BoundedCopy.copyToFile(it, target, maxBytes = 20, bufferSize = 7)
            }
        }
        assertEquals(20, error.limit)
        assertFalse(target.exists())
        assertFalse(target.parentFile.listFiles()!!.any { it.name.endsWith(".tmp") })
    }

    @Test
    fun `removes the partial file when the provider input fails`() {
        val target = File(root, "provider-failed.nlsave")
        val failing = object : InputStream() {
            var read = 0
            override fun read(): Int = if (read++ < 8) read else throw IOException("provider stream failed")
        }
        assertThrows<IOException> {
            failing.use { BoundedCopy.copyToFile(it, target, maxBytes = 1024, bufferSize = 2) }
        }
        assertFalse(target.exists())
    }

    @Test
    fun `does not overwrite an existing temporary path`() {
        val target = File(root, "existing.nlsave").apply { writeText("keep me") }
        assertThrows<IOException> {
            ByteArrayInputStream(byteArrayOf(1, 2, 3)).use {
                BoundedCopy.copyToFile(it, target, maxBytes = 10)
            }
        }
        assertEquals("keep me", target.readText())
    }
}
