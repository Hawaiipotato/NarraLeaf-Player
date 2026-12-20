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
import { configurePlayerCli, configurePlayerElectronPaths, getPlayerPaths } from "./paths";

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
