import { describe, expect, it } from "vitest";
import {
    assertCaseInsensitiveUniquePaths,
    isSafeRelativePath,
    isValidGameId,
    parsePlayerGameManifest,
    PlayerProtocolError,
} from "./index.js";

const valid = {
    schemaVersion: 1,
    gameId: "@mewbaka/my-game",
    title: "My Game",
    author: "Mewbaka",
    version: "1.0.0",
    hostApi: 1,
    capabilities: { quickStart: true },
    entry: "index.html",
    icons: { tile: "icons/tile.png" },
    accentColor: "#40a8c4",
};

describe("gameId", () => {
    it("accepts a publisher and a game", () => {
        expect(isValidGameId("@mewbaka/my-game")).toBe(true);
        expect(isValidGameId("@a/b")).toBe(true);
    });

    it("rejects uppercase, missing publisher and path-shaped values", () => {
        expect(isValidGameId("@Mewbaka/my-game")).toBe(false);
        expect(isValidGameId("mewbaka/my-game")).toBe(false);
        expect(isValidGameId("@mewbaka/my-game/extra")).toBe(false);
        expect(isValidGameId("@mewbaka/../game")).toBe(false);
        expect(isValidGameId("@-mewbaka/game")).toBe(false);
    });
});

describe("relative paths", () => {
    it("accepts ordinary package paths", () => {
        expect(isSafeRelativePath("assets/hello.txt")).toBe(true);
        expect(isSafeRelativePath("icons/tile 1.png")).toBe(true);
    });

    it("rejects traversal, absolute, Windows and reserved names", () => {
        expect(isSafeRelativePath("../secret")).toBe(false);
        expect(isSafeRelativePath("assets/../../secret")).toBe(false);
        expect(isSafeRelativePath("/etc/passwd")).toBe(false);
        expect(isSafeRelativePath("assets\\hello.txt")).toBe(false);
        expect(isSafeRelativePath("C:/game/index.html")).toBe(false);
        expect(isSafeRelativePath("assets/con.png")).toBe(false);
        expect(isSafeRelativePath("assets/trailing.")).toBe(false);
        expect(isSafeRelativePath("")).toBe(false);
    });

    it("rejects paths that collapse under a case-insensitive filesystem", () => {
        expect(() => assertCaseInsensitiveUniquePaths(["Assets/A.png", "assets/a.png"], "files"))
            .toThrow(PlayerProtocolError);
    });
});

describe("manifest", () => {
    it("normalizes a valid manifest", () => {
        expect(parsePlayerGameManifest(valid)).toEqual(valid);
    });

    it("defaults entry when absent and keeps unknown capability keys", () => {
        const parsed = parsePlayerGameManifest({
            ...valid,
            entry: undefined,
            capabilities: { quickStart: false, "future.flag": true },
        });
        expect(parsed.entry).toBe("index.html");
        expect(parsed.capabilities["future.flag"]).toBe(true);
    });

    it("requires a capabilities object", () => {
        const { capabilities: _capabilities, ...withoutCapabilities } = valid;
        expect(() => parsePlayerGameManifest(withoutCapabilities))
            .toThrow(PlayerProtocolError);
    });

    it("refuses a schema version from the future", () => {
        expect(() => parsePlayerGameManifest({ ...valid, schemaVersion: 2 }))
            .toThrowError(/newer NarraLeaf Player/);
    });

    it("refuses unsafe icon paths", () => {
        expect(() => parsePlayerGameManifest({ ...valid, icons: { tile: "../tile.png" } }))
            .toThrow(PlayerProtocolError);
    });

    it("refuses non-boolean capability values", () => {
        expect(() => parsePlayerGameManifest({ ...valid, capabilities: { quickStart: "yes" } }))
            .toThrow(PlayerProtocolError);
    });
});
