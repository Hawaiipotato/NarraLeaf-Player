import fs from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePublisherKey, signPlayerPackageIndex, writePlayerPackage, type PublisherKey } from "@narraleaf/player-format/node";
import { encodePlayerPackageIndex, type PlayerPackageIndex } from "@narraleaf/player-format";
import type { PlayerPaths } from "./paths";
import {
    GameLibrary,
    gameHostname,
    gameIdFromHostname,
    gameStorageKey,
} from "./library";

/** Unsigned packages never trigger the publisher prompt; a call means a test hit the wrong path. */
const unexpectedPublisherPrompt = async (): Promise<boolean> => {
    throw new Error("unexpected publisher prompt");
};

let root: string;
let paths: PlayerPaths;
let library: GameLibrary;

beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "nl-library-"));
    paths = {
        dataDir: root,
        gamesDir: path.join(root, "games"),
        savesDir: path.join(root, "saves"),
        saveBackupsDir: path.join(root, "saves", "backups"),
        screenshotsDir: path.join(root, "screenshots"),
        logsDir: path.join(root, "logs"),
        progressDir: path.join(root, "progress"),
        settingsFile: path.join(root, "settings.json"),
        libraryStateFile: path.join(root, "state.json"),
        portable: false,
    };
    await mkdir(paths.gamesDir, { recursive: true });
    library = new GameLibrary(paths);
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

describe("game identity mapping", () => {
    it("maps a gameId to a directory stem and an origin", () => {
        expect(gameStorageKey("@mewbaka/my-game")).toBe("mewbaka__my-game");
        expect(gameHostname("@mewbaka/my-game")).toBe("mewbaka.my-game.game.localhost");
        expect(gameIdFromHostname("mewbaka.my-game.game.localhost")).toBe("@mewbaka/my-game");
    });

    it("rejects hostnames that are not a game origin", () => {
        expect(gameIdFromHostname("mewbaka.game.localhost")).toBeNull();
        expect(gameIdFromHostname("mewbaka.my-game.localhost")).toBeNull();
        expect(gameIdFromHostname("a.b.c.game.localhost")).toBeNull();
    });
});

describe("install and update", () => {
    it("installs, lists and reinstalls the same package", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        const confirmReplace = vi.fn(async () => true);
        const first = await library.installFile(packagePath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace });
        expect(first).toMatchObject({ ok: true, action: "installed" });
        expect(library.list()).toHaveLength(1);

        const second = await library.installFile(packagePath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace });
        expect(second).toMatchObject({ ok: true, action: "reinstalled" });
        expect(confirmReplace).toHaveBeenCalledTimes(1);
        const installed = library.get("@mewbaka/game");
        expect(installed?.manifest.title).toBe("My Game");
        expect(installed && fs.existsSync(path.join(installed.installDir, "index.html"))).toBe(true);
    });

    it("keeps the installed version when replacement is declined", async () => {
        const firstPath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(firstPath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });
        const before = library.get("@mewbaka/game");
        const nextPath = await buildPackage("@mewbaka/game", "2.0.0", "My Game");
        const result = await library.installFile(nextPath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => false });
        expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
        expect(library.get("@mewbaka/game")?.current.installId).toBe(before?.current.installId);
    });

    it("marks a different author as a conflict", async () => {
        const firstPath = await buildPackage("@mewbaka/game", "1.0.0", "My Game", "Author A");
        await library.installFile(firstPath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });
        let conflict = false;
        const secondPath = await buildPackage("@mewbaka/game", "2.0.0", "My Game", "Author B");
        const result = await library.installFile(secondPath, {
            confirmPublisher: unexpectedPublisherPrompt,
            confirmReplace: async input => {
                conflict = input.conflict;
                return true;
            },
        });
        expect(result).toMatchObject({ ok: true, action: "updated" });
        expect(conflict).toBe(true);
    });

    it("keeps the current version and its recorded history through cleanup", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(packagePath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });
        await library.installFile(packagePath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });
        const installed = library.get("@mewbaka/game");
        const versionsDir = path.join(installed!.gameDir, "versions");
        expect(fs.readdirSync(versionsDir)).toHaveLength(2);
        library.cleanupOldVersions();
        const kept = library.versions("@mewbaka/game").map(version => version.installId).sort();
        expect(fs.readdirSync(versionsDir).sort()).toEqual(kept);
    });

    it("lists earlier versions and switches back to one", async () => {
        const first = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(first, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });
        const second = await buildPackage("@mewbaka/game", "2.0.0", "My Game");
        await library.installFile(second, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });

        const versions = library.versions("@mewbaka/game");
        expect(versions.map(version => version.version).sort()).toEqual(["1.0.0", "2.0.0"]);
        expect(versions.filter(version => version.active)).toHaveLength(1);
        expect(versions.find(version => version.active)?.version).toBe("2.0.0");

        const old = versions.find(version => version.version === "1.0.0");
        expect(old).toBeDefined();
        expect(library.activateVersion("@mewbaka/game", old!.installId)).toEqual({ version: "1.0.0" });
        expect(library.get("@mewbaka/game")?.manifest.version).toBe("1.0.0");
        expect(library.versions("@mewbaka/game").find(version => version.active)?.installId).toBe(old!.installId);
    });

    it("refuses a package that lacks a runtime file", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game", "Mewbaka", "renderer.css");
        const result = await library.installFile(packagePath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });
        expect(result).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        expect(library.list()).toEqual([]);
    });

    it("removes a game and reports whether it existed", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(packagePath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });
        expect(library.remove("@mewbaka/game")).toBe(true);
        expect(library.get("@mewbaka/game")).toBeNull();
        expect(library.remove("@mewbaka/game")).toBe(false);
    });
});

describe("publisher signatures", () => {
    const signed = (gameId: string, version: string, key: PublisherKey, title = "My Game", author = "Mewbaka") =>
        buildPackage(gameId, version, title, author, undefined, key);

    type ReplaceInput = Parameters<Parameters<GameLibrary["installFile"]>[1]["confirmReplace"]>[0];
    const recordReplace = (answer: boolean) => {
        const calls: ReplaceInput[] = [];
        return {
            calls,
            prompts: {
                confirmPublisher: unexpectedPublisherPrompt,
                confirmReplace: async (input: ReplaceInput) => {
                    calls.push(input);
                    return answer;
                },
            },
        };
    };

    it("pins the signing key and lets the same key rename its game without a conflict", async () => {
        const key = generatePublisherKey();
        const first = recordReplace(true);
        await library.installFile(await signed("@mewbaka/game", "1.0.0", key), first.prompts);
        expect(library.get("@mewbaka/game")?.current.signer).toEqual({
            publicKey: key.publicKey,
            fingerprint: key.fingerprint,
        });
        const result = await library.installFile(
            await signed("@mewbaka/game", "2.0.0", key, "Renamed", "New Author"),
            first.prompts,
        );
        expect(result).toMatchObject({ ok: true, action: "updated" });
        expect(first.calls[0]).toMatchObject({ signature: "same", conflict: false });
    });

    it("flags a different key as a conflict and keeps the pin when declined", async () => {
        const key = generatePublisherKey();
        const other = generatePublisherKey();
        await library.installFile(await signed("@mewbaka/game", "1.0.0", key), recordReplace(true).prompts);
        const declined = recordReplace(false);
        const result = await library.installFile(await signed("@mewbaka/game", "2.0.0", other), declined.prompts);
        expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
        expect(declined.calls[0]).toMatchObject({
            signature: "changed",
            conflict: true,
            existing: { fingerprint: key.fingerprint },
            incoming: { fingerprint: other.fingerprint },
        });
        expect(library.get("@mewbaka/game")?.current.signer?.publicKey).toBe(key.publicKey);
    });

    it("flags an unsigned update to a signed game, and moves the pin only when accepted", async () => {
        const key = generatePublisherKey();
        await library.installFile(await signed("@mewbaka/game", "1.0.0", key), recordReplace(true).prompts);
        const accepted = recordReplace(true);
        await library.installFile(await buildPackage("@mewbaka/game", "2.0.0", "My Game"), accepted.prompts);
        expect(accepted.calls[0]).toMatchObject({ signature: "removed", conflict: true });
        expect(library.get("@mewbaka/game")?.current.signer).toBeNull();
    });

    it("treats a first signature on an unsigned game as an ordinary update", async () => {
        const key = generatePublisherKey();
        await library.installFile(await buildPackage("@mewbaka/game", "1.0.0", "My Game"), recordReplace(true).prompts);
        const update = recordReplace(true);
        await library.installFile(await signed("@mewbaka/game", "2.0.0", key), update.prompts);
        expect(update.calls[0]).toMatchObject({ signature: "added", conflict: false });
        expect(library.get("@mewbaka/game")?.current.signer?.fingerprint).toBe(key.fingerprint);
    });

    it("asks before a new game borrows a signed publisher ID", async () => {
        const key = generatePublisherKey();
        await library.installFile(await signed("@mewbaka/first", "1.0.0", key, "First"), recordReplace(true).prompts);
        const confirmPublisher = vi.fn(async () => false);
        const prompts = { confirmReplace: async () => true, confirmPublisher };

        const impostor = await library.installFile(await signed("@mewbaka/second", "1.0.0", generatePublisherKey(), "Second"), prompts);
        expect(impostor).toMatchObject({ ok: false, error: { code: "cancelled" } });
        expect(confirmPublisher).toHaveBeenLastCalledWith({
            incoming: expect.objectContaining({ title: "Second" }),
            publisher: "mewbaka",
            known: { title: "First", fingerprint: key.fingerprint },
        });

        await library.installFile(await buildPackage("@mewbaka/third", "1.0.0", "Third"), prompts);
        expect(confirmPublisher).toHaveBeenLastCalledWith(expect.objectContaining({
            incoming: expect.objectContaining({ title: "Third", fingerprint: null }),
        }));
        expect(confirmPublisher).toHaveBeenCalledTimes(2);

        // Same key, or another publisher entirely: nothing to ask.
        expect(await library.installFile(await signed("@mewbaka/fourth", "1.0.0", key, "Fourth"), prompts)).toMatchObject({ ok: true });
        expect(await library.installFile(await buildPackage("@other/game", "1.0.0", "Other"), prompts)).toMatchObject({ ok: true });
        expect(confirmPublisher).toHaveBeenCalledTimes(2);
    });

    it("refuses a package whose signature no longer matches", async () => {
        const packagePath = await signed("@mewbaka/game", "1.0.0", generatePublisherKey());
        const bytes = await readFile(packagePath);
        const indexLength = bytes.readUInt32LE(bytes.byteLength - 4);
        const indexStart = bytes.byteLength - 4 - indexLength;
        const index = JSON.parse(bytes.subarray(indexStart, bytes.byteLength - 4).toString("utf-8")) as { createdAt: string };
        index.createdAt = "2026-02-02T00:00:00.000Z";
        const indexBytes = Buffer.from(JSON.stringify(index));
        const trailer = Buffer.alloc(4);
        trailer.writeUInt32LE(indexBytes.byteLength, 0);
        await writeFile(packagePath, Buffer.concat([bytes.subarray(0, indexStart), indexBytes, trailer]));
        const result = await library.installFile(packagePath, recordReplace(true).prompts);
        expect(result).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        expect(library.list()).toEqual([]);
    });

    it("refuses a package swapped for another of the publisher's games while the prompt was open", async () => {
        const key = generatePublisherKey();
        await library.installFile(await signed("@mewbaka/game", "1.0.0", key), recordReplace(true).prompts);
        const packagePath = await signed("@mewbaka/game", "2.0.0", key);
        // What the player will find on disk once the confirm dialog is answered: another game from
        // the same publisher, so the same key signs it.
        const other = await signed("@mewbaka/other", "1.0.0", key);
        const prompts = {
            confirmPublisher: unexpectedPublisherPrompt,
            confirmReplace: async () => {
                fs.copyFileSync(other, packagePath);
                return true;
            },
        };
        const result = await library.installFile(packagePath, prompts);
        expect(result).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        // The installed game is untouched, and no directory for the swapped-in game was recorded.
        expect(library.list().map(game => game.gameId)).toEqual(["@mewbaka/game"]);
        expect(library.get("@mewbaka/game")?.manifest.version).toBe("1.0.0");
    });

    it("refuses a same-key package whose manifest changes while the prompt was open", async () => {
        const key = generatePublisherKey();
        await library.installFile(await buildPackage("@mewbaka/game", "1.0.0", "Approved Game", "Mewbaka", undefined, key), recordReplace(true).prompts);
        const packagePath = await buildPackage("@mewbaka/game", "2.0.0", "Approved Game", "Mewbaka", undefined, key);
        const replacement = await buildPackage("@mewbaka/game", "2.0.0", "Swapped Game", "Mewbaka", undefined, key);
        const prompts = {
            confirmPublisher: unexpectedPublisherPrompt,
            confirmReplace: async () => {
                fs.copyFileSync(replacement, packagePath);
                return true;
            },
        };

        const result = await library.installFile(packagePath, prompts);
        expect(result).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        expect(library.get("@mewbaka/game")?.manifest).toMatchObject({ version: "1.0.0", title: "Approved Game" });
        expect(fs.readdirSync(paths.dataDir).filter(name => name.startsWith(".package-"))).toEqual([]);
    });

    it("refuses a same-key package whose content changes while the prompt was open", async () => {
        const key = generatePublisherKey();
        await library.installFile(await buildPackage("@mewbaka/game", "1.0.0", "Approved Game", "Mewbaka", undefined, key), recordReplace(true).prompts);
        const packagePath = await buildPackage("@mewbaka/game", "2.0.0", "Approved Game", "Mewbaka", undefined, key);
        const replacement = await buildPackage(
            "@mewbaka/game",
            "2.0.0",
            "Approved Game",
            "Mewbaka",
            undefined,
            key,
            { "renderer.js": "// tampered body" },
        );
        const prompts = {
            confirmPublisher: unexpectedPublisherPrompt,
            confirmReplace: async () => {
                fs.copyFileSync(replacement, packagePath);
                return true;
            },
        };

        const result = await library.installFile(packagePath, prompts);
        expect(result).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        expect(library.get("@mewbaka/game")?.manifest).toMatchObject({ version: "1.0.0", title: "Approved Game" });
        expect(fs.readFileSync(path.join(library.get("@mewbaka/game")!.installDir, "renderer.js"), "utf-8"))
            .toBe("// renderer");
        expect(fs.readdirSync(paths.dataDir).filter(name => name.startsWith(".package-"))).toEqual([]);
    });

    it("reads installs from before signing as unsigned", async () => {
        await library.installFile(await buildPackage("@mewbaka/game", "1.0.0", "My Game"), recordReplace(true).prompts);
        const currentPath = path.join(library.get("@mewbaka/game")!.gameDir, "current.json");
        const current = JSON.parse(await readFile(currentPath, "utf-8")) as Record<string, unknown>;
        delete current.signer;
        await writeFile(currentPath, JSON.stringify(current));
        expect(library.get("@mewbaka/game")?.current.signer).toBeNull();
    });
});

describe("current.json reads", () => {
    it("recovers a missing pointer from a complete extracted version", async () => {
        await library.installFile(
            await buildPackage("@mewbaka/game", "1.0.0", "My Game"),
            { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true },
        );
        const installed = library.get("@mewbaka/game")!;
        const currentPath = path.join(installed.gameDir, "current.json");
        await rm(currentPath);
        expect(library.get("@mewbaka/game")).toMatchObject({
            gameId: "@mewbaka/game",
            current: { version: "1.0.0" },
        });
        expect(JSON.parse(await readFile(currentPath, "utf-8"))).toMatchObject({
            gameId: "@mewbaka/game",
            version: "1.0.0",
        });
    });

    it("recovers a corrupt pointer and preserves it as a diagnostic backup", async () => {
        await library.installFile(
            await buildPackage("@mewbaka/game", "1.0.0", "My Game"),
            { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true },
        );
        const installed = library.get("@mewbaka/game")!;
        const currentPath = path.join(installed.gameDir, "current.json");
        await writeFile(currentPath, "{not-json");
        expect(library.get("@mewbaka/game")?.manifest.version).toBe("1.0.0");
        expect(JSON.parse(await readFile(currentPath, "utf-8"))).toMatchObject({ gameId: "@mewbaka/game" });
        const backups = fs.readdirSync(installed.gameDir).filter(name => name.startsWith("current.json.corrupt-"));
        expect(backups).toHaveLength(1);
        expect(await readFile(path.join(installed.gameDir, backups[0]!), "utf-8")).toBe("{not-json");
    });

    it("ignores a game directory whose manifest disagrees with current.json", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(packagePath, { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true });
        const installed = library.get("@mewbaka/game")!;
        const manifestPath = path.join(installed.installDir, "manifest.json");
        const manifest = JSON.parse(await readFile(manifestPath, "utf-8")) as Record<string, unknown>;
        manifest.gameId = "@mewbaka/other";
        await writeFile(manifestPath, JSON.stringify(manifest));
        expect(library.list()).toEqual([]);
    });
});

describe("package identity", () => {
    it("refuses a package whose manifest names another game than its index while the prompt was open", async () => {
        const key = generatePublisherKey();
        const first = { confirmPublisher: unexpectedPublisherPrompt, confirmReplace: async () => true };
        await library.installFile(await buildPackage("@mewbaka/game", "1.0.0", "My Game", "Mewbaka", undefined, key), first);
        const packagePath = await buildPackage("@mewbaka/game", "2.0.0", "My Game", "Mewbaka", undefined, key);
        // The same key signs it and its index still names the game that was read, but its manifest
        // belongs to another one: the key and identity checks alone would let it through.
        const other = await buildPackage("@mewbaka/other", "1.0.0", "My Game", "Mewbaka", undefined, key);
        await repointIndex(other, "@mewbaka/game", key);
        const prompts = {
            confirmPublisher: unexpectedPublisherPrompt,
            confirmReplace: async () => {
                fs.copyFileSync(other, packagePath);
                return true;
            },
        };
        const result = await library.installFile(packagePath, prompts);
        expect(result).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        expect(library.list().map(game => game.gameId)).toEqual(["@mewbaka/game"]);
        expect(library.get("@mewbaka/game")?.manifest.version).toBe("1.0.0");
    });
});

async function buildPackage(
    gameId: string,
    version: string,
    title: string,
    author = "Mewbaka",
    omitFile?: string,
    signingKey?: PublisherKey,
    fileOverrides: Record<string, string> = {},
): Promise<string> {
    const source = path.join(root, `source-${version}-${Date.now()}-${Math.random()}`);
    await mkdir(source, { recursive: true });
    await writeFile(
        path.join(source, "manifest.json"),
        JSON.stringify({
            schemaVersion: 1,
            gameId,
            title,
            author,
            version,
            hostApi: 1,
            capabilities: { quickStart: true },
            entry: "index.html",
        }),
    );
    const files: Record<string, string> = {
        "index.html": "<!doctype html><div id=\"root\"></div>",
        "pack.json": "{}",
        "renderer.js": "// renderer",
        "renderer.css": "/* renderer */",
        "player.js": "// fixture",
        ...fileOverrides,
    };
    for (const [name, contents] of Object.entries(files)) {
        if (name !== omitFile) {
            await writeFile(path.join(source, name), contents);
        }
    }
    const packagePath = `${source}.nlgame`;
    await writePlayerPackage({
        sourceDir: source,
        packagePath,
        createdAt: "2026-01-01T00:00:00.000Z",
        ...(signingKey ? { signingKey } : {}),
    });
    return packagePath;
}

/** Point a signed package's index at another game, re-signing it, and leave its manifest alone. */
async function repointIndex(packagePath: string, gameId: string, key: PublisherKey): Promise<void> {
    const bytes = await readFile(packagePath);
    const indexLength = bytes.readUInt32LE(bytes.byteLength - 4);
    const indexStart = bytes.byteLength - 4 - indexLength;
    const index = JSON.parse(
        bytes.subarray(indexStart, indexStart + indexLength).toString("utf-8"),
    ) as PlayerPackageIndex;
    const indexBytes = Buffer.from(encodePlayerPackageIndex(signPlayerPackageIndex({ ...index, gameId }, key)));
    const trailer = Buffer.alloc(4);
    trailer.writeUInt32LE(indexBytes.byteLength, 0);
    await writeFile(packagePath, Buffer.concat([bytes.subarray(0, indexStart), indexBytes, trailer]));
}
