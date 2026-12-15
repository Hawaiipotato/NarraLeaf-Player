import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BOOTH_SETTINGS } from "@narraleaf/player-launcher-protocol";
import { mergeBoothSettings, normalizeBoothSettings } from "./booth-settings";
import { SettingsStore } from "./state";

let dir: string;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nlplayer-booth-settings-"));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("normalizeBoothSettings", () => {
    it("uses the defaults for a missing or damaged document", () => {
        expect(normalizeBoothSettings(null)).toEqual(DEFAULT_BOOTH_SETTINGS);
        expect(normalizeBoothSettings({ idleTimeoutSeconds: "five", audio: 7 }))
            .toEqual(DEFAULT_BOOTH_SETTINGS);
    });

    it("keeps valid fields and falls back per field", () => {
        const settings = normalizeBoothSettings({
            idleTimeoutSeconds: 0,
            warningSeconds: 60,
            clearSaves: false,
            clearProgress: true,
            keepScreenAwake: false,
            restartOnCrash: false,
            audio: { muteUntilInput: true, alwaysMuted: true },
        });
        expect(settings).toEqual({
            idleTimeoutSeconds: 0,
            warningSeconds: 60,
            queue: [],
            clearSaves: false,
            clearProgress: true,
            keepScreenAwake: false,
            restartOnCrash: false,
            audio: { muteUntilInput: true, muteAfterReset: true, alwaysMuted: true },
        });
    });

    it("refuses an idle timeout below the minimum unless it is off", () => {
        expect(normalizeBoothSettings({ idleTimeoutSeconds: 29 }).idleTimeoutSeconds).toBe(300);
        expect(normalizeBoothSettings({ idleTimeoutSeconds: 30 }).idleTimeoutSeconds).toBe(30);
    });

    it("keeps a valid rotation queue and repairs a broken one", () => {
        expect(normalizeBoothSettings({ queue: ["@a/b", "@c/d"] }).queue).toEqual(["@a/b", "@c/d"]);
        // Duplicates collapse; a malformed entry drops the whole list back to an empty queue.
        expect(normalizeBoothSettings({ queue: ["@a/b", "@a/b"] }).queue).toEqual(["@a/b"]);
        expect(normalizeBoothSettings({ queue: ["not-a-game"] }).queue).toEqual([]);
        expect(normalizeBoothSettings({ queue: "all" }).queue).toEqual([]);
    });
});

describe("mergeBoothSettings", () => {
    it("merges a valid patch and leaves the rest alone", () => {
        const merged = mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, {
            idleTimeoutSeconds: 600,
            audio: { alwaysMuted: true },
        });
        expect(merged?.idleTimeoutSeconds).toBe(600);
        expect(merged?.audio).toEqual({ ...DEFAULT_BOOTH_SETTINGS.audio, alwaysMuted: true });
        expect(merged?.warningSeconds).toBe(DEFAULT_BOOTH_SETTINGS.warningSeconds);
    });

    it("accepts 0 as idle reset off", () => {
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { idleTimeoutSeconds: 0 })?.idleTimeoutSeconds)
            .toBe(0);
    });

    it("accepts a valid queue and refuses a malformed one", () => {
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { queue: ["@a/b", "@c/d"] })?.queue)
            .toEqual(["@a/b", "@c/d"]);
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { queue: [42] })).toBeNull();
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { queue: "all" })).toBeNull();
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { queue: Array.from({ length: 33 }, () => "@a/b") }))
            .toBeNull();
    });

    it("refuses a patch with a malformed field", () => {
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { idleTimeoutSeconds: -1 })).toBeNull();
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { idleTimeoutSeconds: 3601 })).toBeNull();
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { warningSeconds: 1 })).toBeNull();
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { clearSaves: "yes" })).toBeNull();
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { audio: { muteUntilInput: 1 } })).toBeNull();
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, { audio: "quiet" })).toBeNull();
        expect(mergeBoothSettings(DEFAULT_BOOTH_SETTINGS, null)).toBeNull();
    });
});

describe("SettingsStore booth settings", () => {
    it("stores booth settings and the password separately from the page settings", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        expect(store.getBoothSettings()).toEqual(DEFAULT_BOOTH_SETTINGS);
        expect(store.hasBoothPin()).toBe(false);

        store.setBoothSettings({ ...DEFAULT_BOOTH_SETTINGS, idleTimeoutSeconds: 60 });
        store.setBoothPin("1234");
        store.update({ theme: "dark" });

        const reopened = new SettingsStore(file);
        expect(reopened.getBoothSettings().idleTimeoutSeconds).toBe(60);
        expect(reopened.hasBoothPin()).toBe(true);
        expect(reopened.verifyBoothPin("1234")).toBe(true);
        expect(reopened.verifyBoothPin("4321")).toBe(false);
        expect(reopened.get()).not.toHaveProperty("booth");
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).not.toHaveProperty("pin");
    });

    it("forgets the password when it is removed", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.setBoothPin("hunter2!");
        store.setBoothPin(null);
        const reopened = new SettingsStore(file);
        expect(reopened.hasBoothPin()).toBe(false);
        expect(reopened.verifyBoothPin("hunter2!")).toBe(false);
    });

    it("ignores a malformed stored password record", () => {
        const file = path.join(dir, "settings.json");
        fs.writeFileSync(file, JSON.stringify({ boothPin: { salt: "xyz", hash: "abc" } }));
        const store = new SettingsStore(file);
        expect(store.hasBoothPin()).toBe(false);
    });
});
