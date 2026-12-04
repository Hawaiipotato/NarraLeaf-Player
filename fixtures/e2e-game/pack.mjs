// Packs the E2E game into the .nlgame variants the end-to-end checks install. Output is not
// committed. Run after `yarn build:packages`:
//
//   node fixtures/e2e-game/pack.mjs <out-dir>
//
// fixture.nlgame             @narraleaf/fixture, quick start: the game fixtures/saves/desktop.nlsave belongs to
// e2e-b.nlgame               @narraleaf/e2e-b, no quick start: a second origin for isolation checks
// e2e-b-signed-1.1.0.nlgame  e2e-b signed with key A
// e2e-b-signed-1.2.0.nlgame  e2e-b signed with key B: installing it over 1.1.0 must warn
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generatePublisherKey, writePlayerPackage } from "../../packages/package-format/dist/node.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] ?? "e2e-out");
fs.mkdirSync(out, { recursive: true });

const SOURCE_FILES = ["index.html", "frame.html", "player.js", "renderer.js", "renderer.css", "pack.json"];
const keyA = generatePublisherKey();
const keyB = generatePublisherKey();

async function pack(file, manifest, signingKey) {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), "nl-e2e-"));
    for (const name of SOURCE_FILES) {
        fs.copyFileSync(path.join(here, name), path.join(source, name));
    }
    fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify({ schemaVersion: 1, hostApi: 1, entry: "index.html", author: "NarraLeaf", ...manifest }, null, 2));
    await writePlayerPackage({ sourceDir: source, packagePath: path.join(out, file), ...(signingKey ? { signingKey } : {}) });
    fs.rmSync(source, { recursive: true, force: true });
    console.log(`${file}${signingKey ? `  signed ${signingKey.fingerprint}` : ""}`);
}

await pack("fixture.nlgame", { gameId: "@narraleaf/fixture", title: "Fixture Story", version: "1.0.0", capabilities: { quickStart: true }, accentColor: "#40a8c4" });
await pack("e2e-b.nlgame", { gameId: "@narraleaf/e2e-b", title: "Second Story", version: "1.0.0", capabilities: {}, accentColor: "#c46a40" });
await pack("e2e-b-signed-1.1.0.nlgame", { gameId: "@narraleaf/e2e-b", title: "Second Story", version: "1.1.0", capabilities: {}, accentColor: "#c46a40" }, keyA);
await pack("e2e-b-signed-1.2.0.nlgame", { gameId: "@narraleaf/e2e-b", title: "Second Story", version: "1.2.0", capabilities: {}, accentColor: "#c46a40" }, keyB);
