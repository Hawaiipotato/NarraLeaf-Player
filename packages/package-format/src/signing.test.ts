import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile, copyFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerPackageSignatureStatement, type PlayerPackageIndex } from "./index.js";
import {
    extractPlayerPackage,
    generatePublisherKey,
    loadPublisherKey,
    publisherFingerprint,
    readPlayerPackage,
    signPlayerPackage,
    signPlayerPackageIndex,
    verifyPlayerPackageSignature,
    writePlayerPackage,
} from "./node.js";

const signedFixture = fileURLToPath(new URL("../../../fixtures/minimal-signed.nlgame", import.meta.url));
const unsignedFixture = fileURLToPath(new URL("../../../fixtures/minimal.nlgame", import.meta.url));

let root: string;

beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "nlgame-sign-"));
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

/** Rewrite the trailing JSON index of a package with `edit`, keeping the body as it is. */
async function editIndex(source: string, target: string, edit: (index: Record<string, unknown>) => void): Promise<void> {
    const bytes = await readFile(source);
    const indexLength = bytes.readUInt32LE(bytes.byteLength - 4);
    const indexStart = bytes.byteLength - 4 - indexLength;
    const index = JSON.parse(bytes.subarray(indexStart, indexStart + indexLength).toString("utf-8")) as Record<string, unknown>;
    edit(index);
    const indexBytes = Buffer.from(JSON.stringify(index));
    const trailer = Buffer.alloc(4);
    trailer.writeUInt32LE(indexBytes.byteLength, 0);
    await writeFile(target, Buffer.concat([bytes.subarray(0, indexStart), indexBytes, trailer]));
}

describe("signature statement", () => {
    it("lists one fact per line in index order", () => {
        const statement = new TextDecoder().decode(playerPackageSignatureStatement({
            gameId: "@x/y",
            createdAt: "2026-12-02T00:00:00.000Z",
            directories: ["assets"],
            files: [
                { path: "manifest.json", size: 12, sha256: "a".repeat(64) },
                { path: "assets/b c.txt", size: 0, sha256: "b".repeat(64) },
            ],
        }));
        expect(statement).toBe([
            "narraleaf-player.game-package/1 signature",
            "gameId @x/y",
            "createdAt 2026-12-02T00:00:00.000Z",
            "directory assets",
            `file ${"a".repeat(64)} 12 manifest.json`,
            `file ${"b".repeat(64)} 0 assets/b c.txt`,
            "",
        ].join("\n"));
    });
});

describe("publisher keys", () => {
    it("round-trips a generated key through PEM and fingerprints the public half", () => {
        const key = generatePublisherKey();
        const loaded = loadPublisherKey(key.privateKeyPem);
        expect(loaded.publicKey).toBe(key.publicKey);
        expect(loaded.fingerprint).toBe(key.fingerprint);
        expect(key.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(key.fingerprint).toMatch(/^([0-9A-F]{4} ){7}[0-9A-F]{4}$/);
        const raw = Buffer.from(key.publicKey, "base64url");
        const expected = createHash("sha256").update(raw).digest("hex").slice(0, 32).toUpperCase();
        expect(key.fingerprint.replace(/ /g, "")).toBe(expected);
    });

    it("refuses a key that is not Ed25519", async () => {
        const { generateKeyPairSync } = await import("node:crypto");
        const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
        expect(() => loadPublisherKey(privateKey.export({ type: "pkcs8", format: "pem" })))
            .toThrow(/Ed25519/);
        expect(() => loadPublisherKey("not a key")).toThrow(/readable/);
    });
});

describe("signed packages", () => {
    it("reads the committed signed fixture and its fingerprint", async () => {
        const bytes = await readFile(signedFixture);
        expect(createHash("sha256").update(bytes).digest("hex"))
            .toBe("617c18b26f32904bb561c70307e9d4c305f9a7c5b01a2fbd2e1ac17a8579e0d0");
        const read = await readPlayerPackage(signedFixture);
        expect(read.signer).toEqual({
            algorithm: "ed25519",
            publicKey: "pGny6KCTG4UXFKjDZWyMNRVumbGfD-Icc0hEV3Z5wI8",
            fingerprint: "B692 B234 BEE2 409D 105C 1BD0 E4F9 7B06",
        });
        const extracted = await extractPlayerPackage(signedFixture, path.join(root, "out"));
        expect(extracted.signer?.fingerprint).toBe(read.signer?.fingerprint);
    });

    it("reports an unsigned package as unsigned", async () => {
        expect((await readPlayerPackage(unsignedFixture)).signer).toBeNull();
    });

    it("signs while writing and signs a finished package in place", async () => {
        const source = path.join(root, "build");
        await mkdir(source);
        await writeFile(path.join(source, "manifest.json"), JSON.stringify({
            schemaVersion: 1,
            gameId: "@mewbaka/signed",
            title: "Signed",
            author: "Mewbaka",
            version: "1.0.0",
            hostApi: 1,
            capabilities: {},
        }));
        await writeFile(path.join(source, "index.html"), "<!doctype html>");
        const key = generatePublisherKey();

        const written = path.join(root, "written.nlgame");
        const result = await writePlayerPackage({ sourceDir: source, packagePath: written, signingKey: key });
        expect(result.signer?.fingerprint).toBe(key.fingerprint);

        const later = path.join(root, "later.nlgame");
        await writePlayerPackage({ sourceDir: source, packagePath: later, createdAt: "2026-01-01T00:00:00.000Z" });
        const before = await readFile(later);
        const signer = await signPlayerPackage(later, key);
        expect(signer.fingerprint).toBe(key.fingerprint);
        const read = await readPlayerPackage(later);
        expect(read.signer?.publicKey).toBe(key.publicKey);
        // Only the tail changed: the body is byte-for-byte what it was.
        const bodyEnd = 8 + read.bodyLength;
        expect((await readFile(later)).subarray(0, bodyEnd).equals(before.subarray(0, bodyEnd))).toBe(true);

        // Re-signing with another key replaces the signature instead of stacking a second one.
        const other = generatePublisherKey();
        await signPlayerPackage(later, other);
        expect((await readPlayerPackage(later)).signer?.fingerprint).toBe(other.fingerprint);
    });

    it("rejects a signature that no longer matches an edited file hash", async () => {
        const target = path.join(root, "edited.nlgame");
        await editIndex(signedFixture, target, index => {
            const files = index.files as Array<{ sha256: string }>;
            files[1]!.sha256 = "0".repeat(64);
        });
        await expect(readPlayerPackage(target)).rejects.toMatchObject({ code: "bad_signature" });
        await expect(extractPlayerPackage(target, path.join(root, "x"))).rejects.toMatchObject({ code: "bad_signature" });
    });

    it("rejects a signature presented under somebody else's public key", async () => {
        const target = path.join(root, "swapped.nlgame");
        const impostor = generatePublisherKey();
        await editIndex(signedFixture, target, index => {
            (index.signature as { publicKey: string }).publicKey = impostor.publicKey;
        });
        await expect(readPlayerPackage(target)).rejects.toMatchObject({ code: "bad_signature" });
    });

    it("treats an unknown algorithm as a newer package, never as unsigned", async () => {
        const target = path.join(root, "future.nlgame");
        await editIndex(signedFixture, target, index => {
            (index.signature as { algorithm: string }).algorithm = "ml-dsa-65";
        });
        await expect(readPlayerPackage(target)).rejects.toMatchObject({ code: "unsupported_version" });
    });

    it("rejects a malformed signature field", async () => {
        const target = path.join(root, "malformed.nlgame");
        await editIndex(signedFixture, target, index => {
            (index.signature as { value: string }).value = "short";
        });
        await expect(readPlayerPackage(target)).rejects.toMatchObject({ code: "bad_signature" });
    });

    it("catches a manifest edited in the body before anything shows its title", async () => {
        const target = path.join(root, "manifest-edit.nlgame");
        await copyFile(signedFixture, target);
        const bytes = await readFile(target);
        const at = bytes.indexOf("Fixture Game");
        bytes.write("Fakexx", at);
        await writeFile(target, bytes);
        await expect(readPlayerPackage(target)).rejects.toMatchObject({ code: "checksum_mismatch" });
    });
});

describe("index signing", () => {
    it("verifies what it signs and nothing else", () => {
        const key = generatePublisherKey();
        const index: PlayerPackageIndex = {
            format: "narraleaf-player.game-package",
            version: 1,
            gameId: "@x/y",
            createdAt: "2026-12-02T00:00:00.000Z",
            directories: [],
            files: [{ path: "manifest.json", size: 3, sha256: "c".repeat(64) }],
        };
        const signed = signPlayerPackageIndex(index, key);
        expect(verifyPlayerPackageSignature(signed)?.fingerprint).toBe(publisherFingerprint(key.publicKey));
        expect(() => verifyPlayerPackageSignature({ ...signed, gameId: "@x/z" })).toThrow(/does not match/);
        expect(verifyPlayerPackageSignature(index)).toBeNull();
    });
});
