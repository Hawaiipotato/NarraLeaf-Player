package cn.mewbaka.narraleaf.player

import android.content.Context
import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants.*
import android.system.StructStat
import java.io.File

/**
 * Callers pin the parent and keep the directory tree and sealed temporary file under
 * exclusive control through the switch and subsequent content verification.
 */
internal object PrivateSavePublication {
    enum class Area { SAVES, BACKUPS, EXPORTS }
    enum class State { REJECTED, UNKNOWN, SWITCHED, DIRECTORY_SYNCED }
    enum class Failure { INVALID_NAME, CHANGED, OCCUPIED, UNSUPPORTED, PERMISSION, IO }
    data class Result(val state: State, val failure: Failure? = null, val errno: Int? = null)

    /**
     * Use the app [context] and [sealedFile] recorded at validation. Sync the file and
     * persist the intent first. Keep [parent] open until return, then close it as owner.
     * UNKNOWN and SWITCHED require reconciliation. DIRECTORY_SYNCED still requires
     * reopening and checking the published object.
     */
    fun publish(
        context: Context,
        area: Area,
        parent: ParcelFileDescriptor,
        temporary: String,
        sealedFile: StructStat,
        destination: String,
        original: StructStat? = null,
    ): Result {
        val from = temporary.encodeToByteArray()
        val to = destination.encodeToByteArray()
        if (original != null && area != Area.SAVES) return Result(State.REJECTED, Failure.CHANGED)
        if (!temporary.startsWith('.') || !temporary.endsWith(".tmp") || temporary.startsWith(".import-") ||
            !destination.endsWith(".nlsave") ||
            !validName(temporary, from) || !validName(destination, to)
        ) return Result(State.REJECTED, Failure.INVALID_NAME)

        val fd = try {
            val number = parent.fd
            if (number < 0) return failure(State.REJECTED, EBADF)
            val directory = Os.fstat(parent.fileDescriptor)
            if (!matches(context, area, directory) || sealedFile.st_dev != directory.st_dev) {
                return Result(State.REJECTED, Failure.CHANGED)
            }
            number
        } catch (e: ErrnoException) {
            return failure(State.REJECTED, e.errno)
        } catch (_: IllegalStateException) {
            return failure(State.REJECTED, EBADF)
        } catch (_: SecurityException) {
            return Result(State.REJECTED, Failure.PERMISSION)
        }

        val code = try {
            System.loadLibrary("save_publication")
            renameChecked(
                fd, from, to, sealedFile.st_dev, sealedFile.st_ino,
                original != null, original?.st_dev ?: 0L, original?.st_ino ?: 0L,
            )
        } catch (_: UnsatisfiedLinkError) {
            return Result(State.REJECTED, Failure.UNSUPPORTED)
        } catch (_: SecurityException) {
            return Result(State.REJECTED, Failure.PERMISSION)
        }
        return finish(code) { Os.fsync(parent.fileDescriptor) }
    }

    private fun validName(name: String, bytes: ByteArray): Boolean =
        bytes.size in 1..255 && '/' !in name && '\\' !in name && '\u0000' !in name &&
            bytes.decodeToString() == name

    private fun matches(context: Context, area: Area, directory: StructStat): Boolean {
        val root = if (area == Area.EXPORTS) context.cacheDir else context.filesDir
        val saves = File(root, "saves")
        val path = when (area) {
            Area.SAVES -> saves
            Area.BACKUPS -> File(saves, "backups")
            Area.EXPORTS -> File(root, "exports")
        }
        fun owned(stat: StructStat) = S_ISDIR(stat.st_mode) && stat.st_uid == Os.getuid()
        if (!owned(Os.lstat(root.path))) return false
        if (area == Area.BACKUPS && !owned(Os.lstat(saves.path))) return false
        val current = Os.lstat(path.path)
        return owned(current) && current.st_dev == directory.st_dev && current.st_ino == directory.st_ino
    }

    // A positive code came from the switch itself. Only definite refusals permit a fresh attempt.
    internal fun finish(code: Int, sync: () -> Unit): Result {
        if (code == Int.MIN_VALUE) return Result(State.REJECTED, Failure.CHANGED)
        if (code < 0) return failure(State.REJECTED, -code)
        if (code > 0) {
            val state = when (code) {
                EEXIST, ENOTEMPTY, ENOSYS, EOPNOTSUPP, EINVAL, EXDEV, EACCES, EPERM, EROFS,
                ENOENT, ENOTDIR, EISDIR, EBADF, ENAMETOOLONG -> State.REJECTED
                else -> State.UNKNOWN
            }
            return failure(state, code)
        }
        return try {
            sync()
            Result(State.DIRECTORY_SYNCED)
        } catch (e: ErrnoException) {
            failure(State.SWITCHED, e.errno)
        } catch (_: IllegalStateException) {
            failure(State.SWITCHED, EBADF)
        } catch (_: SecurityException) {
            Result(State.SWITCHED, Failure.PERMISSION)
        }
    }

    private fun failure(state: State, errno: Int): Result = Result(
        state,
        when (errno) {
            EEXIST, ENOTEMPTY -> Failure.OCCUPIED
            ENOSYS, EOPNOTSUPP, EINVAL, EXDEV -> Failure.UNSUPPORTED
            EACCES, EPERM, EROFS -> Failure.PERMISSION
            ENOENT, ENOTDIR, ELOOP -> Failure.CHANGED
            else -> Failure.IO
        },
        errno,
    )

    private external fun renameChecked(
        parent: Int, from: ByteArray, to: ByteArray, device: Long, inode: Long,
        replace: Boolean, originalDevice: Long, originalInode: Long,
    ): Int
}
