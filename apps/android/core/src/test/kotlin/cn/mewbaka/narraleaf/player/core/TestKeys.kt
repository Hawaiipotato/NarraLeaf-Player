package cn.mewbaka.narraleaf.player.core

import java.security.SecureRandom
import java.util.Base64
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer

/** Throwaway Ed25519 keys for tests; the production code only ever verifies. */
class TestKey(private val privateKey: Ed25519PrivateKeyParameters) {
    val publicKey: String = Base64.getUrlEncoder().withoutPadding().encodeToString(privateKey.generatePublicKey().encoded)

    fun sign(index: PackageIndex): PackageIndex {
        val statement = PackageFormat.signatureStatement(index)
        val value = Ed25519Signer().run {
            init(true, privateKey)
            update(statement, 0, statement.size)
            generateSignature()
        }
        val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(value)
        return index.copy(signature = PackageSignature(PackageFormat.SIGNATURE_ALGORITHM, publicKey, encoded))
    }
}

object TestKeys {
    fun generate(): TestKey = TestKey(Ed25519PrivateKeyParameters(SecureRandom()))
}
