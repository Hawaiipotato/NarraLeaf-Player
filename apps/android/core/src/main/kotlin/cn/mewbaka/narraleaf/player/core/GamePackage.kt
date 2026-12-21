package cn.mewbaka.narraleaf.player.core

import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest

data class PackageReadResult(
    val index: PackageIndex,
    val manifest: GameManifest,
    val bodyLength: Long,
    val byteLength: Long,
    /** Who signed the package; null for an unsigned one. A bad signature throws instead. */
    val signer: PackageSigner?,
    /** SHA-256 of every byte in the container, used to reject package swaps after confirmation. */
    val packageSha256: String,
)

data class PackageExtractResult(
    val extractedCount: Int,
    val extractedBytes: Long,
    /** Checked again on extraction so a file swapped after [GamePackage.read] cannot slip through. */
    val signer: PackageSigner?,
    /** The game the extracted index names, so a caller can tell it apart from the one it read. */
    val gameId: String,
    /** The manifest actually found in the extracted package; never taken from the pre-prompt read. */
    val manifest: GameManifest,
    /** SHA-256 of the package handle that was extracted, compared with the confirmed package. */
    val packageSha256: String,
)

/**
 * Reading and extracting a `.nlgame` from disk, ported from `@narraleaf/player-format`'s `node.ts`.
 *
 * The reader never trusts a size before checking the sum against the body length, and never
 * allocates what the trailer asks for before bounding it. Extraction verifies every hash, so a
 * package truncated or edited in place fails at install rather than at a missing asset during play.
 */
object GamePackage {
    private const val COPY_CHUNK_BYTES = 256 * 1024

    fun read(file: File): PackageReadResult = open(file).use { handle ->
        val (index, indexStart, byteLength) = readIndex(handle)
        val signer = PackageSigning.verify(index)
        val manifest = readManifest(handle, index)
        PackageReadResult(
            index,
            manifest,
            indexStart - PackageFormat.BODY_OFFSET,
            byteLength,
            signer,
            sha256(handle),
        )
    }

    /**
     * The manifest [index] names, checked the way every reader needs it.
     *
     * Reading and extraction must agree on which game a package carries. The index is what an
     * install records and what extraction trusts for every other entry, so a manifest naming another
     * game is a package that must fail here rather than after the launcher has decided on an
     * identity.
     */
    private fun readManifest(handle: RandomAccessFile, index: PackageIndex): GameManifest {
        val manifestEntry = PackageFormat.locate(index).firstOrNull { it.entry.path == GameManifest.FILENAME }
            ?: throw PlayerPackageException(PackageErrorCode.MISSING_MANIFEST, "The package has no manifest.json")
        val manifestBytes = readExact(handle, manifestEntry.offset, manifestEntry.entry.size.toIntChecked())
        if (sha256Hex(manifestBytes) != manifestEntry.entry.sha256) {
            // The signature covers the hash, not the bytes; without this the launcher would show a
            // title the publisher never signed until extraction caught it.
            throw PlayerPackageException(PackageErrorCode.CHECKSUM_MISMATCH, "Checksum mismatch for \"manifest.json\"")
        }
        val manifest = parseManifest(manifestBytes)
        if (manifest.gameId != index.gameId) {
            throw PlayerPackageException(
                PackageErrorCode.INVALID_MANIFEST,
                "manifest.json names \"${manifest.gameId}\" but the index names \"${index.gameId}\"",
            )
        }
        return manifest
    }

    /**
     * Extract every directory and file into [destination], which must not already hold any of them.
     * On failure the caller removes [destination]; this never leaves a half-verified install looking
     * complete because the library only switches to a version after this returns.
     */
    fun extract(file: File, destination: File, verify: Boolean = true): PackageExtractResult = open(file).use { handle ->
        val (index) = readIndex(handle)
        val signer = if (verify) PackageSigning.verify(index) else null
        // The install records the game the index names; the files on disk must belong to that same
        // game. Enforced here as well as in [read] so a package swapped in while a dialog was open
        // cannot be extracted under an identity its manifest does not carry.
        val manifest = readManifest(handle, index)
        if (!destination.isDirectory && !destination.mkdirs()) {
            throw PlayerPackageException(PackageErrorCode.IO_ERROR, "Cannot create ${destination.path}")
        }
        val root = destination.canonicalFile
        for (directory in index.directories) {
            val target = resolveInside(root, directory)
            if (!target.isDirectory && !target.mkdirs()) {
                throw PlayerPackageException(PackageErrorCode.IO_ERROR, "Cannot create \"$directory\"")
            }
        }
        var extractedBytes = 0L
        val buffer = ByteArray(COPY_CHUNK_BYTES)
        for (location in PackageFormat.locate(index)) {
            val entry = location.entry
            val target = resolveInside(root, entry.path)
            target.parentFile?.let { parent ->
                if (!parent.isDirectory && !parent.mkdirs()) {
                    throw PlayerPackageException(PackageErrorCode.IO_ERROR, "Cannot create the folder for \"${entry.path}\"")
                }
            }
            if (!target.createNewFile()) {
                throw PlayerPackageException(PackageErrorCode.IO_ERROR, "\"${entry.path}\" already exists")
            }
            val digest = MessageDigest.getInstance("SHA-256")
            FileOutputStream(target).use { out ->
                handle.seek(location.offset)
                var remaining = entry.size
                while (remaining > 0) {
                    val length = minOf(buffer.size.toLong(), remaining).toInt()
                    try {
                        handle.readFully(buffer, 0, length)
                    } catch (_: EOFException) {
                        throw PlayerPackageException(PackageErrorCode.IO_ERROR, "The package ended earlier than its index says")
                    }
                    if (verify) {
                        digest.update(buffer, 0, length)
                    }
                    out.write(buffer, 0, length)
                    remaining -= length
                }
                out.fd.sync()
            }
            if (verify && digest.digest().toHex() != entry.sha256) {
                throw PlayerPackageException(PackageErrorCode.CHECKSUM_MISMATCH, "Checksum mismatch for \"${entry.path}\"")
            }
            extractedBytes += entry.size
        }
        PackageExtractResult(
            index.files.size,
            extractedBytes,
            signer,
            index.gameId,
            manifest,
            sha256(handle),
        )
    }

    private data class IndexRead(val index: PackageIndex, val indexStart: Long, val byteLength: Long)

    /** Check the magic and trailer, then decode the index. Shared by every reader entry point. */
    private fun readIndex(handle: RandomAccessFile): IndexRead {
        val byteLength = handle.length()
        if (byteLength < PackageFormat.BODY_OFFSET + PackageFormat.INDEX_LENGTH_SIZE) {
            throw PlayerPackageException(PackageErrorCode.NOT_A_PACKAGE, "This file is too small to be a game package")
        }
        val head = readExact(handle, 0, PackageFormat.BODY_OFFSET)
        val version = PackageFormat.readVersion(head)
            ?: throw PlayerPackageException(PackageErrorCode.NOT_A_PACKAGE, "This file is not a NarraLeaf Player game package")
        if (version > PackageFormat.FORMAT_VERSION) {
            throw PlayerPackageException(
                PackageErrorCode.UNSUPPORTED_VERSION,
                "This package uses format version $version, which this Player does not read",
            )
        }
        val trailer = readExact(handle, byteLength - PackageFormat.INDEX_LENGTH_SIZE, PackageFormat.INDEX_LENGTH_SIZE)
        val indexLength = (trailer[0].toLong() and 0xff) or
            ((trailer[1].toLong() and 0xff) shl 8) or
            ((trailer[2].toLong() and 0xff) shl 16) or
            ((trailer[3].toLong() and 0xff) shl 24)
        val indexStart = byteLength - PackageFormat.INDEX_LENGTH_SIZE - indexLength
        // Bound the declared length before allocating: a crafted trailer could ask for 4 GiB.
        if (indexLength == 0L || indexLength > PackageFormat.INDEX_MAX_BYTES || indexStart < PackageFormat.BODY_OFFSET) {
            throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "The package index length is invalid")
        }
        val indexBytes = readExact(handle, indexStart, indexLength.toInt())
        val index = PackageFormat.decodeIndex(indexBytes, indexStart - PackageFormat.BODY_OFFSET)
        return IndexRead(index, indexStart, byteLength)
    }

    private fun parseManifest(bytes: ByteArray): GameManifest {
        val element = JsonValues.parseUtf8(bytes)
            ?: throw PlayerPackageException(PackageErrorCode.INVALID_MANIFEST, "manifest.json is not valid JSON")
        return try {
            GameManifests.parse(element)
        } catch (error: ManifestException) {
            throw PlayerPackageException(PackageErrorCode.INVALID_MANIFEST, error.message ?: "Invalid manifest")
        }
    }

    private fun open(file: File): RandomAccessFile = try {
        RandomAccessFile(file, "r")
    } catch (error: IOException) {
        throw PlayerPackageException(PackageErrorCode.IO_ERROR, error.message ?: "Cannot open ${file.name}")
    }

    /** SHA-256 over the complete container from the same open handle the reader verified. */
    private fun sha256(handle: RandomAccessFile): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(COPY_CHUNK_BYTES)
        handle.seek(0)
        while (true) {
            val read = handle.read(buffer)
            if (read < 0) break
            if (read > 0) digest.update(buffer, 0, read)
        }
        return digest.digest().toHex()
    }

    private fun readExact(handle: RandomAccessFile, position: Long, length: Int): ByteArray {
        val buffer = ByteArray(length)
        try {
            handle.seek(position)
            handle.readFully(buffer)
        } catch (_: EOFException) {
            throw PlayerPackageException(PackageErrorCode.IO_ERROR, "The package ended earlier than its index says")
        }
        return buffer
    }

    private fun resolveInside(root: File, relativePath: String): File {
        val target = File(root, relativePath).canonicalFile
        val prefix = root.path.trimEnd(File.separatorChar) + File.separator
        if (target != root && !target.path.startsWith(prefix)) {
            throw PlayerPackageException(PackageErrorCode.UNSAFE_PATH, "\"$relativePath\" escapes the destination directory")
        }
        return target
    }

    /** The manifest is read whole, so its declared size is bounded like the index's. */
    private fun Long.toIntChecked(): Int {
        if (this > PackageFormat.INDEX_MAX_BYTES) {
            throw PlayerPackageException(PackageErrorCode.INVALID_MANIFEST, "manifest.json is too large")
        }
        return toInt()
    }
}
