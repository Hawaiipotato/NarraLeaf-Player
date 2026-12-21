#!/usr/bin/env node
// Rebuild native dependencies explicitly for the packaged Electron ABI.
//
// electron-builder's install-app-deps can treat a prebuilt Node-ABI binary as
// "already built" and skip it. Always force the rebuild from source so the
// packaged app cannot inherit the Node ABI used by Vitest.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const appDir = fileURLToPath(new URL("..", import.meta.url));
const electronVersion = require("electron/package.json").version;
const cli = path.join(path.dirname(require.resolve("@electron/rebuild")), "cli.js");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(process.execPath, [
    cli,
    "--force",
    "--build-from-source",
    "--version", electronVersion,
    "--arch", process.arch,
    "--module-dir", appDir,
    "--which-module", "better-sqlite3",
], { stdio: "inherit", env });

if (result.error) {
    console.error(result.error);
    process.exit(1);
}
process.exit(result.status ?? 1);
