import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { gameHostname, gameIdFromHostname, type InstalledGame } from "./library";

/**
 * Serves each installed game from its own origin.
 *
 * `http://<publisher>.<game>.game.localhost:<port>/` gives every game a distinct origin without a
 * certificate: `.localhost` resolves to loopback by rule, and the launcher UI never shares an origin
 * with game code. The server binds to 127.0.0.1 on an ephemeral port; the `Host` header selects the
 * game, so a page cannot name a game it was not served as.
 */

type Mount = {
    gameId: string;
    root: string;
};

const MIME_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
};

/** Loose enough for a Studio web build, tight enough to keep remote script out of the page. */
const GAME_CSP = [
    "default-src 'self' data: blob:",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' data: blob: http: https:",
    "worker-src 'self' blob:",
].join("; ");

export class GameContentServer {
    private readonly mounts = new Map<string, Mount>();
    private server: http.Server | null = null;
    private boundPort = 0;

    async start(): Promise<void> {
        if (this.server) {
            return;
        }
        const server = http.createServer((request, response) => {
            this.handle(request, response);
        });
        server.keepAliveTimeout = 5_000;
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
                server.off("error", reject);
                resolve();
            });
        });
        this.server = server;
        this.boundPort = (server.address() as AddressInfo).port;
    }

    get port(): number {
        return this.boundPort;
    }

    mount(game: InstalledGame): void {
        this.mounts.set(gameHostname(game.gameId), {
            gameId: game.gameId,
            root: path.resolve(game.installDir),
        });
    }

    unmount(gameId: string): void {
        this.mounts.delete(gameHostname(gameId));
    }

    isMounted(gameId: string): boolean {
        return this.mounts.has(gameHostname(gameId));
    }

    urlFor(game: InstalledGame): string {
        if (!this.server) {
            throw new Error("The game content server has not started");
        }
        const entry = game.manifest.entry.split("/").map(encodeURIComponent).join("/");
        return `http://${gameHostname(game.gameId)}:${this.boundPort}/${entry}`;
    }

    originFor(gameId: string): string {
        return `http://${gameHostname(gameId)}:${this.boundPort}`;
    }

    async close(): Promise<void> {
        const server = this.server;
        this.server = null;
        if (!server) {
            return;
        }
        await new Promise<void>(resolve => server.close(() => resolve()));
    }

    private handle(request: http.IncomingMessage, response: http.ServerResponse): void {
        try {
            if (request.method !== "GET" && request.method !== "HEAD") {
                respondText(response, 405, "Method Not Allowed");
                return;
            }
            const mount = this.resolveMount(request.headers.host);
            if (!mount) {
                respondText(response, 404, "Unknown game");
                return;
            }
            const rawUrl = request.url ?? "/";
            let pathname: string;
            try {
                pathname = decodeURIComponent(new URL(rawUrl, "http://localhost").pathname);
            } catch {
                respondText(response, 400, "Bad Request");
                return;
            }
            if (pathname === "/") {
                respondText(response, 404, "Not Found");
                return;
            }
            const target = safeJoin(mount.root, pathname);
            if (!target) {
                respondText(response, 403, "Forbidden");
                return;
            }
            let stat: fs.Stats;
            try {
                stat = fs.statSync(target);
            } catch {
                respondText(response, 404, "Not Found");
                return;
            }
            if (!stat.isFile()) {
                respondText(response, 404, "Not Found");
                return;
            }
            const extension = path.extname(target).toLowerCase();
            const contentType = MIME_TYPES[extension] ?? "application/octet-stream";
            const isHtml = extension === ".html" || extension === ".htm";
            const baseHeaders: Record<string, string> = {
                "Content-Type": contentType,
                "Accept-Ranges": "bytes",
                "Cache-Control": "no-cache",
                "X-Content-Type-Options": "nosniff",
                ...(isHtml ? { "Content-Security-Policy": GAME_CSP } : {}),
            };
            const range = parseRange(request.headers.range, stat.size);
            if (range === "invalid") {
                response.writeHead(416, {
                    ...baseHeaders,
                    "Content-Range": `bytes */${stat.size}`,
                });
                response.end();
                return;
            }
            if (range) {
                const { start, end } = range;
                response.writeHead(206, {
                    ...baseHeaders,
                    "Content-Length": String(end - start + 1),
                    "Content-Range": `bytes ${start}-${end}/${stat.size}`,
                });
                if (request.method === "HEAD") {
                    response.end();
                    return;
                }
                pipeFile(target, start, end, response);
                return;
            }
            response.writeHead(200, {
                ...baseHeaders,
                "Content-Length": String(stat.size),
            });
            if (request.method === "HEAD" || stat.size === 0) {
                response.end();
                return;
            }
            pipeFile(target, 0, stat.size - 1, response);
        } catch {
            if (!response.headersSent) {
                respondText(response, 500, "Internal Server Error");
            } else {
                response.destroy();
            }
        }
    }

    private resolveMount(hostHeader: string | undefined): Mount | null {
        if (!hostHeader) {
            return null;
        }
        const hostname = hostHeader.split(":")[0]?.toLowerCase() ?? "";
        if (gameIdFromHostname(hostname) === null) {
            return null;
        }
        return this.mounts.get(hostname) ?? null;
    }
}

function safeJoin(root: string, pathname: string): string | null {
    const relative = pathname.replace(/^\/+/, "");
    if (!relative || relative.includes("\0") || relative.includes("\\")) {
        return null;
    }
    const target = path.resolve(root, relative);
    return target.startsWith(`${root}${path.sep}`) ? target : null;
}

function pipeFile(
    filePath: string,
    start: number,
    end: number,
    response: http.ServerResponse,
): void {
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on("error", () => response.destroy());
    response.on("close", () => stream.destroy());
    stream.pipe(response);
}

function parseRange(value: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
    if (!value) {
        return null;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
    if (!match) {
        return "invalid";
    }
    const [, rawStart, rawEnd] = match;
    if (!rawStart && !rawEnd) {
        return "invalid";
    }
    if (!rawStart) {
        const suffixLength = Number(rawEnd);
        // A suffix range on an empty file has no byte to name: `size - 1` is -1, which is not a
        // position `createReadStream` accepts. Answer 416 like the Android host does.
        if (!Number.isFinite(suffixLength) || suffixLength <= 0 || size === 0) {
            return "invalid";
        }
        return { start: Math.max(0, size - suffixLength), end: size - 1 };
    }
    const start = Number(rawStart);
    const end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        return "invalid";
    }
    return { start, end: Math.min(end, size - 1) };
}

function respondText(response: http.ServerResponse, status: number, message: string): void {
    response.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    });
    response.end(message);
}
