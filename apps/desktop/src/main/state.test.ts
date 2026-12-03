import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LibraryStateStore, SettingsStore } from "./state";

let dir: string;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nlplayer-state-"));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("SettingsStore", () => {
    it("turns live tiles on by default and keeps an explicit choice", () => {
        const file = path.join(dir, "settings.json");
        expect(new SettingsStore(file).get().liveTiles).toBe(true);
        new SettingsStore(file).update({ liveTiles: false });
        expect(new SettingsStore(file).get()).toEqual({ defaultLaunchMode: "start", theme: "system", liveTiles: false });
    });

    it("falls back to the default for a malformed value", () => {
        const file = path.join(dir, "settings.json");
        fs.writeFileSync(file, JSON.stringify({ liveTiles: "yes", theme: "dark" }));
        expect(new SettingsStore(file).get()).toMatchObject({ liveTiles: true, theme: "dark" });
    });
});

describe("LibraryStateStore layout", () => {
    it("starts without a stored layout", () => {
        expect(new LibraryStateStore(path.join(dir, "library.json")).getLayout()).toBeNull();
    });

    it("stores the layout next to per-game state and reads it back", () => {
        const file = path.join(dir, "library.json");
        const store = new LibraryStateStore(file);
        store.recordLaunch("@x/1", "2026-12-03T00:00:00.000Z");
        const layout = { groups: [{ id: "a", name: "Playing", tiles: [{ gameId: "@x/1", size: "wide" as const }] }] };
        store.setLayout(layout);
        const reopened = new LibraryStateStore(file);
        expect(reopened.getLayout()).toEqual(layout);
        expect(reopened.get("@x/1").launchCount).toBe(1);
    });

    it("keeps the layout when the games map is damaged", () => {
        const file = path.join(dir, "library.json");
        const layout = { groups: [{ id: "a", name: "", tiles: [{ gameId: "@x/1", size: "small" }] }] };
        fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, games: "broken", layout }));
        expect(new LibraryStateStore(file).getLayout()).toEqual(layout);
    });
});
