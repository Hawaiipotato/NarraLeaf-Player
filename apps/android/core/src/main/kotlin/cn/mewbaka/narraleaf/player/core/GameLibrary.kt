package cn.mewbaka.narraleaf.player.core

import java.io.File
import java.util.UUID
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** `LauncherError` from `@narraleaf/player-launcher-protocol`. */
data class LauncherError(val code: String, val message: String)

/** What `current.json` records about the live version. */
data class CurrentInstall(
    val gameId: String,
    val version: String,
    /** Directory name inside `versions/`; not a path, so it cannot escape. */
    val installId: String,
    val installedAt: String,
    val packageName: String,
    val packageBytes: Long,
    /** The key that signed the installed package: the trust-on-first-use pin. */
    val signer: InstallSigner?,
)

data class InstallSigner(val publicKey: String, val fingerprint: String)

data class InstalledGame(
    val gameId: String,
    val gameDir: File,
    val installDir: File,
    val current: CurrentInstall,
    val manifest: GameManifest,
)

/** How the incoming package's signature relates to the installed one's. */
enum class SignatureChange { SAME, ADDED, CHANGED, REMOVED, NONE }

data class InstallGameFacts(val title: String, val author: String, val version: String, val fingerprint: String?)

/**
 * Questions the library asks during an install. They block the installing thread; the app answers
 * them with dialogs on the main thread.
 */
interface InstallPrompts {
    /**
     * Ask before replacing an installed version. `conflict` is true when the incoming package names
     * a different author or title, or its signature does not continue the installed one's.
     */
    fun confirmReplace(existing: InstallGameFacts, incoming: InstallGameFacts, conflict: Boolean, signature: SignatureChange): Boolean

    /**
     * Ask before installing a new game whose publisher segment already belongs to a signed game,
     * when the incoming package is signed by another key or not signed at all.
     */
    fun confirmPublisher(incoming: InstallGameFacts, publisher: String, knownTitle: String, knownFingerprint: String): Boolean
}

sealed interface InstallReport {
    val file: String

    data class Installed(
        override val file: String,
        val gameId: String,
        val title: String,
        val version: String,
        /** `installed`, `updated`, `reinstalled`. */
        val action: String,
    ) : InstallReport

    data class Failed(override val file: String, val error: LauncherError) : InstallReport
}

/**
 * The installed-game directory, ported from the desktop's `library.ts`:
 *
 *     games/<publisher>__<game>/
 *         current.json                    which version dir is live
 *         versions/<version>-<suffix>/    the extracted package
 *
 * Installing extracts to a staging directory and renames it into place, so a crash mid-install leaves
 * the previous version playable. Old versions are cleaned up on the next start, which keeps a running
 * game's files from disappearing under it.
 */
class GameLibrary(
    val gamesDir: File,
    private val messages: Translator,
    private val saves: SaveStoreRegistry? = null,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    fun list(): List<InstalledGame> {
        val entries = gamesDir.listFiles() ?: return emptyList()
        return entries.filter { it.isDirectory }.mapNotNull(::read).sortedBy { it.manifest.title.lowercase() }
    }

    fun get(gameId: String): InstalledGame? = read(gameDir(gameId))

    /**
     * Install [file], a local copy of the package. [displayName] is what the player picked (a content
     * URI has no useful path), used in messages and recorded as `packageName`.
     */
    fun install(file: File, displayName: String, prompts: InstallPrompts): InstallReport {
        val read = try {
            GamePackage.read(file)
        } catch (error: Exception) {
            return InstallReport.Failed(displayName, toLauncherError(error, messages.t("errors.readPackage")))
        }
        if (read.manifest.hostApi > HostApi.PROTOCOL) {
            return InstallReport.Failed(displayName, LauncherError("unsupported", messages.t("errors.newerPlayer")))
        }
        val missing = PackageFormat.missingRuntimeFiles(read.index, read.manifest)
        if (missing.isNotEmpty()) {
            return InstallReport.Failed(
                displayName,
                LauncherError("invalid_argument", messages.t("errors.missingRuntime", mapOf("files" to missing.joinToString(", ")))),
            )
        }
        val gameDir = gameDir(read.manifest.gameId)
        val existing = read(gameDir)
        val signer = read.signer?.let { InstallSigner(it.publicKey, it.fingerprint) }
        val incoming = InstallGameFacts(read.manifest.title, read.manifest.author, read.manifest.version, signer?.fingerprint)
        val cancelled = InstallReport.Failed(displayName, LauncherError("cancelled", messages.t("errors.cancelled")))

        if (existing != null) {
            val signature = signatureChange(existing.current.signer, signer)
            val conflict = signature == SignatureChange.CHANGED || signature == SignatureChange.REMOVED ||
                (signature != SignatureChange.SAME &&
                    (existing.manifest.author != read.manifest.author || existing.manifest.title != read.manifest.title))
            val facts = InstallGameFacts(
                existing.manifest.title,
                existing.manifest.author,
                existing.manifest.version,
                existing.current.signer?.fingerprint,
            )
            if (!prompts.confirmReplace(facts, incoming, conflict, signature)) {
                return cancelled
            }
        } else {
            val known = knownPublisherKey(read.manifest.gameId, signer)
            if (known != null &&
                !prompts.confirmPublisher(incoming, GameId.publisher(read.manifest.gameId), known.first, known.second)
            ) {
                return cancelled
            }
        }

        // The package was opened and described to the player before the prompt. Re-read its full
        // identity, including the whole-file hash, after the dialog closes: same key and gameId
        // alone are not enough when a publisher signs more than one version of a game.
        val afterPrompt = try {
            GamePackage.read(file)
        } catch (error: Exception) {
            return InstallReport.Failed(displayName, toLauncherError(error, messages.t("errors.badSignature")))
        }
        if (afterPrompt != read) {
            return InstallReport.Failed(displayName, LauncherError("invalid_argument", messages.t("errors.badSignature")))
        }

        val versionsDir = File(gameDir, "versions")
        val installId = uniqueInstallId(read.manifest.version)
        val finalDir = File(versionsDir, installId)
        val stagingDir = File(versionsDir, ".staging-${UUID.randomUUID()}")
        val extracted = try {
            versionsDir.mkdirs()
            val result = GamePackage.extract(file, stagingDir, verify = true)
            if (result.gameId != read.manifest.gameId ||
                result.manifest != read.manifest ||
                result.signer != read.signer ||
                result.packageSha256 != read.packageSha256
            ) {
                throw PlayerPackageException(PackageErrorCode.BAD_SIGNATURE, "The package changed during installation")
            }
            if (!stagingDir.renameTo(finalDir)) {
                throw PlayerPackageException(PackageErrorCode.IO_ERROR, "Cannot move the installed files into place")
            }
            result
        } catch (error: Exception) {
            stagingDir.deleteRecursively()
            return InstallReport.Failed(displayName, toLauncherError(error, messages.t("errors.installFailed")))
        }

        val installedManifest = extracted.manifest
        val installedSigner = extracted.signer?.let { InstallSigner(it.publicKey, it.fingerprint) }
        val current = CurrentInstall(
            gameId = installedManifest.gameId,
            version = installedManifest.version,
            installId = installId,
            installedAt = IsoTime.fromMillis(clock()),
            packageName = displayName,
            packageBytes = read.byteLength,
            signer = installedSigner,
        )
        try {
            changeInstallation {
                AtomicFiles.writeJson(File(gameDir, "current.json"), encodeCurrent(current))
            }
        } catch (error: Exception) {
            finalDir.deleteRecursively()
            return InstallReport.Failed(displayName, toLauncherError(error, messages.t("errors.recordFailed")))
        }
        val action = when {
            existing == null -> "installed"
            existing.manifest.version == installedManifest.version -> "reinstalled"
            else -> "updated"
        }
        return InstallReport.Installed(
            displayName,
            installedManifest.gameId,
            installedManifest.title,
            installedManifest.version,
            action,
        )
    }

    private fun <T> changeInstallation(action: () -> T): T =
        if (saves == null) action() else saves.changeInstallation(action)

    /** Resolve the current package again while holding the admission lock. */
    fun currentInstallation(gameId: String): String? {
        val directory = gameDir(gameId)
        if (entry(File(directory, "current.json")) == null) return null
        return readInstallation(directory)?.takeIf { it.gameId == gameId }?.current?.installId
    }

    fun remove(gameId: String): Boolean = changeInstallation {
        val dir = gameDir(gameId)
        dir.exists() && dir.deleteRecursively()
    }

    /** Delete every version directory other than the one `current.json` points at. */
    fun cleanupOldVersions() {
        for (game in list()) {
            val versions = File(game.gameDir, "versions").listFiles() ?: continue
            for (entry in versions) {
                if (!entry.isDirectory || entry.name == game.current.installId) {
                    continue
                }
                if (!entry.name.startsWith(".staging-") && !isSafeInstallId(entry.name)) {
                    continue
                }
                entry.deleteRecursively()
            }
        }
    }

    /** The icon file a manifest names, if it exists inside the install directory. */
    fun iconFile(gameId: String, variant: String): File? {
        val game = get(gameId) ?: return null
        val relative = when (variant) {
            "tile" -> game.manifest.icons?.tile
            "wide" -> game.manifest.icons?.wide
            "large" -> game.manifest.icons?.large
            else -> null
        } ?: return null
        return resolveInside(game.installDir, relative)?.takeIf { it.isFile }
    }

    /**
     * A signed game from the same publisher segment whose key the incoming package does not share,
     * as (title, fingerprint), or null when there is nothing to warn about.
     */
    private fun knownPublisherKey(gameId: String, signer: InstallSigner?): Pair<String, String>? {
        val publisher = GameId.publisher(gameId)
        val signed = list().filter { it.gameId != gameId && GameId.publisher(it.gameId) == publisher && it.current.signer != null }
        if (signed.isEmpty() || (signer != null && signed.any { it.current.signer?.publicKey == signer.publicKey })) {
            return null
        }
        val first = signed.first()
        return first.manifest.title to first.current.signer!!.fingerprint
    }

    private fun gameDir(gameId: String): File = File(gamesDir, GameId.storageKey(gameId))

    private fun read(gameDir: File): InstalledGame? = runCatching { readInstallation(gameDir) }.getOrNull()

    private fun readInstallation(gameDir: File): InstalledGame? {
        val current = parseCurrent(File(gameDir, "current.json").readBytes())
        val versions = File(gameDir, "versions")
        val installDir = resolveInside(versions, current.installId) ?: return null
        val manifest = GameManifests.parse(JsonValues.parseUtf8(File(installDir, GameManifest.FILENAME).readBytes()))
        if (manifest.gameId != current.gameId) return null
        return InstalledGame(current.gameId, gameDir, installDir, current, manifest)
    }

    private fun toLauncherError(error: Throwable, fallback: String): LauncherError = when (error) {
        is PlayerPackageException -> when (error.code) {
            PackageErrorCode.UNSUPPORTED_VERSION -> LauncherError("unsupported", messages.t("errors.newerPlayer"))
            PackageErrorCode.NOT_A_PACKAGE -> LauncherError("invalid_argument", messages.t("errors.notPackage"))
            PackageErrorCode.BAD_SIGNATURE -> LauncherError("invalid_argument", messages.t("errors.badSignature"))
            PackageErrorCode.IO_ERROR, PackageErrorCode.CHECKSUM_MISMATCH -> LauncherError("io_error", messages.t("errors.readPackage"))
            else -> LauncherError("invalid_argument", messages.t("errors.readPackage"))
        }
        is java.io.FileNotFoundException -> LauncherError("not_found", messages.t("errors.fileNotFound"))
        is SecurityException -> LauncherError("io_error", messages.t("errors.noPermission"))
        else -> LauncherError("io_error", fallback)
    }

    companion object {
        private val SAFE_INSTALL_ID = Regex("^[A-Za-z0-9][A-Za-z0-9._-]*$")

        /**
         * An external single-package open is a request to play it now, matching the desktop. A
         * multi-package share is only an import, and any failed report prevents auto-launch.
         */
        fun autoLaunchTarget(reports: List<InstallReport>): String? {
            if (reports.size != 1) {
                return null
            }
            return (reports.single() as? InstallReport.Installed)?.gameId
        }

        fun signatureChange(installed: InstallSigner?, incoming: InstallSigner?): SignatureChange = when {
            installed != null && incoming != null ->
                if (installed.publicKey == incoming.publicKey) SignatureChange.SAME else SignatureChange.CHANGED
            installed != null -> SignatureChange.REMOVED
            incoming != null -> SignatureChange.ADDED
            else -> SignatureChange.NONE
        }

        fun isSafeInstallId(value: String): Boolean = SAFE_INSTALL_ID.matches(value) && ".." !in value

        private fun uniqueInstallId(version: String): String {
            val slug = version.replace(Regex("[^A-Za-z0-9._-]+"), "_").replace(Regex("^[._]+|[._]+$"), "").ifEmpty { "0" }
            return "$slug-${System.currentTimeMillis().toString(36)}-${UUID.randomUUID().toString().take(6)}"
        }

        /** Same shape as the desktop's `current.json`, so a library folder means the same on both. */
        fun encodeCurrent(current: CurrentInstall): JsonObject = buildJsonObject {
            put("schemaVersion", JsonPrimitive(1))
            put("gameId", JsonPrimitive(current.gameId))
            put("version", JsonPrimitive(current.version))
            put("installId", JsonPrimitive(current.installId))
            put("installedAt", JsonPrimitive(current.installedAt))
            put("packageName", JsonPrimitive(current.packageName))
            put("packageBytes", JsonPrimitive(current.packageBytes))
            put(
                "signer",
                current.signer?.let {
                    buildJsonObject {
                        put("publicKey", JsonPrimitive(it.publicKey))
                        put("fingerprint", JsonPrimitive(it.fingerprint))
                    }
                } ?: JsonNull,
            )
        }

        fun parseCurrent(bytes: ByteArray): CurrentInstall {
            val value = JsonValues.parseUtf8(bytes) as? JsonObject ?: error("Invalid current.json")
            val installId = value["installId"].asStringOrNull()
            val installedAt = value["installedAt"].asStringOrNull()
            require(
                value["schemaVersion"].asSafeIntegerOrNull() == 1L &&
                    value["gameId"].asStringOrNull() != null &&
                    value["version"].asStringOrNull() != null &&
                    installId != null && isSafeInstallId(installId) &&
                    installedAt != null && IsoTime.parseMillis(installedAt) != null,
            ) { "Invalid current.json" }
            // Installs from before signing have no field; anything malformed counts as unsigned.
            val signer = (value["signer"] as? JsonObject)?.let { record ->
                val publicKey = record["publicKey"].asStringOrNull()
                val fingerprint = record["fingerprint"].asStringOrNull()
                if (publicKey != null && fingerprint != null) InstallSigner(publicKey, fingerprint) else null
            }
            return CurrentInstall(
                gameId = value["gameId"].asStringOrNull()!!,
                version = value["version"].asStringOrNull()!!,
                installId = installId!!,
                installedAt = installedAt!!,
                packageName = value["packageName"].asStringOrNull() ?: "",
                packageBytes = value["packageBytes"].asSafeIntegerOrNull() ?: 0,
                signer = signer,
            )
        }

        private fun resolveInside(root: File, relative: String): File? {
            val base = root.canonicalFile
            val target = File(base, relative).canonicalFile
            return target.takeIf { it.path.startsWith(base.path + File.separator) }
        }
    }
}

/** Write-to-temporary-then-rename, so a reader never sees half a file. */
object AtomicFiles {
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    private val PRETTY = kotlinx.serialization.json.Json { prettyPrint = true; prettyPrintIndent = "  " }

    fun writeJson(file: File, value: kotlinx.serialization.json.JsonElement) {
        file.parentFile?.mkdirs()
        val temporary = File(file.parentFile, "${file.name}.${System.nanoTime()}.tmp")
        temporary.writeText(PRETTY.encodeToString(kotlinx.serialization.json.JsonElement.serializer(), value) + "\n")
        if (!temporary.renameTo(file)) {
            temporary.delete()
            throw java.io.IOException("Cannot replace ${file.name}")
        }
    }
}
