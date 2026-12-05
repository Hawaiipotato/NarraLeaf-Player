import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parsePlayerGameManifest } from "@narraleaf/player-protocol";
import {
    decodePlayerPackageIndex,
    encodePlayerPackageIndex,
    missingPlayerRuntimeFiles,
    PLAYER_PACKAGE_BODY_OFFSET,
    readPlayerPackageVersion,
    type PlayerPackageIndex,
} from "./index.js";
import {
    extractPlayerPackage,
    generatePublisherKey,
    readPlayerPackage,
    signPlayerPackageIndex,
    writePlayerPackage,
} from "./node.js";
import { PlayerPackageError } from "./errors.js";

const manifest = {
    schemaVersion: 1,
    gameId: "@mewbaka/test-game",
    title: "Test Game",
    author: "Mewbaka",
    version: "1.0.0",
    hostApi: 1,
    capabilities: { quickStart: true },
    entry: "index.html",
};

let root: string;
let sourceDir: string;

beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "nlgame-test-"));
    sourceDir = path.join(root, "build");
    await mkdir(path.join(sourceDir, "assets"), { recursive: true });
    await writeFile(path.join(sourceDir, "manifest.json"), JSON.stringify(manifest));
    await writeFile(path.join(sourceDir, "index.html"), "<!doctype html><div id=\"root\"></div>");
    await writeFile(path.join(sourceDir, "assets", "hello.txt"), "hello player");
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

describe("player package", () => {
    it("round-trips a compiled directory", async () => {
        const packagePath = path.join(root, "game.nlgame");
        const written = await writePlayerPackage({
            sourceDir,
            packagePath,
            createdAt: "2026-12-02T00:00:00.000Z",
        });
        expect(written.fileCount).toBe(3);

        const head = (await readFile(packagePath)).subarray(0, PLAYER_PACKAGE_BODY_OFFSET);
        expect(readPlayerPackageVersion(head)).toBe(1);

        const read = await readPlayerPackage(packagePath);
        expect(read.manifest.gameId).toBe(manifest.gameId);
        expect(read.index.files[0]?.path).toBe("manifest.json");
        expect(read.index.files.map(file => file.path)).toContain("assets/hello.txt");

        const destination = path.join(root, "extracted");
        const extracted = await extractPlayerPackage(packagePath, destination);
        expect(extracted.extractedCount).toBe(3);
        expect(await readFile(path.join(destination, "assets", "hello.txt"), "utf-8")).toBe("hello player");
    });

    it("orders manifest.json first regardless of directory order", async () => {
        const packagePath = path.join(root, "game.nlgame");
        await writePlayerPackage({ sourceDir, packagePath });
        const read = await readPlayerPackage(packagePath);
        expect(read.index.files[0]?.path).toBe("manifest.json");
    });

    it("refuses a build with no manifest", async () => {
        await rm(path.join(sourceDir, "manifest.json"));
        await expect(writePlayerPackage({ sourceDir, packagePath: path.join(root, "x.nlgame") }))
            .rejects.toMatchObject({ code: "missing_manifest" });
    });

    it("refuses a manifest whose entry is missing", async () => {
        await rm(path.join(sourceDir, "index.html"));
        await expect(writePlayerPackage({ sourceDir, packagePath: path.join(root, "x.nlgame") }))
            .rejects.toMatchObject({ code: "invalid_manifest" });
    });

    it("rejects a truncated package", async () => {
        const packagePath = path.join(root, "game.nlgame");
        await writePlayerPackage({ sourceDir, packagePath });
        const bytes = await readFile(packagePath);
        await writeFile(packagePath, bytes.subarray(0, bytes.byteLength - 1));
        await expect(readPlayerPackage(packagePath)).rejects.toBeInstanceOf(PlayerPackageError);
    });

    it("rejects an edit to file bytes at extraction", async () => {
        const packagePath = path.join(root, "game.nlgame");
        await writePlayerPackage({ sourceDir, packagePath });
        const bytes = await readFile(packagePath);
        bytes[PLAYER_PACKAGE_BODY_OFFSET + 10] = 0x21;
        await writeFile(packagePath, bytes);
        await expect(extractPlayerPackage(packagePath, path.join(root, "tampered")))
            .rejects.toMatchObject({ code: "checksum_mismatch" });
    });

    it("refuses a package whose manifest names another game than its index", async () => {
        const key = generatePublisherKey();
        const packagePath = path.join(root, "game.nlgame");
        await writePlayerPackage({ sourceDir, packagePath, signingKey: key });

        // A package the same key signed: its index still names the game that was read, while its
        // manifest belongs to another one. Extraction must not hand back files under the first
        // game's identity.
        const bytes = await readFile(packagePath);
        const indexLength = bytes.readUInt32LE(bytes.byteLength - 4);
        const indexStart = bytes.byteLength - 4 - indexLength;
        const index = JSON.parse(
            bytes.subarray(indexStart, indexStart + indexLength).toString("utf-8"),
        ) as PlayerPackageIndex;
        const resigned = signPlayerPackageIndex({ ...index, gameId: "@mewbaka/elsewhere" }, key);
        const indexBytes = encodePlayerPackageIndex(resigned);
        const trailer = Buffer.alloc(4);
        trailer.writeUInt32LE(indexBytes.byteLength, 0);
        await writeFile(packagePath, Buffer.concat([bytes.subarray(0, indexStart), indexBytes, trailer]));

        await expect(readPlayerPackage(packagePath)).rejects.toMatchObject({ code: "invalid_manifest" });
        await expect(extractPlayerPackage(packagePath, path.join(root, "swapped")))
            .rejects.toMatchObject({ code: "invalid_manifest" });
    });

    it("rejects a package from a newer format version", async () => {
        const packagePath = path.join(root, "game.nlgame");
        await writePlayerPackage({ sourceDir, packagePath });
        const bytes = await readFile(packagePath);
        bytes[PLAYER_PACKAGE_BODY_OFFSET - 1] = 2;
        await writeFile(packagePath, bytes);
        await expect(readPlayerPackage(packagePath)).rejects.toMatchObject({ code: "unsupported_version" });
    });

    it("refuses to extract a package from a newer format version", async () => {
        const packagePath = path.join(root, "game.nlgame");
        await writePlayerPackage({ sourceDir, packagePath });
        const bytes = await readFile(packagePath);
        bytes[PLAYER_PACKAGE_BODY_OFFSET - 1] = 2;
        await writeFile(packagePath, bytes);
        await expect(extractPlayerPackage(packagePath, path.join(root, "future")))
            .rejects.toMatchObject({ code: "unsupported_version" });
    });

    it("rejects an index length that would allocate unbounded memory", async () => {
        const packagePath = path.join(root, "game.nlgame");
        await writePlayerPackage({ sourceDir, packagePath });
        const bytes = await readFile(packagePath);
        bytes.writeUInt32LE(0xffff_ffff, bytes.byteLength - 4);
        await writeFile(packagePath, bytes);
        await expect(extractPlayerPackage(packagePath, path.join(root, "huge-index")))
            .rejects.toMatchObject({ code: "corrupt_index" });
    });
});

describe("runtime payload validation", () => {
    it("names the files a runnable game still needs", async () => {
        const index = {
            format: "narraleaf-player.game-package" as const,
            version: 1 as const,
            gameId: "@mewbaka/test-game",
            createdAt: "2026-12-02T00:00:00.000Z",
            directories: [],
            files: [
                { path: "manifest.json", size: 0, sha256: "0".repeat(64) },
                { path: "index.html", size: 0, sha256: "0".repeat(64) },
            ],
        };
        expect(missingPlayerRuntimeFiles(index, parsePlayerGameManifest(manifest))).toEqual([
            "pack.json",
            "renderer.js",
            "renderer.css",
            "player.js",
        ]);
    });

    it("accepts a payload that carries every runtime file", () => {
        const index = {
            format: "narraleaf-player.game-package" as const,
            version: 1 as const,
            gameId: "@mewbaka/test-game",
            createdAt: "2026-12-02T00:00:00.000Z",
            directories: [],
            files: ["manifest.json", "index.html", "pack.json", "renderer.js", "renderer.css", "player.js"]
                .map(entry => ({ path: entry, size: 0, sha256: "0".repeat(64) })),
        };
        expect(missingPlayerRuntimeFiles(index, parsePlayerGameManifest(manifest))).toEqual([]);
    });
});

describe("committed fixture", () => {
    const fixturePath = fileURLToPath(
        new URL("../../../fixtures/minimal.nlgame", import.meta.url),
    );

    it("stays byte-for-byte stable for the Kotlin and Swift readers", async () => {
        const bytes = await readFile(fixturePath);
        expect(createHash("sha256").update(bytes).digest("hex"))
            .toBe("82511bedb69d0980a62b8054ec4dd247cd31cd19478127063958fb55b94e257e");
        const read = await readPlayerPackage(fixturePath);
        expect(read.manifest.gameId).toBe("@narraleaf/fixture");
        expect(read.index.files.map(file => file.path)).toEqual([
            "manifest.json",
            "assets/hello.txt",
            "index.html",
            "player.js",
        ]);
    });

    it("reads a package written by Studio's export pipeline", async () => {
        const studioFixture = fileURLToPath(
            new URL("../../../fixtures/studio-export.nlgame", import.meta.url),
        );
        const bytes = await readFile(studioFixture);
        expect(createHash("sha256").update(bytes).digest("hex"))
            .toBe("19bf9f0f36a63cac3b97e041fc9b9b224d002f2b9d32f99c8e11450f5bb17a8e");
        const read = await readPlayerPackage(studioFixture);
        expect(read.manifest.gameId).toBe("@narraleaf/studio-export");
        expect(read.manifest.capabilities.quickStart).toBe(true);
        expect(read.index.files.map(file => file.path)).toEqual([
            "manifest.json",
            "assets/hello.txt",
            "index.html",
            "pack.json",
            "player.js",
        ]);
    });
});

describe("index validation", () => {
    const base = {
        format: "narraleaf-player.game-package" as const,
        version: 1 as const,
        gameId: "@mewbaka/test-game",
        createdAt: "2026-12-02T00:00:00.000Z",
        directories: [] as string[],
        files: [{ path: "manifest.json", size: 0, sha256: "0".repeat(64) }],
    };

    it("rejects traversal paths", () => {
        const bytes = new TextEncoder().encode(JSON.stringify({
            ...base,
            files: [{ path: "../secret", size: 0, sha256: "0".repeat(64) }],
        }));
        expect(() => decodePlayerPackageIndex(bytes, 0)).toThrowError(PlayerPackageError);
    });

    it("rejects two paths that differ only by case", () => {
        const bytes = new TextEncoder().encode(JSON.stringify({
            ...base,
            files: [
                { path: "manifest.json", size: 0, sha256: "0".repeat(64) },
                { path: "Assets/A.png", size: 0, sha256: "0".repeat(64) },
                { path: "assets/a.png", size: 0, sha256: "0".repeat(64) },
            ],
        }));
        expect(() => decodePlayerPackageIndex(bytes, 0)).toThrowError(/differ only by case/);
    });

    it("rejects a body length the files do not add up to", () => {
        const bytes = encodePlayerPackageIndex({
            ...base,
            files: [{ path: "manifest.json", size: 10, sha256: "0".repeat(64) }],
        });
        expect(() => decodePlayerPackageIndex(bytes, 11)).toThrowError(/accounts for 10 bytes/);
    });
});
