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

describe("SettingsStore save directory", () => {
    it("persists a chosen directory without exposing it as a page setting", () => {
        const file = path.join(dir, "settings.json");
        const chosen = path.join(dir, "Synced Saves");
        const store = new SettingsStore(file);
        expect(store.getSavesDirectory()).toBeNull();
        store.setSavesDirectory(chosen);
        store.update({ theme: "dark" });
        const reopened = new SettingsStore(file);
        expect(reopened.getSavesDirectory()).toBe(chosen);
        expect(reopened.get()).not.toHaveProperty("savesDirectory");
        reopened.setSavesDirectory(null);
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).not.toHaveProperty("savesDirectory");
    });

    it.each([
        ["relative", "saves"],
        ["non-string", 42],
    ])("preserves a settings file with a %s saves directory and reports recovery", (_label, value) => {
        const file = path.join(dir, "settings.json");
        const original = JSON.stringify({ theme: "dark", savesDirectory: value }, null, 2);
        fs.writeFileSync(file, original);
        const store = new SettingsStore(file);
        const recovery = store.getRecovery();
        expect(store.getSavesDirectory()).toBeNull();
        expect(recovery).toMatchObject({ recoveredSavesDirectory: null });
        expect(fs.readFileSync(recovery!.backupPath, "utf-8")).toBe(original);
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({ theme: "dark" });
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).not.toHaveProperty("savesDirectory");
    });
});

describe("SettingsStore recovery", () => {
    it("keeps a corrupt backup and recovers a readable custom save directory", () => {
        const file = path.join(dir, "launcher-settings.json");
        const chosen = path.join(dir, "Synced Saves");
        const original = `{"defaultLaunchMode":"quickStart","theme":"dark","liveTiles":false,"savesDirectory":${JSON.stringify(chosen)},"booth":`;
        fs.writeFileSync(file, original);

        const store = new SettingsStore(file);
        const recovery = store.getRecovery();
        expect(recovery).not.toBeNull();
        expect(recovery?.recoveredSavesDirectory).toBe(chosen);
        expect(store.getSavesDirectory()).toBe(chosen);
        expect(fs.readFileSync(recovery!.backupPath, "utf-8")).toBe(original);
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({ savesDirectory: chosen });

        const reopened = new SettingsStore(file);
        expect(reopened.getRecovery()).toBeNull();
        expect(reopened.getSavesDirectory()).toBe(chosen);
    });

    it("keeps an unrecoverable corrupt settings backup and reports the recovery once", () => {
        const file = path.join(dir, "launcher-settings.json");
        const original = "{ not valid json";
        fs.writeFileSync(file, original);

        const store = new SettingsStore(file);
        const recovery = store.getRecovery();
        expect(recovery?.recoveredSavesDirectory).toBeNull();
        expect(fs.readFileSync(recovery!.backupPath, "utf-8")).toBe(original);
        expect(store.get()).toMatchObject({ defaultLaunchMode: "start", theme: "system", liveTiles: true });

        store.update({ theme: "dark" });
        expect(fs.readFileSync(recovery!.backupPath, "utf-8")).toBe(original);
        expect(fs.readdirSync(dir).filter(name => name.includes(".corrupt-"))).toHaveLength(1);
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({ theme: "dark" });
        expect(new SettingsStore(file).getRecovery()).toBeNull();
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
