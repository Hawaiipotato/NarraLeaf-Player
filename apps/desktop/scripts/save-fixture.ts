// Writes and reads `.nlsave` files with the desktop's own SaveStore, so the other platforms' readers
// are tested against bytes this implementation actually produces.
//
//   node scripts/save-fixture.mjs write <file>    write the shared cross-platform fixture
//   node scripts/save-fixture.mjs read <file> <gameId>    print what the desktop reads from a file
//
// Run through scripts/save-fixture.mjs, which bundles this file and starts it with Electron's
// Node (better-sqlite3 is built against Electron's ABI after `rebuild:native`).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SaveStore, validateSaveFile } from "../src/main/save-store";

export const FIXTURE_GAME_ID = "@narraleaf/fixture";

// A 1x1 transparent PNG.
const CAPTURE =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function write(target: string): void {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nlsave-fixture-"));
    const store = new SaveStore(FIXTURE_GAME_ID, path.join(scratch, "fixture.nlsave"), path.join(scratch, "backups"), "fixture").open();
    store.write({
        id: "slot-1",
        savedGame: { meta: { lastSentence: "桜の下で、また会おう。", lastSpeaker: "Mio" }, state: { chapter: 2, flags: [true, false] } },
        capture: CAPTURE,
        metadata: { note: "user metadata survives" },
        compatibility: { protocol: 1, storyId: "story-1", storyHash: "abc123", gameVersion: "1.0.0" },
        playtimeSeconds: 754.5,
    });
    store.write({
        id: "@autosave.0",
        savedGame: { meta: { lastSentence: "Autosaved line" }, state: { chapter: 3 } },
        capture: undefined,
        metadata: undefined,
        compatibility: undefined,
        playtimeSeconds: 900,
    });
    store.setPersistence("volume", 0.8);
    store.setPersistence("seen", { endings: ["a", "b"] });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    store.exportTo(path.resolve(target));
    store.close();
    fs.rmSync(scratch, { recursive: true, force: true });
    console.log(`wrote ${target}`);
}

function read(file: string, gameId: string): void {
    const summary = validateSaveFile(file, gameId);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nlsave-read-"));
    const copy = path.join(scratch, "copy.nlsave");
    fs.copyFileSync(file, copy);
    const store = new SaveStore(gameId, copy, path.join(scratch, "backups"), "fixture-reader").open();
    const headers = store.listHeaders();
    const records = Object.fromEntries(headers.map(header => [header.id, store.read(header.id)]));
    const output = { summary, headers, records, persistence: store.getAllPersistence() };
    store.close();
    fs.rmSync(scratch, { recursive: true, force: true });
    console.log(JSON.stringify(output, null, 2));
}

const [command, file, gameId] = process.argv.slice(2);
if (command === "write" && file) {
    write(file);
} else if (command === "read" && file) {
    read(file, gameId ?? FIXTURE_GAME_ID);
} else {
    console.error("usage: save-fixture write <file> | read <file> [gameId]");
    process.exit(2);
}
