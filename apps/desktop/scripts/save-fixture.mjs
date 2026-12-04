// Bundles save-fixture.ts and runs it with Electron's Node. See save-fixture.ts for usage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "save-fixture-"));
const outfile = path.join(outDir, "save-fixture.cjs");

await build({
    entryPoints: [path.join(here, "save-fixture.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["better-sqlite3", "electron"],
    nodePaths: [path.join(here, "..", "node_modules"), path.join(here, "..", "..", "..", "node_modules")],
    logLevel: "warning",
});

const electron = require("electron");
const result = spawnSync(electron, [outfile, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        NODE_PATH: [path.join(here, "..", "node_modules"), path.join(here, "..", "..", "..", "node_modules")].join(path.delimiter),
    },
    cwd: process.cwd(),
});
fs.rmSync(outDir, { recursive: true, force: true });
process.exit(result.status ?? 1);
