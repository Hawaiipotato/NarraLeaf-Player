package cn.mewbaka.narraleaf.player

import android.content.Context
import android.content.ContextWrapper
import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants.*
import androidx.test.platform.app.InstrumentationRegistry
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import cn.mewbaka.narraleaf.player.core.FileIdentity
import cn.mewbaka.narraleaf.player.core.Publication
import cn.mewbaka.narraleaf.player.core.SavePlatform
import cn.mewbaka.narraleaf.player.core.SaveStoreException
import cn.mewbaka.narraleaf.player.core.SaveStoreRegistry
import cn.mewbaka.narraleaf.player.core.Translator
import kotlinx.serialization.json.JsonPrimitive
import cn.mewbaka.narraleaf.player.PrivateSavePublication.Area
import cn.mewbaka.narraleaf.player.PrivateSavePublication.Failure
import cn.mewbaka.narraleaf.player.PrivateSavePublication.Result
import cn.mewbaka.narraleaf.player.PrivateSavePublication.State
import cn.mewbaka.narraleaf.player.PrivateSavePublication.finish
import cn.mewbaka.narraleaf.player.PrivateSavePublication.publish
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class PrivateSavePublicationTest {
    @Test
    fun publishesSameObjectInEachAreaAndBorrowsHandle() = fixture { context, saves ->
        for ((area, dir) in listOf(
            Area.SAVES to saves,
            Area.BACKUPS to File(saves, "backups"),
            Area.EXPORTS to File(context.cacheDir, "exports"),
        )) {
            dir.mkdirs()
            val source = temporary(dir)
            val target = File(dir, "档案-𠀀-e\u0301.nlsave")
            val sealed = Os.lstat(source.path)
            open(dir).use { parent ->
                val result = publish(context, area, parent, source.name, sealed, target.name)
                assertEquals(Result(State.DIRECTORY_SYNCED), result)
                assertEquals(Os.lstat(dir.path).st_ino, Os.fstat(parent.fileDescriptor).st_ino)
            }
            assertFalse(source.exists())
            assertEquals("new", target.readText())
            val published = Os.lstat(target.path)
            assertEquals(sealed.st_dev, published.st_dev)
            assertEquals(sealed.st_ino, published.st_ino)
        }
    }

    @Test
    fun preservesBothObjectsOnCollisionIncludingDanglingLink() = fixture { context, dir ->
        val source = temporary(dir)
        val target = File(dir, "same.nlsave").apply { writeText("old") }
        val link = File(dir, "link.nlsave")
        Os.symlink("missing", link.path)
        val sealed = Os.lstat(source.path)
        open(dir).use { parent ->
            for (entry in listOf(target, link)) {
                val original = Os.lstat(entry.path)
                val result = publish(context, Area.SAVES, parent, source.name, sealed, entry.name)
                assertEquals(State.REJECTED, result.state)
                assertEquals(Failure.OCCUPIED, result.failure)
                assertEquals(original.st_ino, Os.lstat(entry.path).st_ino)
                assertEquals(sealed.st_ino, Os.lstat(source.path).st_ino)
            }
        }
        assertEquals("missing", Os.readlink(link.path))
        assertEquals("new", source.readText())
        assertEquals("old", target.readText())
    }

    @Test
    fun competingPublishersLeaveTheLosingSourceIntact() = fixture { context, dir ->
        val sources = List(2) { temporary(dir) }
        val sealed = sources.map { Os.lstat(it.path) }
        val target = File(dir, "race.nlsave")
        val pool = Executors.newFixedThreadPool(2)
        val start = CountDownLatch(1)
        try {
            val attempts = sources.mapIndexed { index, source ->
                pool.submit<Result> {
                    open(dir).use { parent ->
                        start.await()
                        publish(context, Area.SAVES, parent, source.name, sealed[index], target.name)
                    }
                }
            }
            start.countDown()
            val results = attempts.map { it.get() }
            val winner = results.indices.single { results[it].state == State.DIRECTORY_SYNCED }
            val loser = 1 - winner
            assertEquals(State.REJECTED, results[loser].state)
            assertEquals(Failure.OCCUPIED, results[loser].failure)
            assertEquals(sealed[winner].st_ino, Os.lstat(target.path).st_ino)
            assertFalse(sources[winner].exists())
            assertEquals(sealed[loser].st_ino, Os.lstat(sources[loser].path).st_ino)
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun rejectsClosedHandleAndMissingSourceBeforeSwitch() = fixture { context, dir ->
        val source = temporary(dir)
        val sealed = Os.lstat(source.path)
        val target = File(dir, "new.nlsave")
        fun attempt(parent: ParcelFileDescriptor) =
            publish(context, Area.SAVES, parent, source.name, sealed, target.name)
        val closed = open(dir)
        closed.close()
        assertEquals(Result(State.REJECTED, Failure.IO, EBADF), attempt(closed))
        assertEquals(sealed.st_ino, Os.lstat(source.path).st_ino)
        Files.delete(source.toPath())
        open(dir).use { assertEquals(Result(State.REJECTED, Failure.CHANGED, ENOENT), attempt(it)) }
        assertFalse(target.exists())
    }

    @Test
    fun rejectsReplacedSourceAndSymlink() = fixture { context, dir ->
        val source = temporary(dir)
        val sealed = Os.lstat(source.path)
        val original = File(dir, ".original.tmp")
        Files.move(source.toPath(), original.toPath())
        source.writeText("replacement")
        open(dir).use { parent ->
            fun checkChanged() {
                val result = publish(context, Area.SAVES, parent, source.name, sealed, "new.nlsave")
                assertEquals(Result(State.REJECTED, Failure.CHANGED), result)
            }
            checkChanged()
            assertEquals("replacement", source.readText())
            Files.delete(source.toPath())
            Os.symlink(original.path, source.path)
            checkChanged()
            assertEquals(original.path, Os.readlink(source.path))
        }
        assertFalse(File(dir, "new.nlsave").exists())
    }

    @Test
    fun rejectsReboundParentAndLinkedBackupAncestor() = fixture { context, dir ->
        val backups = File(dir, "backups").apply { mkdir() }
        val source = temporary(backups)
        val sealed = Os.lstat(source.path)
        val moved = File(context.filesDir, "moved")
        open(backups).use { parent ->
            Files.move(dir.toPath(), moved.toPath())
            val replacement = File(dir, "backups").apply { mkdirs() }
            fun checkChanged() {
                val result = publish(context, Area.BACKUPS, parent, source.name, sealed, "new.nlsave")
                assertEquals(Result(State.REJECTED, Failure.CHANGED), result)
            }
            checkChanged()
            Files.delete(replacement.toPath())
            Files.delete(dir.toPath())
            Os.symlink(moved.path, dir.path)
            checkChanged()
            assertTrue(source.exists())
        }
    }

    @Test
    fun rejectsEscapesAndNamesThatCannotRoundTrip() = fixture { context, dir ->
        val source = temporary(dir)
        val sealed = Os.lstat(source.path)
        open(dir).use { parent ->
            val invalid = Result(State.REJECTED, Failure.INVALID_NAME)
            for (name in listOf("../a", "/a", "a/b", "a\\b", "a\u0000b", "\uD800", "界".repeat(84))) {
                assertEquals(invalid, publish(context, Area.SAVES, parent, source.name, sealed, "$name.nlsave"))
            }
            for (name in listOf("../a.tmp", ".import-a.tmp", "a.tmp", ".a.nlsave")) {
                assertEquals(invalid, publish(context, Area.SAVES, parent, name, sealed, "new.nlsave"))
            }
        }
        assertTrue(source.exists())
    }

    @Test
    fun separatesRefusalUnknownAndFailedDirectorySync() {
        fun failed(code: Int) = finish(code) { error("unexpected sync") }
        for (code in listOf(ENOSYS, EOPNOTSUPP, EINVAL, EXDEV)) {
            assertEquals(Result(State.REJECTED, Failure.UNSUPPORTED, code), failed(code))
        }
        assertEquals(Result(State.REJECTED, Failure.PERMISSION, EACCES), failed(EACCES))
        for (code in listOf(EACCES, EPERM, EROFS)) assertEquals(Publication.PERMISSION, failed(code).publication())
        assertEquals(Publication.UNSUPPORTED, failed(ENOSYS).publication())
        assertEquals(Publication.SWITCHED, finish(0) { throw ErrnoException("fsync", EACCES) }.publication())
        assertEquals(Result(State.REJECTED, Failure.IO, EIO), failed(-EIO))
        assertEquals(Result(State.UNKNOWN, Failure.IO, EIO), failed(EIO))
        assertEquals(Result(State.UNKNOWN, Failure.IO, EINTR), failed(EINTR))
        val switched = finish(0) { throw ErrnoException("fsync", EIO) }
        assertEquals(Result(State.SWITCHED, Failure.IO, EIO), switched)
    }

    @Test
    fun exportWorkerDrainsPriorRequestsAndLetsLaterGameRequestsRun() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as PlayerApp
        val prior = CountDownLatch(1)
        val started = CountDownLatch(1)
        val resume = CountDownLatch(1)
        val finished = CountDownLatch(1)
        app.io.execute { prior.countDown() }
        app.executeExport {
            if (prior.count == 0L) started.countDown()
            resume.await(15, TimeUnit.SECONDS)
            finished.countDown()
        }
        try {
            assertTrue(started.await(5, TimeUnit.SECONDS))
            app.io.submit { }.get(5, TimeUnit.SECONDS)
        } finally {
            resume.countDown()
            assertTrue(finished.await(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun realStoresPublishDeliverAndReplaceWithVerifiedBackup() = fixture { context, dir ->
        context.cacheDir.mkdirs()
        val game = "@narraleaf/fixture"
        fun registry() = SaveStoreRegistry(
            dir, "test", BundledSQLiteDriver(), Translator { key, _ -> key }, AndroidSavePlatform(context),
        )
        val first = registry().get(game)
        val other = registry().get(game)
        assertTrue(first.listHeaders().isEmpty())
        assertFalse(first.file.exists())
        first.setPersistence("key", JsonPrimitive(1))
        val cache = File(context.cacheDir, "exports/current.nlsave")
        val input = File(context.cacheDir, "selected.nlsave")
        first.exportTo(cache) { stream ->
            input.outputStream().use { stream.copyTo(it) }
            assertTrue(input.readBytes().contentEquals(cache.readBytes()))
        }
        assertFalse(cache.exists())
        other.setPersistence("key", JsonPrimitive(2))
        val old = Os.lstat(first.file.path)
        first.importFrom(input)
        assertTrue(old.st_ino != Os.lstat(first.file.path).st_ino)
        assertEquals(JsonPrimitive(1), other.getPersistence("key"))
        val backup = registry().backupsFor(game).single()
        other.importFrom(backup)
        assertEquals(JsonPrimitive(2), first.getPersistence("key"))
        assertTrue(registry().recover().isEmpty())
    }

    @Test
    fun refusesChangedOriginalAtTheSingleSwitch() = fixture { context, dir ->
        val target = File(dir, "save.nlsave").apply { writeText("old") }
        val original = Os.lstat(target.path)
        val candidate = temporary(dir)
        assertTrue(target.renameTo(File(dir, "previous")))
        target.writeText("changed")
        open(dir).use { parent ->
            val result = publish(context, Area.SAVES, parent, candidate.name, Os.lstat(candidate.path), target.name, original)
            assertEquals(Result(State.REJECTED, Failure.CHANGED), result)
        }
        assertEquals("changed", target.readText())
        assertEquals("new", candidate.readText())
    }

    @Test
    fun reopensPublishedSaveWhenTheNativeReplyWasLost() = fixture { context, dir ->
        val actual = AndroidSavePlatform(context)
        var calls = 0
        val interrupted = object : SavePlatform by actual {
            override fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?): Publication {
                calls++
                assertEquals(Publication.DIRECTORY_SYNCED, actual.publish(temporary, sealed, target, original))
                return Publication.UNKNOWN
            }
        }
        fun registry() = SaveStoreRegistry(dir, "test", BundledSQLiteDriver(), Translator { key, _ -> key }, interrupted)
        val game = "@narraleaf/restart"
        val error = runCatching { registry().get(game).setPersistence("key", JsonPrimitive(1)) }.exceptionOrNull()
        assertTrue(error is SaveStoreException)
        assertEquals("errors.saveUnknown", error?.message)
        assertTrue("errors.saveRecovered" in registry().recover())
        assertTrue(registry().recover().isEmpty())
        assertEquals(JsonPrimitive(1), registry().get(game).getPersistence("key"))
        assertEquals(1, calls)
    }

    private fun temporary(dir: File) = File(dir, ".存档-${UUID.randomUUID()}.tmp").apply { writeText("new") }

    private fun open(dir: File) = ParcelFileDescriptor.open(dir, ParcelFileDescriptor.MODE_READ_ONLY)

    private fun fixture(block: (Context, File) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(base.cacheDir.toPath(), "private-save-").toFile().canonicalFile
        val context = object : ContextWrapper(base) {
            override fun getFilesDir() = File(root, "files")
            override fun getCacheDir() = File(root, "cache")
        }
        try {
            block(context, File(context.filesDir, "saves").apply { mkdirs() })
        } finally {
            Files.walk(root.toPath()).use { paths ->
                paths.sorted(Comparator.reverseOrder()).forEach { Files.delete(it) }
            }
        }
    }
}
