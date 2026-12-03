import fs from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writePlayerPackage } from "@narraleaf/player-format/node";
import type { PlayerPaths } from "./paths";
import {
    GameLibrary,
    gameHostname,
    gameIdFromHostname,
    gameStorageKey,
} from "./library";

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
        const first = await library.installFile(packagePath, { confirmReplace });
        expect(first).toMatchObject({ ok: true, action: "installed" });
        expect(library.list()).toHaveLength(1);

        const second = await library.installFile(packagePath, { confirmReplace });
        expect(second).toMatchObject({ ok: true, action: "reinstalled" });
        expect(confirmReplace).toHaveBeenCalledTimes(1);
        const installed = library.get("@mewbaka/game");
        expect(installed?.manifest.title).toBe("My Game");
        expect(installed && fs.existsSync(path.join(installed.installDir, "index.html"))).toBe(true);
    });

    it("keeps the installed version when replacement is declined", async () => {
        const firstPath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(firstPath, { confirmReplace: async () => true });
        const before = library.get("@mewbaka/game");
        const nextPath = await buildPackage("@mewbaka/game", "2.0.0", "My Game");
        const result = await library.installFile(nextPath, { confirmReplace: async () => false });
        expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
        expect(library.get("@mewbaka/game")?.current.installId).toBe(before?.current.installId);
    });

    it("marks a different author as a conflict", async () => {
        const firstPath = await buildPackage("@mewbaka/game", "1.0.0", "My Game", "Author A");
        await library.installFile(firstPath, { confirmReplace: async () => true });
        let conflict = false;
        const secondPath = await buildPackage("@mewbaka/game", "2.0.0", "My Game", "Author B");
        const result = await library.installFile(secondPath, {
            confirmReplace: async input => {
                conflict = input.conflict;
                return true;
            },
        });
        expect(result).toMatchObject({ ok: true, action: "updated" });
        expect(conflict).toBe(true);
    });

    it("removes every old version directory on cleanup", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(packagePath, { confirmReplace: async () => true });
        await library.installFile(packagePath, { confirmReplace: async () => true });
        const installed = library.get("@mewbaka/game");
        const versionsDir = path.join(installed!.gameDir, "versions");
        expect(fs.readdirSync(versionsDir)).toHaveLength(2);
        library.cleanupOldVersions();
        expect(fs.readdirSync(versionsDir)).toEqual([installed!.current.installId]);
    });

    it("refuses a package that lacks a runtime file", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game", "Mewbaka", "renderer.css");
        const result = await library.installFile(packagePath, { confirmReplace: async () => true });
        expect(result).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
        expect(library.list()).toEqual([]);
    });

    it("removes a game and reports whether it existed", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(packagePath, { confirmReplace: async () => true });
        expect(library.remove("@mewbaka/game")).toBe(true);
        expect(library.get("@mewbaka/game")).toBeNull();
        expect(library.remove("@mewbaka/game")).toBe(false);
    });
});

describe("current.json reads", () => {
    it("ignores a game directory whose manifest disagrees with current.json", async () => {
        const packagePath = await buildPackage("@mewbaka/game", "1.0.0", "My Game");
        await library.installFile(packagePath, { confirmReplace: async () => true });
        const installed = library.get("@mewbaka/game")!;
        const manifestPath = path.join(installed.installDir, "manifest.json");
        const manifest = JSON.parse(await readFile(manifestPath, "utf-8")) as Record<string, unknown>;
        manifest.gameId = "@mewbaka/other";
        await writeFile(manifestPath, JSON.stringify(manifest));
        expect(library.list()).toEqual([]);
    });
});

async function buildPackage(
    gameId: string,
    version: string,
    title: string,
    author = "Mewbaka",
    omitFile?: string,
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
    };
    for (const [name, contents] of Object.entries(files)) {
        if (name !== omitFile) {
            await writeFile(path.join(source, name), contents);
        }
    }
    const packagePath = `${source}.nlgame`;
    await writePlayerPackage({ sourceDir: source, packagePath, createdAt: "2026-01-01T00:00:00.000Z" });
    return packagePath;
}
