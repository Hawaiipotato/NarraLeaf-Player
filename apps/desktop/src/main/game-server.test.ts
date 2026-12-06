import http from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerGameManifest } from "@narraleaf/player-protocol";
import { GameContentServer } from "./game-server";
import { gameHostname, type InstalledGame } from "./library";

let root: string;
let server: GameContentServer;
let game: InstalledGame;

beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "nl-server-"));
    await mkdir(path.join(root, "assets"), { recursive: true });
    await writeFile(path.join(root, "index.html"), "<!doctype html><title>Game</title>");
    await writeFile(path.join(root, "assets", "hello.txt"), "hello world");
    await writeFile(path.join(root, "empty.txt"), "");
    const manifest: PlayerGameManifest = {
        schemaVersion: 1,
        gameId: "@mewbaka/game",
        title: "Game",
        author: "Mewbaka",
        version: "1.0.0",
        hostApi: 1,
        capabilities: { quickStart: true },
        entry: "index.html",
    };
    game = {
        gameId: manifest.gameId,
        gameDir: root,
        installDir: root,
        current: {
            schemaVersion: 1,
            gameId: manifest.gameId,
            version: "1.0.0",
            installId: "1.0.0-test",
            installedAt: "2026-01-01T00:00:00.000Z",
            packageName: "game.nlgame",
            signer: null,
            packageBytes: 0,
        },
        manifest,
    };
    server = new GameContentServer();
    await server.start();
    server.mount(game);
});

afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
});

describe("game content server", () => {
    it("serves a package from its own origin", async () => {
        const response = await request("/index.html", originHost());
        expect(response.status).toBe(200);
        expect(response.body).toContain("<!doctype html>");
        expect(response.headers["content-type"]).toContain("text/html");
        expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
        expect(server.urlFor(game)).toContain(`${gameHostname(game.gameId)}:`);
    });

    it("supports byte ranges for media seeking", async () => {
        const response = await request("/assets/hello.txt", originHost(), { Range: "bytes=0-4" });
        expect(response.status).toBe(206);
        expect(response.body).toBe("hello");
        expect(response.headers["content-range"]).toBe("bytes 0-4/11");
    });

    it("serves an empty file without opening a zero-length range", async () => {
        const response = await request("/empty.txt", originHost());
        expect(response.status).toBe(200);
        expect(response.body).toBe("");
    });

    it("refuses a suffix range on an empty file instead of reading past its end", async () => {
        const response = await request("/empty.txt", originHost(), { Range: "bytes=-1" });
        expect(response.status).toBe(416);
        expect(response.headers["content-range"]).toBe("bytes */0");
    });

    it("answers HEAD without a body", async () => {
        const response = await request("/assets/hello.txt", originHost(), {}, "HEAD");
        expect(response.status).toBe(200);
        expect(response.body).toBe("");
        expect(response.headers["content-length"]).toBe("11");
    });

    it("does not serve one game under another game's host", async () => {
        const response = await request("/index.html", `other.game.game.localhost:${server.port}`);
        expect(response.status).toBe(404);
    });

    it("refuses a path that escapes the install directory", async () => {
        const response = await request("/%2e%2e%2fsecret.txt", originHost());
        expect(response.status).toBe(403);
    });

    it("rejects methods other than GET and HEAD", async () => {
        const response = await request("/index.html", originHost(), {}, "POST");
        expect(response.status).toBe(405);
    });
});

function originHost(): string {
    return `${gameHostname(game.gameId)}:${server.port}`;
}

function request(
    requestPath: string,
    host: string,
    headers: Record<string, string> = {},
    method = "GET",
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: "127.0.0.1",
                port: server.port,
                path: requestPath,
                method,
                headers: { Host: host, ...headers },
            },
            response => {
                const chunks: Buffer[] = [];
                response.on("data", chunk => chunks.push(chunk as Buffer));
                response.on("end", () => resolve({
                    status: response.statusCode ?? 0,
                    headers: response.headers,
                    body: Buffer.concat(chunks).toString("utf-8"),
                }));
            },
        );
        req.on("error", reject);
        req.end();
    });
}
