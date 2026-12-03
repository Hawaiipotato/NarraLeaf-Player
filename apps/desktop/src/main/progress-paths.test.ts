import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveProgressDirectory } from "./progress-paths";

describe("progress directory", () => {
    it("uses roaming app data on Windows and Application Support on macOS", () => {
        expect(resolveProgressDirectory({
            platform: "win32",
            appDataDir: "C:\\Users\\player\\AppData\\Roaming",
            homeDir: "C:\\Users\\player",
        })).toBe(path.join("C:\\Users\\player\\AppData\\Roaming", "NarraLeaf", "progress"));
        expect(resolveProgressDirectory({
            platform: "darwin",
            appDataDir: "/Users/player/Library/Application Support",
            homeDir: "/Users/player",
        })).toBe(path.join("/Users/player/Library/Application Support", "NarraLeaf", "progress"));
    });

    it("uses XDG_DATA_HOME on Linux, ignoring a relative value", () => {
        expect(resolveProgressDirectory({
            platform: "linux",
            appDataDir: "/home/player/.config",
            homeDir: "/home/player",
            xdgDataHome: "/data/player",
        })).toBe(path.join("/data/player", "NarraLeaf", "progress"));

        expect(resolveProgressDirectory({
            platform: "linux",
            appDataDir: "/home/player/.config",
            homeDir: "/home/player",
            xdgDataHome: "relative/data",
        })).toBe(path.join("/home/player", ".local", "share", "NarraLeaf", "progress"));

        expect(resolveProgressDirectory({
            platform: "linux",
            appDataDir: "/home/player/.config",
            homeDir: "/home/player",
        })).toBe(path.join("/home/player", ".local", "share", "NarraLeaf", "progress"));
    });
});
