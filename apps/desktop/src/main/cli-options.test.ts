import path from "node:path";
import { describe, expect, it } from "vitest";
import {
    DEFAULT_PLAYER_CLI_OPTIONS,
    parsePlayerCliOptions,
    profileDataDir,
    resolvePlayerDataDir,
} from "./cli-options";

describe("parsePlayerCliOptions", () => {
    it("returns the defaults when no flag is given", () => {
        expect(parsePlayerCliOptions(["--inspect", "a.nlgame"])).toEqual(DEFAULT_PLAYER_CLI_OPTIONS);
    });

    it("reads --portable and --clean with a profile", () => {
        expect(parsePlayerCliOptions(["--portable", "--clean", "--profile", "smoke"])).toEqual({
            dataDir: null,
            profile: "smoke",
            portable: true,
            clean: true,
        });
    });

    it("accepts the --flag=value form", () => {
        expect(parsePlayerCliOptions(["--data-dir=/tmp/player-data"])).toMatchObject({
            dataDir: "/tmp/player-data",
        });
    });

    it("rejects a missing or empty value", () => {
        expect(() => parsePlayerCliOptions(["--data-dir"])).toThrow("--data-dir needs a value");
        expect(() => parsePlayerCliOptions(["--profile="])).toThrow("--profile needs a value");
    });

    it("rejects an unsafe profile name and mixed data sources", () => {
        expect(() => parsePlayerCliOptions(["--profile", "../other"])).toThrow("--profile");
        expect(() => parsePlayerCliOptions(["--profile", "a", "--data-dir", "b"])).toThrow("not both");
        expect(() => parsePlayerCliOptions(["--clean"])).toThrow("--clean needs");
    });

    it("puts a profile below the normal user data directory", () => {
        expect(profileDataDir("/tmp/user-data", "smoke")).toBe(path.join("/tmp/user-data", "profiles", "smoke"));
    });

    it("orders explicit path, profile, portable and user data", () => {
        const context = { userDataDir: "/tmp/user-data", portableRoot: "/tmp/portable/data" };
        expect(resolvePlayerDataDir({ ...DEFAULT_PLAYER_CLI_OPTIONS, dataDir: "/tmp/mine" }, context)).toBe(path.resolve("/tmp/mine"));
        expect(resolvePlayerDataDir({ ...DEFAULT_PLAYER_CLI_OPTIONS, profile: "smoke" }, context))
            .toBe(path.join("/tmp/user-data", "profiles", "smoke"));
        expect(resolvePlayerDataDir(DEFAULT_PLAYER_CLI_OPTIONS, context)).toBe("/tmp/portable/data");
        expect(resolvePlayerDataDir(DEFAULT_PLAYER_CLI_OPTIONS, { userDataDir: "/tmp/user-data", portableRoot: null }))
            .toBe("/tmp/user-data");
    });
});
