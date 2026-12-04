import {
    createHash,
    createPrivateKey,
    createPublicKey,
    generateKeyPairSync,
    sign,
    verify,
    type KeyObject,
} from "node:crypto";
import {
    PLAYER_PACKAGE_PUBLIC_KEY_BYTES,
    PLAYER_PACKAGE_SIGNATURE_ALGORITHM,
    playerPackageSignatureStatement,
    type PlayerPackageIndex,
    type PlayerPackageSignature,
} from "./index.js";
import { PlayerPackageError } from "./errors.js";

/**
 * Publisher keys and package signatures, on Node's built-in Ed25519.
 *
 * A key is a PKCS#8 PEM private key; the package carries only the raw public key. The fingerprint
 * is what a person compares: the first 16 bytes of SHA-256 over the raw public key, in groups of
 * four hex digits.
 */

/** The DER prefix that turns 32 raw bytes into an Ed25519 SubjectPublicKeyInfo. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type PlayerPackageSigner = {
    algorithm: typeof PLAYER_PACKAGE_SIGNATURE_ALGORITHM;
    /** Unpadded base64url of the raw 32-byte public key. */
    publicKey: string;
    fingerprint: string;
};

export type PublisherKey = {
    privateKey: KeyObject;
    publicKey: string;
    fingerprint: string;
};

export function generatePublisherKey(): PublisherKey & { privateKeyPem: string } {
    const { privateKey } = generateKeyPairSync("ed25519");
    const loaded = describeKey(privateKey);
    return {
        ...loaded,
        privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
}

/** Load a PKCS#8 PEM private key, refusing anything that is not Ed25519. */
export function loadPublisherKey(pem: string | Buffer): PublisherKey {
    let privateKey: KeyObject;
    try {
        privateKey = createPrivateKey(pem);
    } catch {
        throw new PlayerPackageError("bad_signature", "The signing key is not a readable private key");
    }
    if (privateKey.asymmetricKeyType !== "ed25519") {
        throw new PlayerPackageError("bad_signature", "The signing key must be an Ed25519 key");
    }
    return describeKey(privateKey);
}

export function publisherFingerprint(publicKey: string): string {
    const raw = decodePublicKey(publicKey);
    const hex = createHash("sha256").update(raw).digest("hex").slice(0, 32).toUpperCase();
    return hex.match(/.{4}/g)?.join(" ") ?? hex;
}

/** A copy of `index` carrying a signature by `key`; any previous signature is replaced. */
export function signPlayerPackageIndex(index: PlayerPackageIndex, key: PublisherKey): PlayerPackageIndex {
    const { signature: _previous, ...unsigned } = index;
    const value = sign(null, playerPackageSignatureStatement(unsigned), key.privateKey);
    const signature: PlayerPackageSignature = {
        algorithm: PLAYER_PACKAGE_SIGNATURE_ALGORITHM,
        publicKey: key.publicKey,
        value: value.toString("base64url"),
    };
    return { ...unsigned, signature };
}

/**
 * Who signed `index`, or `null` when it carries no signature. Throws `bad_signature` when the
 * signature does not verify; the caller must refuse the package rather than treat it as unsigned.
 */
export function verifyPlayerPackageSignature(index: PlayerPackageIndex): PlayerPackageSigner | null {
    const signature = index.signature;
    if (!signature) {
        return null;
    }
    const raw = decodePublicKey(signature.publicKey);
    const publicKey = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
        format: "der",
        type: "spki",
    });
    const ok = verify(
        null,
        playerPackageSignatureStatement(index),
        publicKey,
        Buffer.from(signature.value, "base64url"),
    );
    if (!ok) {
        throw new PlayerPackageError("bad_signature", "The package signature does not match its contents");
    }
    return {
        algorithm: PLAYER_PACKAGE_SIGNATURE_ALGORITHM,
        publicKey: signature.publicKey,
        fingerprint: publisherFingerprint(signature.publicKey),
    };
}

function describeKey(privateKey: KeyObject): PublisherKey {
    const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" });
    const publicKey = spki.subarray(spki.length - PLAYER_PACKAGE_PUBLIC_KEY_BYTES).toString("base64url");
    return { privateKey, publicKey, fingerprint: publisherFingerprint(publicKey) };
}

function decodePublicKey(publicKey: string): Buffer {
    const raw = Buffer.from(publicKey, "base64url");
    if (raw.length !== PLAYER_PACKAGE_PUBLIC_KEY_BYTES) {
        throw new PlayerPackageError("bad_signature", "The package public key is malformed");
    }
    return raw;
}
