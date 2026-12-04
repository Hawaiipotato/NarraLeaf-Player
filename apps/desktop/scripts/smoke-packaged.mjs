// Checks an unpacked electron-builder output: the packaged Electron binary must load the bundled
// better-sqlite3 and run a query. A native module built for the wrong ABI or architecture fails here
// instead of on a player's first launch.
//
// Usage: node scripts/smoke-packaged.mjs [releaseDir]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
    }
    return null;
}

const app = findPackagedApp();
if (!app || !fs.existsSync(app.binary)) {
    console.error(`No unpacked ${process.platform} build found under ${releaseDir}`);
    process.exit(1);
}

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
if (result.error) {
    console.error(result.error);
    process.exit(1);
}
process.exit(result.status ?? 1);
