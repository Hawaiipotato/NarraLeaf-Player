import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronApp = vi.hoisted(() => ({
    getPath: vi.fn(),
    setPath: vi.fn(),
}));

vi.mock("electron", () => ({ app: electronApp }));

import { DEFAULT_PLAYER_CLI_OPTIONS, type PlayerCliOptions } from "./cli-options";
import {
    PLAYER_DATA_MARKER,
    configurePlayerCli,
    configurePlayerElectronPaths,
    getPlayerPaths,
} from "./paths";

let root: string;
let defaultUserData: string;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nlplayer-paths-"));
    defaultUserData = path.join(root, "default-user-data");
    fs.mkdirSync(defaultUserData, { recursive: true });
    electronApp.getPath.mockReset();
    electronApp.setPath.mockReset();
    electronApp.getPath.mockImplementation((name: string) => {
        switch (name) {
            case "userData":
                return defaultUserData;
            case "exe":
                return path.join(root, "NarraLeaf Player");
            case "appData":
                return path.join(root, "app-data");
            case "home":
                return root;
            default:
                throw new Error(`Unexpected Electron path: ${name}`);
        }
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.PORTABLE_EXECUTABLE_DIR;
    fs.rmSync(root, { recursive: true, force: true });
});

function options(patch: Partial<PlayerCliOptions>): PlayerCliOptions {
    return { ...DEFAULT_PLAYER_CLI_OPTIONS, ...patch };
}

describe("configurePlayerElectronPaths", () => {
    it("isolates Chromium userData and sessionData for different profiles", () => {
        const alpha = path.join(defaultUserData, "profiles", "alpha");
        configurePlayerCli(options({ profile: "alpha" }));
        expect(configurePlayerElectronPaths()).toBe(alpha);
        expect(electronApp.setPath).toHaveBeenNthCalledWith(1, "userData", alpha);
        expect(electronApp.setPath).toHaveBeenNthCalledWith(2, "sessionData", alpha);
        expect(getPlayerPaths().dataDir).toBe(alpha);
        expect(fs.existsSync(path.join(alpha, PLAYER_DATA_MARKER))).toBe(true);

        electronApp.setPath.mockClear();
        configurePlayerCli(options({ profile: "beta" }));
        const beta = configurePlayerElectronPaths();
        expect(beta).toBe(path.join(defaultUserData, "profiles", "beta"));
        expect(beta).not.toBe(alpha);
        expect(electronApp.setPath).toHaveBeenNthCalledWith(1, "userData", beta);
        expect(electronApp.setPath).toHaveBeenNthCalledWith(2, "sessionData", beta);
    });

    it("uses an explicit data directory for Electron paths and the launcher", () => {
        const explicit = path.join(root, "explicit-data");
        configurePlayerCli(options({ dataDir: explicit }));
        expect(configurePlayerElectronPaths()).toBe(explicit);
        expect(electronApp.setPath).toHaveBeenCalledWith("userData", explicit);
        expect(electronApp.setPath).toHaveBeenCalledWith("sessionData", explicit);
        expect(getPlayerPaths()).toMatchObject({ dataDir: explicit, portable: false });
    });

    it("uses the portable directory for Electron paths and the launcher", () => {
        const bundle = path.join(root, "portable-bundle");
        fs.mkdirSync(bundle, { recursive: true });
        process.env.PORTABLE_EXECUTABLE_DIR = bundle;
        const portableData = path.join(bundle, "data");
        configurePlayerCli(options({ portable: true }));
        expect(configurePlayerElectronPaths()).toBe(portableData);
        expect(electronApp.setPath).toHaveBeenCalledWith("userData", portableData);
        expect(electronApp.setPath).toHaveBeenCalledWith("sessionData", portableData);
        expect(getPlayerPaths()).toMatchObject({ dataDir: portableData, portable: true });
    });
});

describe("--clean safety", () => {
    it("refuses the filesystem root without attempting a delete", () => {
        expectRefusedClean(path.parse(root).root, /filesystem root or home directory/);
    });

    it("refuses the home directory even when it exists", () => {
        expectRefusedClean(root, /filesystem root or home directory/);
    });

    it("refuses an ordinary directory without a Player data marker", () => {
        const ordinary = path.join(root, "ordinary");
        fs.mkdirSync(ordinary);
        const sentinel = path.join(ordinary, "keep.txt");
        fs.writeFileSync(sentinel, "keep");

        expectRefusedClean(ordinary, /not a NarraLeaf Player data directory/);
        expect(fs.readFileSync(sentinel, "utf-8")).toBe("keep");
    });

    it("refuses a symlink or non-directory target", () => {
        const file = path.join(root, "not-a-directory");
        fs.writeFileSync(file, "keep");
        expectRefusedClean(file, /not a regular directory/);
        expect(fs.readFileSync(file, "utf-8")).toBe("keep");

        const target = path.join(root, "ordinary-target");
        fs.mkdirSync(target);
        const link = path.join(root, "linked-data");
        fs.symlinkSync(target, link);
        expectRefusedClean(link, /not a regular directory/);
    });

    it("cleans a marked Player data directory and recreates the marker", () => {
        const owned = path.join(root, "player-data");
        fs.mkdirSync(owned);
        fs.writeFileSync(path.join(owned, PLAYER_DATA_MARKER), "NarraLeaf Player data directory\n");
        const stale = path.join(owned, "stale.txt");
        fs.writeFileSync(stale, "old");

        configurePlayerCli(options({ dataDir: owned, clean: true }));
        expect(configurePlayerElectronPaths()).toBe(owned);
        expect(fs.existsSync(stale)).toBe(false);
        expect(fs.existsSync(path.join(owned, PLAYER_DATA_MARKER))).toBe(true);
        expect(getPlayerPaths().dataDir).toBe(owned);
    });

    it("allows the profile rule path even before its first marker exists", () => {
        const profile = path.join(defaultUserData, "profiles", "alpha");
        fs.mkdirSync(profile, { recursive: true });
        const stale = path.join(profile, "stale.txt");
        fs.writeFileSync(stale, "old");

        configurePlayerCli(options({ profile: "alpha", clean: true }));
        expect(configurePlayerElectronPaths()).toBe(profile);
        expect(fs.existsSync(stale)).toBe(false);
        expect(fs.existsSync(path.join(profile, PLAYER_DATA_MARKER))).toBe(true);
        expect(electronApp.setPath).toHaveBeenCalledWith("userData", profile);
    });

    it("allows cleaning a new explicit data directory", () => {
        const fresh = path.join(root, "fresh-data");
        configurePlayerCli(options({ dataDir: fresh, clean: true }));
        expect(configurePlayerElectronPaths()).toBe(fresh);
        expect(fs.existsSync(path.join(fresh, PLAYER_DATA_MARKER))).toBe(true);
    });
});

function expectRefusedClean(dataDir: string, reason: RegExp): void {
    const remove = vi.spyOn(fs, "rmSync").mockImplementation(() => {
        throw new Error("must not delete the selected directory");
    });
    configurePlayerCli(options({ dataDir, clean: true }));
    expect(() => configurePlayerElectronPaths()).toThrow(reason);
    expect(remove).not.toHaveBeenCalled();
    expect(electronApp.setPath).not.toHaveBeenCalled();
    remove.mockRestore();
}
