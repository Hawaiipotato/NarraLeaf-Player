import { describe, expect, it } from "vitest";
import {
    buildPlayerProgressDocument,
    isSafeProgressKey,
    normalizePlayerProgressDocument,
    PLAYER_PROGRESS_SCHEMA_VERSION,
} from "./index.js";

describe("progress key", () => {
    it("accepts the shape Studio derives", () => {
        expect(isSafeProgressKey("com.example.sablehours")).toBe(true);
        expect(isSafeProgressKey("My Game-1")).toBe(true);
    });

    it("refuses traversal and platform-hostile names", () => {
        expect(isSafeProgressKey("")).toBe(false);
        expect(isSafeProgressKey(".")).toBe(false);
        expect(isSafeProgressKey("..")).toBe(false);
        expect(isSafeProgressKey("../other")).toBe(false);
        expect(isSafeProgressKey("a/b")).toBe(false);
        expect(isSafeProgressKey("a\\b")).toBe(false);
        expect(isSafeProgressKey(".hidden")).toBe(false);
        expect(isSafeProgressKey("trailing.")).toBe(false);
        expect(isSafeProgressKey("trailing. ")).toBe(false);
        expect(isSafeProgressKey("trailing ")).toBe(true);
        expect(isSafeProgressKey("a:b")).toBe(false);
        expect(isSafeProgressKey("a".repeat(201))).toBe(false);
    });
});

describe("progress document", () => {
    it("builds a versioned document from the game's request", () => {
        const document = buildPlayerProgressDocument(
            "com.example.game",
            {
                storyId: "story-1",
                savedVariables: { points: 3, "": "ignored" },
                persistentVariables: { seen: true },
                anchor: { sceneId: "scene-2", sceneRuntimeName: "Chapter 2" },
                visitedSceneIds: ["scene-1", "", 4],
            },
            "2026-12-03T00:00:00.000Z",
        );
        expect(document.schemaVersion).toBe(PLAYER_PROGRESS_SCHEMA_VERSION);
        expect(document.progressKey).toBe("com.example.game");
        expect(document.writtenAt).toBe("2026-12-03T00:00:00.000Z");
        expect(document.savedVariables).toEqual({ points: 3 });
        expect(document.persistentVariables).toEqual({ seen: true });
        expect(document.anchor).toEqual({ sceneId: "scene-2", sceneRuntimeName: "Chapter 2" });
        expect(document.visitedSceneIds).toEqual(["scene-1"]);
    });

    it("treats a non-object request as an empty export", () => {
        const document = buildPlayerProgressDocument("com.example.game", null, "2026-12-03T00:00:00.000Z");
        expect(document.storyId).toBe("");
        expect(document.savedVariables).toEqual({});
        expect(document.anchor).toBeNull();
        expect(document.visitedSceneIds).toEqual([]);
    });

    it("reads a document and degrades individual fields", () => {
        const document = normalizePlayerProgressDocument({
            schemaVersion: 1,
            progressKey: " com.example.game ",
            writtenAt: 4,
            storyId: " story ",
            savedVariables: ["not", "a", "record"],
            persistentVariables: { a: 1 },
            anchor: { sceneRuntimeName: "No id" },
            visitedSceneIds: ["a", 4, ""],
        });
        expect(document).toEqual({
            schemaVersion: 1,
            progressKey: "com.example.game",
            writtenAt: "",
            storyId: "story",
            savedVariables: {},
            persistentVariables: { a: 1 },
            anchor: null,
            visitedSceneIds: ["a"],
        });
    });

    it("refuses a document from a newer schema", () => {
        expect(normalizePlayerProgressDocument({ schemaVersion: 2 })).toBeNull();
        expect(normalizePlayerProgressDocument(null)).toBeNull();
    });
});
