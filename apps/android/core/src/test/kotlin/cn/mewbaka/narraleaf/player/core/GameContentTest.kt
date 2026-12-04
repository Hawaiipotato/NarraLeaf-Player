package cn.mewbaka.narraleaf.player.core

import cn.mewbaka.narraleaf.player.core.GameContent.ByteRange
import cn.mewbaka.narraleaf.player.core.GameContent.RangeRequest
import java.io.File
import kotlin.io.path.createTempDirectory
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class GameContentTest {
    @Test
    fun `parses ranges like the desktop server`() {
        assertEquals(RangeRequest.Whole, GameContent.parseRange(null, 100))
        assertEquals(RangeRequest.Partial(ByteRange(0, 99)), GameContent.parseRange("bytes=0-", 100))
        assertEquals(RangeRequest.Partial(ByteRange(10, 19)), GameContent.parseRange("bytes=10-19", 100))
        assertEquals(RangeRequest.Partial(ByteRange(90, 99)), GameContent.parseRange("bytes=90-500", 100))
        assertEquals(RangeRequest.Partial(ByteRange(80, 99)), GameContent.parseRange("bytes=-20", 100))
        assertEquals(RangeRequest.Partial(ByteRange(0, 99)), GameContent.parseRange("bytes=-500", 100))
        for (bad in listOf("bytes=-", "bytes=20-10", "bytes=100-", "bytes=-0", "items=0-1", "bytes=0-1,5-6")) {
            assertEquals(RangeRequest.Unsatisfiable, GameContent.parseRange(bad, 100), bad)
        }
        assertEquals(10L, ByteRange(10, 19).length)
    }

    @Test
    fun `resolves only files inside the install directory`() {
        val root = createTempDirectory("content-kt-").toFile()
        try {
            File(root, "assets").mkdirs()
            File(root, "assets/a b.png").writeText("x")
            File(root.parentFile, "${root.name}-secret").writeText("no")
            assertEquals(File(root, "assets/a b.png").canonicalFile, GameContent.resolve(root, "/assets/a b.png"))
            assertNull(GameContent.resolve(root, "/"))
            assertNull(GameContent.resolve(root, null))
            assertNull(GameContent.resolve(root, "/../${root.name}-secret"))
            assertNull(GameContent.resolve(root, "/assets/../../x"))
            assertNull(GameContent.resolve(root, "/assets\\a.png"))
            assertNull(GameContent.resolve(root, "/a\u0000.png"))
        } finally {
            root.deleteRecursively()
            File(root.parentFile, "${root.name}-secret").delete()
        }
    }

    @Test
    fun `labels files and adds the CSP to documents only`() {
        assertEquals("text/javascript", GameContent.mimeType("player.JS"))
        assertEquals("application/octet-stream", GameContent.mimeType("data.bin"))
        assertEquals("utf-8", GameContent.encoding("text/html"))
        assertNull(GameContent.encoding("image/png"))
        assertTrue("Content-Security-Policy" in GameContent.baseHeaders("index.html"))
        assertTrue("Content-Security-Policy" !in GameContent.baseHeaders("player.js"))
    }
}
