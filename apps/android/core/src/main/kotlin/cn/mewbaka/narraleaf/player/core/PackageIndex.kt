package cn.mewbaka.narraleaf.player.core

import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

data class PackageFileEntry(val path: String, val size: Long, val sha256: String)

/** Unpadded base64url of the raw 32-byte Ed25519 public key and the raw 64-byte signature. */
data class PackageSignature(val algorithm: String, val publicKey: String, val value: String)

data class PackageIndex(
    val gameId: String,
    val createdAt: String,
    val directories: List<String>,
    val files: List<PackageFileEntry>,
    val signature: PackageSignature?,
)

data class PackageFileLocation(val entry: PackageFileEntry, val offset: Long)

/**
 * The `.nlgame` container without filesystem access, ported from `@narraleaf/player-format`'s
 * `index.ts`. See `docs/spec/player-package.md` for the layout:
 *
 *     [0, 8)                    magic: "NLGAME\0" + format version byte
 *     [8, bodyEnd)              file bytes, concatenated in index order
 *     [bodyEnd, bodyEnd + n)    UTF-8 JSON index
 *     [bodyEnd + n, + 4)        uint32 LE index length
 */
object PackageFormat {
    const val FORMAT = "narraleaf-player.game-package"
    const val FORMAT_VERSION = 1
    const val BODY_OFFSET = 8
    const val INDEX_LENGTH_SIZE = 4
    const val INDEX_MAX_BYTES = 16 * 1024 * 1024
    const val FILE_MAX = 100_000
    const val SIGNATURE_ALGORITHM = "ed25519"
    const val PUBLIC_KEY_BYTES = 32
    const val SIGNATURE_BYTES = 64

    /** Files a runnable game carries besides its entry document; see `PLAYER_REQUIRED_RUNTIME_FILES`. */
    val REQUIRED_RUNTIME_FILES = listOf("pack.json", "renderer.js", "renderer.css", "player.js")

    private val MAGIC_PREFIX = byteArrayOf(0x4e, 0x4c, 0x47, 0x41, 0x4d, 0x45, 0x00) // "NLGAME\0"
    private val SHA256 = Regex("^[a-f0-9]{64}$")
    private val BASE64URL = Regex("^[A-Za-z0-9_-]+$")

    /** The format version the first eight bytes state, or null when they are not this magic. */
    fun readVersion(head: ByteArray): Int? {
        if (head.size < BODY_OFFSET) {
            return null
        }
        for (index in MAGIC_PREFIX.indices) {
            if (head[index] != MAGIC_PREFIX[index]) {
                return null
            }
        }
        return head[BODY_OFFSET - 1].toInt() and 0xff
    }

    /**
     * Validate and decode the index. [bodyLength] is what the trailer says the bytes between the
     * magic and the index come to; every declared size is summed against it here.
     */
    fun decodeIndex(bytes: ByteArray, bodyLength: Long?): PackageIndex {
        if (bytes.size > INDEX_MAX_BYTES) {
            throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "The package index is too large")
        }
        val raw = JsonValues.parseUtf8(bytes)
            ?: throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "The package index is not valid UTF-8 JSON")
        return validate(raw, bodyLength)
    }

    private fun validate(value: JsonElement, bodyLength: Long?): PackageIndex {
        val record = value as? JsonObject
            ?: throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "The package index is not an object")
        if (record["format"].asStringOrNull() != FORMAT) {
            throw PlayerPackageException(PackageErrorCode.NOT_A_PACKAGE, "This file is not a NarraLeaf Player game package")
        }
        val version = record["version"]
        if (version.isJsonNumber()) {
            val stated = (version as JsonPrimitive).content
            if ((stated.toDoubleOrNull() ?: 0.0) > FORMAT_VERSION) {
                throw PlayerPackageException(
                    PackageErrorCode.UNSUPPORTED_VERSION,
                    "This package uses format version $stated, which this Player does not read",
                )
            }
        }
        if (version.asSafeIntegerOrNull() != FORMAT_VERSION.toLong()) {
            throw PlayerPackageException(PackageErrorCode.UNSUPPORTED_VERSION, "Unsupported package format version")
        }
        val gameId = record["gameId"].asStringOrNull()
        if (!GameId.isValid(gameId)) {
            throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "The package index has an invalid gameId")
        }
        val createdAt = record["createdAt"].asStringOrNull()
        if (createdAt == null || PackagePaths.hasControlCharacters(createdAt) || !isParsableDate(createdAt)) {
            throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "The package index has an invalid createdAt")
        }
        val directories = readDirectories(record["directories"], "directories" in record)
        val files = readFiles(record["files"])
        if (files.none { it.path == GameManifest.FILENAME }) {
            throw PlayerPackageException(PackageErrorCode.MISSING_MANIFEST, "The package has no manifest.json")
        }
        PackagePaths.firstCaseCollision(directories + files.map { it.path })?.let { (previous, path) ->
            throw PlayerPackageException(
                PackageErrorCode.DUPLICATE_PATH,
                "Package paths \"$previous\" and \"$path\" differ only by case",
            )
        }
        if (bodyLength != null) {
            var total = 0L
            for (file in files) {
                total += file.size
                if (total > JsonValues.MAX_SAFE_INTEGER) {
                    throw PlayerPackageException(PackageErrorCode.SIZE_MISMATCH, "The package declares an impossible size")
                }
            }
            if (total != bodyLength) {
                throw PlayerPackageException(
                    PackageErrorCode.SIZE_MISMATCH,
                    "The package index accounts for $total bytes but the package holds $bodyLength",
                )
            }
        }
        val signature = readSignature(record["signature"], "signature" in record)
        return PackageIndex(gameId!!, createdAt, directories, files, signature)
    }

    /**
     * An unknown algorithm is a newer package, not an unsigned one: treating it as unsigned would let
     * anyone downgrade a signed package by renaming the algorithm.
     */
    private fun readSignature(value: JsonElement?, present: Boolean): PackageSignature? {
        if (!present) {
            return null
        }
        val record = value as? JsonObject
            ?: throw PlayerPackageException(PackageErrorCode.BAD_SIGNATURE, "The package signature is not an object")
        if (record["algorithm"].asStringOrNull() != SIGNATURE_ALGORITHM) {
            throw PlayerPackageException(
                PackageErrorCode.UNSUPPORTED_VERSION,
                "This package is signed with an algorithm this Player does not know",
            )
        }
        val publicKey = record["publicKey"].asStringOrNull()
        val signature = record["value"].asStringOrNull()
        if (!isBase64UrlOfLength(publicKey, PUBLIC_KEY_BYTES) || !isBase64UrlOfLength(signature, SIGNATURE_BYTES)) {
            throw PlayerPackageException(PackageErrorCode.BAD_SIGNATURE, "The package signature is malformed")
        }
        return PackageSignature(SIGNATURE_ALGORITHM, publicKey!!, signature!!)
    }

    private fun isBase64UrlOfLength(value: String?, bytes: Int): Boolean =
        value != null && value.length == (bytes * 4 + 2) / 3 && BASE64URL.matches(value)

    /**
     * The bytes a publisher signs: one line per fact, in index order, each ending in `\n`. Must stay
     * byte-identical to `playerPackageSignatureStatement`.
     */
    fun signatureStatement(index: PackageIndex): ByteArray {
        val builder = StringBuilder()
        builder.append("$FORMAT/$FORMAT_VERSION signature\n")
        builder.append("gameId ${index.gameId}\n")
        builder.append("createdAt ${index.createdAt}\n")
        for (directory in index.directories) {
            builder.append("directory $directory\n")
        }
        for (file in index.files) {
            builder.append("file ${file.sha256} ${file.size} ${file.path}\n")
        }
        return builder.toString().toByteArray(Charsets.UTF_8)
    }

    fun locate(index: PackageIndex): List<PackageFileLocation> {
        var offset = BODY_OFFSET.toLong()
        return index.files.map { file ->
            PackageFileLocation(file, offset).also { offset += file.size }
        }
    }

    /** Entries the package promises but does not contain; empty means the payload is runnable. */
    fun missingRuntimeFiles(index: PackageIndex, manifest: GameManifest): List<String> {
        val present = index.files.mapTo(HashSet()) { it.path }
        return (listOf(manifest.entry) + REQUIRED_RUNTIME_FILES).distinct().filter { it !in present }
    }

    private fun readDirectories(value: JsonElement?, present: Boolean): List<String> {
        if (!present) {
            return emptyList()
        }
        val array = value as? JsonArray
        if (array == null || array.size > FILE_MAX) {
            throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "The package directories are not a valid list")
        }
        return array.map { entry ->
            val path = entry.asStringOrNull()
            if (!PackagePaths.isSafeRelative(path)) {
                throw PlayerPackageException(PackageErrorCode.UNSAFE_PATH, "The package has an unsafe directory path")
            }
            path!!
        }
    }

    private fun readFiles(value: JsonElement?): List<PackageFileEntry> {
        val array = value as? JsonArray
        if (array == null || array.isEmpty() || array.size > FILE_MAX) {
            throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "The package has no valid file list")
        }
        return array.map { entry ->
            val record = entry as? JsonObject
                ?: throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "A package file entry is not an object")
            val path = record["path"].asStringOrNull()
            if (!PackagePaths.isSafeRelative(path)) {
                throw PlayerPackageException(PackageErrorCode.UNSAFE_PATH, "The package has an unsafe file path")
            }
            val size = record["size"].asSafeIntegerOrNull()
            if (size == null || size < 0) {
                throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "A package file entry has an invalid size")
            }
            val sha256 = record["sha256"].asStringOrNull()
            if (sha256 == null || !SHA256.matches(sha256)) {
                throw PlayerPackageException(PackageErrorCode.CORRUPT_INDEX, "A package file entry has an invalid sha256")
            }
            PackageFileEntry(path!!, size, sha256)
        }
    }

    /**
     * Stands in for `Number.isFinite(Date.parse(value))`. JS accepts more shapes than this; every
     * writer emits `Date#toISOString()`, which all of these accept.
     */
    private fun isParsableDate(value: String): Boolean {
        val parsers: List<(String) -> Any> = listOf(
            { Instant.parse(it) },
            { OffsetDateTime.parse(it) },
            { LocalDateTime.parse(it) },
            { LocalDate.parse(it) },
        )
        return parsers.any { parse -> runCatching { parse(value) }.isSuccess }
    }
}
