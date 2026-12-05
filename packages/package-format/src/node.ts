import { once } from "node:events";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
    isSafeRelativePath,
    parsePlayerGameManifest,
    PlayerProtocolError,
    PLAYER_MANIFEST_FILENAME,
    type PlayerGameManifest,
} from "@narraleaf/player-protocol";
import {
    decodePlayerPackageIndex,
    encodePlayerPackageIndex,
    locatePlayerPackageFiles,
    PLAYER_PACKAGE_BODY_OFFSET,
    PLAYER_PACKAGE_FORMAT_VERSION,
    PLAYER_PACKAGE_INDEX_LENGTH_SIZE,
    PLAYER_PACKAGE_INDEX_MAX_BYTES,
    playerPackageMagic,
    readPlayerPackageVersion,
    type PlayerPackageFileEntry,
    type PlayerPackageIndex,
} from "./index.js";
import { PlayerPackageError } from "./errors.js";
import {
    signPlayerPackageIndex,
    verifyPlayerPackageSignature,
    type PlayerPackageSigner,
    type PublisherKey,
} from "./signing.js";

export * from "./signing.js";

/**
 * Filesystem side of `.nlgame`: writing a compiled game directory, reading it back, extracting it.
 *
 * The writer streams one chunk at a time and holds only the index (names, sizes, hashes). The
 * reader never trusts a size before checking the sum against the body length; extraction verifies
 * every hash, so a package that was truncated or edited in place fails at install rather than at a
 * missing asset during play.
 */

const SKIPPED_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const COPY_CHUNK_BYTES = 256 * 1024;

export type PlayerPackageWriteResult = {
    gameId: string;
    fileCount: number;
    byteLength: number;
    skippedCount: number;
    signer: PlayerPackageSigner | null;
};

export type PlayerPackageReadResult = {
    index: PlayerPackageIndex;
    manifest: PlayerGameManifest;
    bodyLength: number;
    byteLength: number;
    /** Who signed the package; `null` for an unsigned one. A bad signature throws instead. */
    signer: PlayerPackageSigner | null;
};

export type PlayerPackageExtractResult = {
    extractedCount: number;
    extractedBytes: number;
    /** Checked again on extraction so a file swapped after `readPlayerPackage` cannot slip through. */
    signer: PlayerPackageSigner | null;
    /** The game the extracted index names, so a caller can tell it apart from the one it read. */
    gameId: string;
};

export async function writePlayerPackage(input: {
    sourceDir: string;
    packagePath: string;
    /** Overridable so a test fixture is byte-for-byte reproducible. */
    createdAt?: string;
    /** Sign the package with this publisher key; see `loadPublisherKey`. */
    signingKey?: PublisherKey;
}): Promise<PlayerPackageWriteResult> {
    const manifest = await readSourceManifest(input.sourceDir);
    const walked = await walkSource(input.sourceDir);
    if (!walked.files.some(file => file.relativePath === manifest.entry)) {
        throw new PlayerPackageError(
            "invalid_manifest",
            `The manifest entry "${manifest.entry}" is not a file in this build`,
        );
    }
    const ordered = orderFiles(walked.files);
    const out = createWriteStream(input.packagePath, { flags: "wx" });
    await once(out, "open");
    try {
        const entries: PlayerPackageFileEntry[] = [];
        let byteLength = PLAYER_PACKAGE_BODY_OFFSET;
        await writeChunk(out, playerPackageMagic());
        for (const file of ordered) {
            const hash = createHash("sha256");
            let size = 0;
            for await (const chunk of createReadStream(file.absolutePath)) {
                const bytes = chunk as Buffer;
                hash.update(bytes);
                size += bytes.byteLength;
                await writeChunk(out, bytes);
            }
            entries.push({ path: file.relativePath, size, sha256: hash.digest("hex") });
            byteLength += size;
        }
        const unsigned: PlayerPackageIndex = {
            format: "narraleaf-player.game-package",
            version: 1,
            gameId: manifest.gameId,
            createdAt: input.createdAt ?? new Date().toISOString(),
            directories: walked.directories,
            files: entries,
        };
        const index = input.signingKey ? signPlayerPackageIndex(unsigned, input.signingKey) : unsigned;
        const tail = encodeTail(index);
        await writeChunk(out, tail);
        byteLength += tail.byteLength;
        out.end();
        await once(out, "finish");
        return {
            gameId: manifest.gameId,
            fileCount: entries.length,
            byteLength,
            skippedCount: walked.skippedCount,
            signer: verifyPlayerPackageSignature(index),
        };
    } catch (error) {
        out.destroy();
        await once(out, "close").catch(() => undefined);
        await fs.rm(input.packagePath, { force: true }).catch(() => undefined);
        throw error;
    }
}

export async function readPlayerPackage(packagePath: string): Promise<PlayerPackageReadResult> {
    const handle = await fs.open(packagePath, "r");
    try {
        const { index, indexStart, byteLength } = await readIndex(handle);
        const signer = verifyPlayerPackageSignature(index);
        const manifest = await readIndexManifest(handle, index);
        return { index, manifest, bodyLength: indexStart - PLAYER_PACKAGE_BODY_OFFSET, byteLength, signer };
    } finally {
        await handle.close();
    }
}

/**
 * The manifest [index] names, checked the way every reader needs it.
 *
 * Reading and extraction must agree on which game a package carries. The index is what an install
 * records and what extraction trusts for every other entry, so a manifest naming another game is a
 * package that must fail here rather than after the launcher has already decided on an identity.
 */
async function readIndexManifest(handle: FileHandle, index: PlayerPackageIndex): Promise<PlayerGameManifest> {
    const manifestEntry = locatePlayerPackageFiles(index)
        .find(entry => entry.path === PLAYER_MANIFEST_FILENAME);
    if (!manifestEntry) {
        throw new PlayerPackageError("missing_manifest", "The package has no manifest.json");
    }
    const manifestBytes = await readExact(handle, manifestEntry.offset, manifestEntry.size);
    if (createHash("sha256").update(manifestBytes).digest("hex") !== manifestEntry.sha256) {
        // The signature covers the hash, not the bytes; without this the launcher would show a
        // title the publisher never signed until extraction caught it.
        throw new PlayerPackageError("checksum_mismatch", "Checksum mismatch for \"manifest.json\"");
    }
    const manifest = parseManifestBytes(manifestBytes);
    if (manifest.gameId !== index.gameId) {
        throw new PlayerPackageError(
            "invalid_manifest",
            `manifest.json names "${manifest.gameId}" but the index names "${index.gameId}"`,
        );
    }
    return manifest;
}

export async function extractPlayerPackage(
    packagePath: string,
    destinationDir: string,
    options: { verify?: boolean } = {},
): Promise<PlayerPackageExtractResult> {
    const verify = options.verify !== false;
    const handle = await fs.open(packagePath, "r");
    try {
        const { index } = await readIndex(handle);
        const signer = verify ? verifyPlayerPackageSignature(index) : null;
        // The install records the game the index names; the files on disk must belong to that same
        // game. Enforced here as well as in `readPlayerPackage` so a package swapped in while a
        // dialog was open cannot be extracted under an identity its manifest does not carry.
        await readIndexManifest(handle, index);
        await fs.mkdir(destinationDir, { recursive: true });
        const root = path.resolve(destinationDir);
        for (const directory of index.directories) {
            const target = resolveInside(root, directory);
            await fs.mkdir(target, { recursive: true });
        }
        let extractedBytes = 0;
        for (const entry of locatePlayerPackageFiles(index)) {
            const target = resolveInside(root, entry.path);
            await fs.mkdir(path.dirname(target), { recursive: true });
            const hash = createHash("sha256");
            const out = createWriteStream(target, { flags: "wx" });
            await once(out, "open");
            let remaining = entry.size;
            let offset = entry.offset;
            while (remaining > 0) {
                const length = Math.min(COPY_CHUNK_BYTES, remaining);
                const chunk = await readExact(handle, offset, length);
                if (verify) {
                    hash.update(chunk);
                }
                await writeChunk(out, chunk);
                offset += length;
                remaining -= length;
            }
            out.end();
            await once(out, "finish");
            if (verify && hash.digest("hex") !== entry.sha256) {
                throw new PlayerPackageError(
                    "checksum_mismatch",
                    `Checksum mismatch for "${entry.path}"`,
                );
            }
            extractedBytes += entry.size;
        }
        return { extractedCount: index.files.length, extractedBytes, signer, gameId: index.gameId };
    } finally {
        await handle.close();
    }
}

/**
 * Sign a finished package in place. Only the trailing index changes, so the body is never
 * rewritten in memory; the work happens on a copy that replaces the original when complete, which
 * leaves the original intact if anything fails halfway.
 */
export async function signPlayerPackage(packagePath: string, key: PublisherKey): Promise<PlayerPackageSigner> {
    const read = await readPlayerPackage(packagePath);
    const signed = signPlayerPackageIndex(read.index, key);
    const tail = encodeTail(signed);
    const temporary = `${packagePath}.${process.pid}.signing`;
    await fs.copyFile(packagePath, temporary, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    try {
        const handle = await fs.open(temporary, "r+");
        try {
            const bodyEnd = PLAYER_PACKAGE_BODY_OFFSET + read.bodyLength;
            await handle.truncate(bodyEnd);
            await handle.write(tail, 0, tail.byteLength, bodyEnd);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(temporary, packagePath);
    } catch (error) {
        await fs.rm(temporary, { force: true }).catch(() => undefined);
        throw error;
    }
    const signer = verifyPlayerPackageSignature(signed);
    if (!signer) {
        throw new PlayerPackageError("bad_signature", "The package was not signed");
    }
    return signer;
}

/** The JSON index followed by its uint32 length: everything after the body. */
function encodeTail(index: PlayerPackageIndex): Buffer {
    const indexBytes = encodePlayerPackageIndex(index);
    const tail = Buffer.alloc(indexBytes.byteLength + PLAYER_PACKAGE_INDEX_LENGTH_SIZE);
    tail.set(indexBytes, 0);
    tail.writeUInt32LE(indexBytes.byteLength, indexBytes.byteLength);
    return tail;
}

/** Check the magic and trailer, then decode the index. Shared by every reader entry point. */
async function readIndex(handle: FileHandle): Promise<{ index: PlayerPackageIndex; indexStart: number; byteLength: number }> {
    const byteLength = (await handle.stat()).size;
    if (byteLength < PLAYER_PACKAGE_BODY_OFFSET + PLAYER_PACKAGE_INDEX_LENGTH_SIZE) {
        throw new PlayerPackageError("not_a_package", "This file is too small to be a game package");
    }
    const head = await readExact(handle, 0, PLAYER_PACKAGE_BODY_OFFSET);
    const version = readPlayerPackageVersion(head);
    if (version === null) {
        throw new PlayerPackageError("not_a_package", "This file is not a NarraLeaf Player game package");
    }
    if (version > PLAYER_PACKAGE_FORMAT_VERSION) {
        throw new PlayerPackageError(
            "unsupported_version",
            `This package uses format version ${version}, which this Player does not read`,
        );
    }
    const trailer = await readExact(handle, byteLength - PLAYER_PACKAGE_INDEX_LENGTH_SIZE, PLAYER_PACKAGE_INDEX_LENGTH_SIZE);
    const indexLength = trailer.readUInt32LE(0);
    const indexStart = byteLength - PLAYER_PACKAGE_INDEX_LENGTH_SIZE - indexLength;
    // Check the declared length before allocating: a crafted trailer could otherwise ask for up to
    // 4 GiB of index bytes.
    if (indexLength === 0 || indexLength > PLAYER_PACKAGE_INDEX_MAX_BYTES || indexStart < PLAYER_PACKAGE_BODY_OFFSET) {
        throw new PlayerPackageError("corrupt_index", "The package index length is invalid");
    }
    const indexBytes = await readExact(handle, indexStart, indexLength);
    const index = decodePlayerPackageIndex(indexBytes, indexStart - PLAYER_PACKAGE_BODY_OFFSET);
    return { index, indexStart, byteLength };
}

async function readSourceManifest(sourceDir: string): Promise<PlayerGameManifest> {
    let bytes: Buffer;
    try {
        bytes = await fs.readFile(path.join(sourceDir, PLAYER_MANIFEST_FILENAME));
    } catch {
        throw new PlayerPackageError(
            "missing_manifest",
            "The build has no manifest.json at its root; export the game again",
        );
    }
    return parseManifestBytes(bytes);
}

function parseManifestBytes(bytes: Uint8Array): PlayerGameManifest {
    try {
        return parsePlayerGameManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch (error) {
        if (error instanceof PlayerProtocolError) {
            throw new PlayerPackageError("invalid_manifest", error.message);
        }
        throw new PlayerPackageError("invalid_manifest", "manifest.json is not valid JSON");
    }
}

interface WalkedFile {
    absolutePath: string;
    relativePath: string;
}

interface WalkedSource {
    directories: string[];
    files: WalkedFile[];
    skippedCount: number;
}

async function walkSource(sourceDir: string): Promise<WalkedSource> {
    const directories: string[] = [];
    const files: WalkedFile[] = [];
    let skippedCount = 0;
    async function walk(directory: string, relativeDir: string): Promise<void> {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            if (SKIPPED_NAMES.has(entry.name)) {
                skippedCount += 1;
                continue;
            }
            const absolutePath = path.join(directory, entry.name);
            const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
            if (!isSafeRelativePath(relativePath)) {
                throw new PlayerPackageError(
                    "unsafe_path",
                    `The build contains a path this format cannot carry: "${relativePath}"`,
                );
            }
            if (entry.isSymbolicLink()) {
                throw new PlayerPackageError(
                    "unsafe_path",
                    `The build contains a symbolic link: "${relativePath}"`,
                );
            }
            if (entry.isDirectory()) {
                directories.push(relativePath);
                await walk(absolutePath, relativePath);
                continue;
            }
            if (entry.isFile()) {
                files.push({ absolutePath, relativePath });
                continue;
            }
            throw new PlayerPackageError(
                "unsafe_path",
                `The build contains something that is not a file or directory: "${relativePath}"`,
            );
        }
    }
    await walk(sourceDir, "");
    directories.sort();
    return { directories, files, skippedCount };
}

function orderFiles(files: WalkedFile[]): WalkedFile[] {
    return [...files].sort((left, right) => {
        if (left.relativePath === PLAYER_MANIFEST_FILENAME) {
            return -1;
        }
        if (right.relativePath === PLAYER_MANIFEST_FILENAME) {
            return 1;
        }
        return left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0;
    });
}

async function writeChunk(out: WriteStream, chunk: Uint8Array): Promise<void> {
    if (!out.write(chunk)) {
        await once(out, "drain");
    }
}

async function readExact(handle: FileHandle, position: number, length: number): Promise<Buffer> {
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
        const result = await handle.read(buffer, read, length - read, position + read);
        if (result.bytesRead === 0) {
            throw new PlayerPackageError("io_error", "The package ended earlier than its index says");
        }
        read += result.bytesRead;
    }
    return buffer;
}

function resolveInside(root: string, relativePath: string): string {
    const target = path.resolve(root, relativePath);
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (target !== root && !target.startsWith(prefix)) {
        throw new PlayerPackageError("unsafe_path", `"${relativePath}" escapes the destination directory`);
    }
    return target;
}
