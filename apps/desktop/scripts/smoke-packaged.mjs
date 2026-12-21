// Checks an unpacked electron-builder output before it can be published:
// 1. the packaged Electron binary loads the bundled native SQLite module;
// 2. the real packaged application starts, creates the launcher renderer and exposes
//    its mounted UI through Chromium's DevTools protocol.
//
// Usage: node scripts/smoke-packaged.mjs [releaseDir]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const here = path.dirname(fileURLToPath(import.meta.url));
const releaseDir = path.resolve(process.argv[2] ?? path.join(here, "..", "release"));
const productName = "NarraLeaf Player";

function findPackagedApp() {
    const entries = fs.existsSync(releaseDir) ? fs.readdirSync(releaseDir) : [];
    for (const entry of entries) {
        const dir = path.join(releaseDir, entry);
        if (process.platform === "darwin" && entry.startsWith("mac")) {
            const app = path.join(dir, `${productName}.app`);
            if (fs.existsSync(app)) {
                return {
                    binary: path.join(app, "Contents", "MacOS", productName),
                    resources: path.join(app, "Contents", "Resources"),
                };
            }
        }
        if (process.platform === "win32" && entry.startsWith("win") && entry.endsWith("unpacked")) {
            return { binary: path.join(dir, `${productName}.exe`), resources: path.join(dir, "resources") };
        }
        if (process.platform === "linux" && entry.startsWith("linux-unpacked")) {
            return { binary: path.join(dir, productName.toLowerCase().replaceAll(" ", "-")), resources: path.join(dir, "resources") };
        }
    }
    return null;
}

function runAsNode(app) {
    const sqlitePath = path.join(app.resources, "app.asar.unpacked", "node_modules", "better-sqlite3");
    const script = `
const Database = require(${JSON.stringify(sqlitePath)});
const db = new Database(":memory:");
const row = db.prepare("select sqlite_version() as version, 1 + 1 as two").get();
db.close();
if (row.two !== 2) { throw new Error("unexpected query result"); }
console.log("better-sqlite3 ok, SQLite " + row.version + ", Electron " + process.versions.electron + ", " + process.arch);
`;
    const result = spawnSync(app.binary, ["-e", script], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        encoding: "utf8",
        timeout: 60_000,
    });
    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`native smoke exited with status ${result.status}`);
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            server.close(error => error ? reject(error) : resolve(port));
        });
    });
}

async function waitForPage(port, child, output, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`packaged app exited before the launcher loaded (status ${child.exitCode})\n${output()}`);
        }
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/list`);
            if (response.ok) {
                const targets = await response.json();
                const page = Array.isArray(targets)
                    ? targets.find(target => target.type === "page" && typeof target.webSocketDebuggerUrl === "string")
                    : null;
                if (page) return page;
            }
        } catch {
            // The debugging endpoint is not up yet; keep polling until the deadline.
        }
        await delay(250);
    }
    throw new Error(`packaged app did not expose a launcher page within ${timeoutMs}ms\n${output()}`);
}

function evaluate(webSocketUrl, expression, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(webSocketUrl);
        const timer = setTimeout(() => {
            socket.close();
            reject(new Error(`DevTools evaluation timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        const finish = (action, value) => {
            clearTimeout(timer);
            socket.close();
            action(value);
        };
        socket.addEventListener("open", () => {
            socket.send(JSON.stringify({
                id: 1,
                method: "Runtime.evaluate",
                params: { expression, returnByValue: true, awaitPromise: true },
            }));
        });
        socket.addEventListener("message", event => {
            let message;
            try {
                message = JSON.parse(String(event.data));
            } catch {
                return;
            }
            if (message.id !== 1) return;
            if (message.error) {
                finish(reject, new Error(`DevTools error: ${message.error.message ?? JSON.stringify(message.error)}`));
            } else if (message.result?.exceptionDetails) {
                finish(reject, new Error(`Renderer evaluation failed: ${message.result.exceptionDetails.text ?? "unknown error"}`));
            } else {
                finish(resolve, message.result?.result?.value);
            }
        });
        socket.addEventListener("error", () => finish(reject, new Error("DevTools WebSocket connection failed")));
    });
}

async function smokeLaunch(app) {
    const port = await freePort();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "narraleaf-player-smoke-"));
    let stdout = "";
    let stderr = "";
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(app.binary, [
        "--data-dir", dataDir,
        `--remote-debugging-port=${port}`,
        "--disable-gpu",
    ], { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    const output = () => `${stdout}${stderr}`.trim().slice(-4_000);

    try {
        const page = await waitForPage(port, child, output);
        let state = null;
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
            if (child.exitCode !== null) {
                throw new Error(`packaged app exited while rendering the launcher (status ${child.exitCode})\n${output()}`);
            }
            try {
                const value = await evaluate(page.webSocketDebuggerUrl, `JSON.stringify({
                    title: document.title,
                    rootChildren: document.querySelector("#root")?.childElementCount ?? 0,
                    buttons: document.querySelectorAll("button").length,
                    bodyText: (document.body?.innerText ?? "").slice(0, 200),
                })`);
                state = JSON.parse(value ?? "null");
                if (state?.rootChildren > 0 && state?.buttons > 0) break;
            } catch {
                // The page target can exist briefly before React mounts.
            }
            await delay(250);
        }
        if (!state || state.rootChildren < 1 || state.buttons < 1) {
            throw new Error(`packaged launcher did not render interactive UI: ${JSON.stringify(state)}\n${output()}`);
        }
        console.log(`packaged launcher ok: ${state.title || "untitled"} | root children ${state.rootChildren} | buttons ${state.buttons}`);
    } finally {
        if (child.exitCode === null) child.kill();
        if (child.exitCode === null) {
            await Promise.race([
                new Promise(resolve => child.once("exit", resolve)),
                delay(5_000),
            ]);
        }
        if (child.exitCode === null) {
            child.kill("SIGKILL");
            await Promise.race([
                new Promise(resolve => child.once("exit", resolve)),
                delay(1_000),
            ]);
        }
        try {
            fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
        } catch (error) {
            // Chromium helper processes can retain files briefly on Windows after the main process exits.
            // The smoke assertion already passed; leave the temporary directory for the OS/runner to clean.
            console.warn(`smoke data directory retained: ${dataDir}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

const app = findPackagedApp();
if (!app || !fs.existsSync(app.binary)) {
    console.error(`No unpacked ${process.platform} build found under ${releaseDir}`);
    process.exit(1);
}

try {
    runAsNode(app);
    await smokeLaunch(app);
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
