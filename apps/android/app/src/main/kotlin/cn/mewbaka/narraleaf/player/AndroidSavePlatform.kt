package cn.mewbaka.narraleaf.player

import android.content.Context
import android.os.Build
import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants.*
import android.system.StructStat
import cn.mewbaka.narraleaf.player.PrivateSavePublication.Area
import cn.mewbaka.narraleaf.player.PrivateSavePublication.Failure
import cn.mewbaka.narraleaf.player.PrivateSavePublication.State
import cn.mewbaka.narraleaf.player.core.FileIdentity
import cn.mewbaka.narraleaf.player.core.Publication
import cn.mewbaka.narraleaf.player.core.SavePlatform
import java.io.File
import java.io.FileInputStream
import java.nio.file.FileAlreadyExistsException

/** Every writer of these three private directories participates in the same coordinator. */
internal class AndroidSavePlatform(private val context: Context) : SavePlatform {
    private val files = context.filesDir.canonicalFile
    private val saves = File(files, "saves")
    private val backups = File(saves, "backups")
    private val exports = File(context.cacheDir, "exports")
    override val stateDirectory = File(files, "save-state")

    override fun checkDirectory(directory: File) {
        val parent = when (directory) {
            saves, stateDirectory -> files
            backups -> saves.also { checkDirectory(it) }
            exports -> context.cacheDir
            else -> error("Unexpected save directory")
        }
        val root = identify(parent, true)
        try {
            Os.mkdir(directory.path, 448) // 0700
        } catch (error: ErrnoException) {
            if (error.errno != EEXIST) throw error
        }
        identify(directory, true)
        check(identify(parent, true) == root)
        syncDirectory(parent)
    }

    override fun notifyUser(message: String) {
        (context as? PlayerApp)?.showSaveNotice(message)
    }

    override fun createExclusive(file: File) {
        try {
            Os.close(Os.open(file.path, O_CREAT or O_WRONLY or O_EXCL or O_NOFOLLOW, 384)) // 0600
        } catch (error: ErrnoException) {
            if (error.errno == EEXIST) throw FileAlreadyExistsException(file.path)
            throw error
        }
    }

    override fun identify(file: File, directory: Boolean) = identity(Os.lstat(file.path), directory)

    private fun identity(stat: StructStat, directory: Boolean = false): FileIdentity {
        check(stat.st_uid == Os.getuid())
        check(if (directory) S_ISDIR(stat.st_mode) else S_ISREG(stat.st_mode) && stat.st_nlink == 1L)
        val version = when {
            directory -> ""
            Build.VERSION.SDK_INT >= 27 -> "${stat.st_ctim.tv_nsec}:${stat.st_mtim.tv_nsec}"
            else -> ""
        }
        return FileIdentity(stat.st_dev, stat.st_ino,
            if (directory) "" else "${stat.st_size}:${stat.st_mode}:${stat.st_ctime}:${stat.st_mtime}:$version")
    }

    private fun open(file: File, directory: Boolean): ParcelFileDescriptor {
        val flags = O_RDONLY or O_NOFOLLOW
        val fd = Os.open(file.path, flags, 0)
        return try {
            identity(Os.fstat(fd), directory)
            ParcelFileDescriptor.dup(fd)
        } finally {
            Os.close(fd)
        }
    }

    override fun syncDirectory(directory: File) {
        open(directory, true).use {
            check(identity(Os.fstat(it.fileDescriptor), true) == identify(directory, true))
            Os.fsync(it.fileDescriptor)
        }
    }

    override fun readOnly(file: File, expected: FileIdentity): FileInputStream {
        val descriptor = open(file, false)
        try {
            check(identity(Os.fstat(descriptor.fileDescriptor)) == expected)
            return ParcelFileDescriptor.AutoCloseInputStream(descriptor)
        } catch (error: Throwable) {
            descriptor.close()
            throw error
        }
    }

    override fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?): Publication {
        val parent = target.parentFile!!
        val area = when (parent) {
            saves -> Area.SAVES
            backups -> Area.BACKUPS
            exports -> Area.EXPORTS
            else -> return Publication.REJECTED
        }
        if (parent != temporary.parentFile || (original != null && area != Area.SAVES)) return Publication.REJECTED
        return open(parent, true).use { directory ->
            val work = Os.lstat(temporary.path)
            val previous = original?.let { Os.lstat(target.path) }
            if (identity(work) != sealed || previous?.let { identity(it) } != original) return Publication.REJECTED
            val result = PrivateSavePublication.publish(
                context, area, directory, temporary.name, work, target.name, previous,
            )
            result.publication()
        }
    }
}

internal fun PrivateSavePublication.Result.publication(): Publication = when (state) {
    State.UNKNOWN -> Publication.UNKNOWN
    State.SWITCHED -> Publication.SWITCHED
    State.DIRECTORY_SYNCED -> Publication.DIRECTORY_SYNCED
    State.REJECTED -> when (failure) {
        Failure.OCCUPIED -> Publication.OCCUPIED
        Failure.PERMISSION -> Publication.PERMISSION
        Failure.UNSUPPORTED -> Publication.UNSUPPORTED
        else -> Publication.REJECTED
    }
}
