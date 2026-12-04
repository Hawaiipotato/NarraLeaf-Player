import {
    assertCaseInsensitiveUniquePaths,
    isSafeRelativePath,
    isValidGameId,
    PLAYER_MANIFEST_FILENAME,
    PLAYER_PACKAGE_FORMAT,
    PLAYER_PACKAGE_FORMAT_VERSION,
    type PlayerGameManifest,
} from "@narraleaf/player-protocol";
import { PlayerPackageError } from "./errors.js";

export * from "./errors.js";
export { PLAYER_PACKAGE_FORMAT_VERSION };

/**
 * The `.nlgame` container, without any filesystem access.
 *
 * Layout, all integers little-endian:
 *
 *     [0, 8)                    magic: "NLGAME\0" + format version byte
 *     [8, bodyEnd)              file bytes, concatenated in index order, no padding
 *     [bodyEnd, bodyEnd + n)    UTF-8 JSON index
 *     [bodyEnd + n, + 4)        uint32 index length
 *
 * The body is a concatenation rather than a zip archive for the same reason `.nlspkg` is: a writer
 * can stream without seeking, and a reader can serve one asset with one range request. The index is
 * JSON rather than msgpack so the Kotlin and Swift readers need no third-party decoder.
 */

export const PLAYER_PACKAGE_BODY_OFFSET = 8;
export const PLAYER_PACKAGE_INDEX_LENGTH_SIZE = 4;
export const PLAYER_PACKAGE_INDEX_MAX_BYTES = 16 * 1024 * 1024;
export const PLAYER_PACKAGE_FILE_MAX = 100_000;

const MAGIC_PREFIX = Uint8Array.from([0x4e, 0x4c, 0x47, 0x41, 0x4d, 0x45, 0x00]); // "NLGAME\0"
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export const PLAYER_PACKAGE_SIGNATURE_ALGORITHM = "ed25519";
export const PLAYER_PACKAGE_PUBLIC_KEY_BYTES = 32;
export const PLAYER_PACKAGE_SIGNATURE_BYTES = 64;

export type PlayerPackageFileEntry = {
    path: string;
    size: number;
    sha256: string;
};

/**
 * An optional publisher signature over {@link playerPackageSignatureStatement}. Both values are
 * unpadded base64url: the raw 32-byte Ed25519 public key and the raw 64-byte signature.
 */
export type PlayerPackageSignature = {
    algorithm: typeof PLAYER_PACKAGE_SIGNATURE_ALGORITHM;
    publicKey: string;
    value: string;
};

export type PlayerPackageIndex = {
    format: typeof PLAYER_PACKAGE_FORMAT;
    version: typeof PLAYER_PACKAGE_FORMAT_VERSION;
    gameId: string;
    createdAt: string;
    directories: string[];
    files: PlayerPackageFileEntry[];
    signature?: PlayerPackageSignature;
};

export type PlayerPackageFileLocation = PlayerPackageFileEntry & {
    /** Absolute offset of the file's first byte in the package. */
    offset: number;
};

export function playerPackageMagic(): Uint8Array {
    return Uint8Array.from([...MAGIC_PREFIX, PLAYER_PACKAGE_FORMAT_VERSION]);
}

/**
 * The format version these first eight bytes state, or `null` when they are not this magic at all.
 */
export function readPlayerPackageVersion(head: Uint8Array): number | null {
    if (head.length < PLAYER_PACKAGE_BODY_OFFSET) {
        return null;
    }
    for (let index = 0; index < MAGIC_PREFIX.length; index += 1) {
        if (head[index] !== MAGIC_PREFIX[index]) {
            return null;
        }
    }
    return head[PLAYER_PACKAGE_BODY_OFFSET - 1] ?? null;
}

export function isNewerPlayerPackage(head: Uint8Array): boolean {
    const version = readPlayerPackageVersion(head);
    return version !== null && version > PLAYER_PACKAGE_FORMAT_VERSION;
}

export function encodePlayerPackageIndex(index: PlayerPackageIndex): Uint8Array {
    validateIndex(index, null);
    const bytes = new TextEncoder().encode(JSON.stringify(index));
    if (bytes.byteLength > PLAYER_PACKAGE_INDEX_MAX_BYTES) {
        throw new PlayerPackageError(
            "corrupt_index",
            `The package index is larger than ${PLAYER_PACKAGE_INDEX_MAX_BYTES} bytes`,
        );
    }
    return bytes;
}

/**
 * Validate and decode the index.
 *
 * `bodyLength` is what the trailer says the bytes between the magic and the index come to. Every
 * file's declared size is checked against it here, so a reader that locates an entry by cumulative
 * offset can trust the answer rather than discovering truncation when the game asks for an asset.
 */
export function decodePlayerPackageIndex(bytes: Uint8Array, bodyLength: number): PlayerPackageIndex {
    if (bytes.byteLength > PLAYER_PACKAGE_INDEX_MAX_BYTES) {
        throw new PlayerPackageError("corrupt_index", "The package index is too large");
    }
    let raw: unknown;
    try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
        throw new PlayerPackageError("corrupt_index", "The package index is not valid UTF-8 JSON");
    }
    const index = validateIndex(raw, bodyLength);
    return index;
}

function validateIndex(value: unknown, bodyLength: number | null): PlayerPackageIndex {
    if (!isRecord(value)) {
        throw new PlayerPackageError("corrupt_index", "The package index is not an object");
    }
    if (value.format !== PLAYER_PACKAGE_FORMAT) {
        throw new PlayerPackageError(
            "not_a_package",
            "This file is not a NarraLeaf Player game package",
        );
    }
    if (typeof value.version === "number" && value.version > PLAYER_PACKAGE_FORMAT_VERSION) {
        throw new PlayerPackageError(
            "unsupported_version",
            `This package uses format version ${value.version}, which this Player does not read`,
        );
    }
    if (value.version !== PLAYER_PACKAGE_FORMAT_VERSION) {
        throw new PlayerPackageError("unsupported_version", "Unsupported package format version");
    }
    const gameId = value.gameId;
    if (!isValidGameId(gameId)) {
        throw new PlayerPackageError("corrupt_index", "The package index has an invalid gameId");
    }
    const createdAt = value.createdAt;
    if (typeof createdAt !== "string"
        || CONTROL_CHARACTERS.test(createdAt)
        || !Number.isFinite(Date.parse(createdAt))) {
        throw new PlayerPackageError("corrupt_index", "The package index has an invalid createdAt");
    }
    const directories = readDirectories(value.directories);
    const files = readFiles(value.files);
    if (!files.some(file => file.path === PLAYER_MANIFEST_FILENAME)) {
        throw new PlayerPackageError("missing_manifest", "The package has no manifest.json");
    }
    const paths = [...directories, ...files.map(file => file.path)];
    try {
        assertCaseInsensitiveUniquePaths(paths, "index.files");
    } catch {
        throw new PlayerPackageError("duplicate_path", "Two package paths differ only by case");
    }
    if (bodyLength !== null) {
        let total = 0;
        for (const file of files) {
            total += file.size;
            if (!Number.isSafeInteger(total)) {
                throw new PlayerPackageError("size_mismatch", "The package declares an impossible size");
            }
        }
        if (total !== bodyLength) {
            throw new PlayerPackageError(
                "size_mismatch",
                `The package index accounts for ${total} bytes but the package holds ${bodyLength}`,
            );
        }
    }
    const signature = readSignature(value.signature);
    return {
        format: PLAYER_PACKAGE_FORMAT,
        version: PLAYER_PACKAGE_FORMAT_VERSION,
        gameId,
        createdAt,
        directories,
        files,
        ...(signature ? { signature } : {}),
    };
}

/**
 * Shape-check the signature field. Whether the signature verifies is a crypto question answered by
 * `verifyPlayerPackageSignature` in `./node`; this only makes sure there is something to verify.
 * An unknown algorithm is a newer package, not an unsigned one: treating it as unsigned would let
 * anyone downgrade a signed package by renaming the algorithm.
 */
function readSignature(value: unknown): PlayerPackageSignature | null {
    if (value === undefined) {
        return null;
    }
    if (!isRecord(value)) {
        throw new PlayerPackageError("bad_signature", "The package signature is not an object");
    }
    if (value.algorithm !== PLAYER_PACKAGE_SIGNATURE_ALGORITHM) {
        throw new PlayerPackageError(
            "unsupported_version",
            "This package is signed with an algorithm this Player does not know",
        );
    }
    const publicKey = value.publicKey;
    const signature = value.value;
    if (!isBase64UrlOfLength(publicKey, PLAYER_PACKAGE_PUBLIC_KEY_BYTES)
        || !isBase64UrlOfLength(signature, PLAYER_PACKAGE_SIGNATURE_BYTES)) {
        throw new PlayerPackageError("bad_signature", "The package signature is malformed");
    }
    return { algorithm: PLAYER_PACKAGE_SIGNATURE_ALGORITHM, publicKey, value: signature };
}

function isBase64UrlOfLength(value: unknown, bytes: number): value is string {
    return typeof value === "string"
        && value.length === Math.ceil((bytes * 4) / 3)
        && BASE64URL_PATTERN.test(value);
}

/**
 * The bytes a publisher signs: one line per fact, in index order. Paths, the gameId and createdAt
 * carry no control characters (the index validator rejects them), so joining with newlines is
 * unambiguous and the Kotlin and Swift readers rebuild the same bytes without canonical JSON.
 * The signature field itself is not part of it, so a finished package can be signed afterwards by
 * rewriting only its trailing index.
 */
export function playerPackageSignatureStatement(
    index: Pick<PlayerPackageIndex, "gameId" | "createdAt" | "directories" | "files">,
): Uint8Array {
    const lines = [
        `${PLAYER_PACKAGE_FORMAT}/${PLAYER_PACKAGE_FORMAT_VERSION} signature`,
        `gameId ${index.gameId}`,
        `createdAt ${index.createdAt}`,
        ...index.directories.map(directory => `directory ${directory}`),
        ...index.files.map(file => `file ${file.sha256} ${file.size} ${file.path}`),
    ];
    return new TextEncoder().encode(`${lines.join("\n")}\n`);
}

function readDirectories(value: unknown): string[] {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value) || value.length > PLAYER_PACKAGE_FILE_MAX) {
        throw new PlayerPackageError("corrupt_index", "The package directories are not a valid list");
    }
    return value.map(entry => {
        if (!isSafeRelativePath(entry)) {
            throw new PlayerPackageError("unsafe_path", "The package has an unsafe directory path");
        }
        return entry;
    });
}

function readFiles(value: unknown): PlayerPackageFileEntry[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > PLAYER_PACKAGE_FILE_MAX) {
        throw new PlayerPackageError("corrupt_index", "The package has no valid file list");
    }
    return value.map(entry => {
        if (!isRecord(entry)) {
            throw new PlayerPackageError("corrupt_index", "A package file entry is not an object");
        }
        if (!isSafeRelativePath(entry.path)) {
            throw new PlayerPackageError("unsafe_path", "The package has an unsafe file path");
        }
        const filePath = entry.path;
        if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0) {
            throw new PlayerPackageError("corrupt_index", "A package file entry has an invalid size");
        }
        if (typeof entry.sha256 !== "string" || !SHA256_PATTERN.test(entry.sha256)) {
            throw new PlayerPackageError("corrupt_index", "A package file entry has an invalid sha256");
        }
        return { path: filePath, size: entry.size, sha256: entry.sha256 };
    });
}

export function locatePlayerPackageFiles(index: PlayerPackageIndex): PlayerPackageFileLocation[] {
    let offset = PLAYER_PACKAGE_BODY_OFFSET;
    return index.files.map(file => {
        const location = { ...file, offset };
        offset += file.size;
        return location;
    });
}

/**
 * Files a runnable game must carry in addition to its entry document.
 *
 * The container reader only needs `manifest.json` to describe a package; a host that is about to
 * run one additionally needs the compiled story, the runtime bundle and the Player adapter. Kept
 * separate from index validation so the minimal byte-level fixtures stay installable by tests.
 */
export const PLAYER_REQUIRED_RUNTIME_FILES = [
    "pack.json",
    "renderer.js",
    "renderer.css",
    "player.js",
] as const;

/** Entries the package promises but does not contain; empty means the payload is runnable. */
export function missingPlayerRuntimeFiles(
    index: PlayerPackageIndex,
    manifest: PlayerGameManifest,
): string[] {
    const present = new Set(index.files.map(entry => entry.path));
    return [...new Set([manifest.entry, ...PLAYER_REQUIRED_RUNTIME_FILES])]
        .filter(entry => !present.has(entry));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
