package cn.mewbaka.narraleaf.player.core

import java.io.File
import java.io.FileInputStream
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.ATOMIC_MOVE

/** Exercises the coordinator on local JVM fixtures. Device publication uses JNI. */
internal open class JvmSavePlatform(root: File, name: String = "state") : SavePlatform {
    override val stateDirectory = File(root, name)

    override fun checkDirectory(directory: File) {
        Files.createDirectories(directory.toPath())
        identify(directory, true)
    }

    override fun createExclusive(file: File) {
        Files.createFile(file.toPath())
    }

    override fun identify(file: File, directory: Boolean): FileIdentity {
        val path = file.toPath()
        val stat = checkNotNull(entry(file))
        check(if (directory) stat.isDirectory else stat.isRegularFile)
        if ("unix" in path.fileSystem.supportedFileAttributeViews()) {
            val attrs = Files.readAttributes(path, "unix:dev,ino,nlink,ctime", NOFOLLOW_LINKS)
            check(directory || attrs["nlink"] == 1)
            return FileIdentity(attrs["dev"] as Long, attrs["ino"] as Long,
                if (directory) "" else "${attrs["ctime"]}-${stat.lastModifiedTime()}-${stat.size()}")
        }
        return FileIdentity(0, (stat.fileKey() ?: stat.creationTime()).hashCode().toLong(),
            if (directory) "" else "${stat.lastModifiedTime()}-${stat.size()}")
    }

    override fun syncDirectory(directory: File) {
        identify(directory, true)
    }

    override fun readOnly(file: File, expected: FileIdentity): FileInputStream {
        check(identify(file) == expected)
        return file.inputStream()
    }

    override fun publish(temporary: File, sealed: FileIdentity, target: File, original: FileIdentity?): Publication {
        check(identify(temporary) == sealed && temporary.parentFile == target.parentFile)
        if (original == null) {
            try {
                Files.move(temporary.toPath(), target.toPath())
            } catch (_: FileAlreadyExistsException) {
                return Publication.OCCUPIED
            }
        } else {
            check(identify(target) == original)
            Files.move(temporary.toPath(), target.toPath(), ATOMIC_MOVE)
        }
        syncDirectory(target.parentFile!!)
        return Publication.DIRECTORY_SYNCED
    }
}
