package cn.mewbaka.narraleaf.player.core

import java.security.MessageDigest
import java.util.Base64
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer

data class PackageSigner(val publicKey: String, val fingerprint: String) {
    val algorithm: String get() = PackageFormat.SIGNATURE_ALGORITHM
}

/**
 * Publisher signature verification, matching `verifyPlayerPackageSignature` and
 * `publisherFingerprint` in `@narraleaf/player-format`. BouncyCastle rather than the platform
 * provider: Android only ships Ed25519 from API 33.
 */
object PackageSigning {
    /** First 16 bytes of SHA-256 over the raw public key, uppercase hex in groups of four. */
    fun fingerprint(publicKey: String): String {
        val hex = sha256Hex(decodePublicKey(publicKey)).substring(0, 32).uppercase()
        return hex.chunked(4).joinToString(" ")
    }

    /**
     * Who signed [index], or null when it carries no signature. Throws `bad_signature` when the
     * signature does not verify; the caller must refuse the package rather than treat it as unsigned.
     */
    fun verify(index: PackageIndex): PackageSigner? {
        val signature = index.signature ?: return null
        val publicKey = decodePublicKey(signature.publicKey)
        val value = runCatching { Base64.getUrlDecoder().decode(signature.value) }.getOrNull()
        val ok = value != null && value.size == PackageFormat.SIGNATURE_BYTES && runCatching {
            val statement = PackageFormat.signatureStatement(index)
            Ed25519Signer().run {
                init(false, Ed25519PublicKeyParameters(publicKey, 0))
                update(statement, 0, statement.size)
                verifySignature(value)
            }
        }.getOrDefault(false)
        if (!ok) {
            throw PlayerPackageException(PackageErrorCode.BAD_SIGNATURE, "The package signature does not match its contents")
        }
        return PackageSigner(signature.publicKey, fingerprint(signature.publicKey))
    }

    private fun decodePublicKey(publicKey: String): ByteArray {
        val raw = runCatching { Base64.getUrlDecoder().decode(publicKey) }.getOrNull()
        if (raw == null || raw.size != PackageFormat.PUBLIC_KEY_BYTES) {
            throw PlayerPackageException(PackageErrorCode.BAD_SIGNATURE, "The package public key is malformed")
        }
        return raw
    }
}

internal fun sha256Hex(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(bytes).toHex()

internal fun ByteArray.toHex(): String {
    val digits = "0123456789abcdef"
    val out = CharArray(size * 2)
    for ((index, byte) in withIndex()) {
        val value = byte.toInt() and 0xff
        out[index * 2] = digits[value ushr 4]
        out[index * 2 + 1] = digits[value and 0x0f]
    }
    return String(out)
}
