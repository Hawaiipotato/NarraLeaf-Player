import fs from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProgressStore } from "./progress-store";

let root: string;
let installDir: string;
let progressDir: string;
let store: ProgressStore;

beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "nl-progress-"));
    installDir = path.join(root, "game");
    progressDir = path.join(root, "progress");
    await mkdir(installDir, { recursive: true });
    await writeFile(
        path.join(installDir, "pack.json"),
        JSON.stringify({ progressKey: "com.example.sablehours" }),
    );
    store = new ProgressStore(progressDir);
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

const request = {
    storyId: "story-1",
    savedVariables: { points: 3 },
    persistentVariables: { seen: true },
    anchor: { sceneId: "scene-2", sceneRuntimeName: "Chapter 2" },
    visitedSceneIds: ["scene-1"],
};

describe("progress store", () => {
    it("writes and reads one document per progress key", async () => {
        expect(store.progressKeyFor(installDir)).toBe("com.example.sablehours");

        expect(store.write(installDir, request)).toEqual({ outcome: "written", error: null });
        const raw = JSON.parse(
            await readFile(path.join(progressDir, "com.example.sablehours.json"), "utf-8"),
        ) as Record<string, unknown>;
        expect(raw.schemaVersion).toBe(1);
        expect(raw.progressKey).toBe("com.example.sablehours");
        expect(raw.savedVariables).toEqual({ points: 3 });

        expect(store.read(installDir)).toMatchObject({
            outcome: "found",
            error: null,
            document: {
                progressKey: "com.example.sablehours",
                storyId: "story-1",
                anchor: { sceneId: "scene-2", sceneRuntimeName: "Chapter 2" },
                visitedSceneIds: ["scene-1"],
            },
        });
    });

    it("replaces the previous document", async () => {
        store.write(installDir, request);
        store.write(installDir, { ...request, savedVariables: { points: 9 } });
        expect(store.read(installDir)).toMatchObject({
            outcome: "found",
            document: { savedVariables: { points: 9 } },
        });
    });

    it("reports a missing file as missing, not as a failure", () => {
        expect(store.read(installDir)).toEqual({ outcome: "missing", document: null, error: null });
    });

    it("refuses a document written for another title", async () => {
        await mkdir(progressDir, { recursive: true });
        await writeFile(
            path.join(progressDir, "com.example.sablehours.json"),
            JSON.stringify({ schemaVersion: 1, progressKey: "com.example.other" }),
        );
        expect(store.read(installDir)).toMatchObject({ outcome: "failed", document: null });
    });

    it("refuses a newer schema version and invalid JSON", async () => {
        await mkdir(progressDir, { recursive: true });
        const file = path.join(progressDir, "com.example.sablehours.json");

        await writeFile(file, JSON.stringify({ schemaVersion: 2 }));
        expect(store.read(installDir)).toMatchObject({ outcome: "failed", document: null });

        await writeFile(file, "{not json");
        expect(store.read(installDir)).toMatchObject({ outcome: "failed", document: null });
    });

    it("fails every request when the pack carries no usable key", async () => {
        const noKey = path.join(root, "no-key-game");
        await mkdir(noKey, { recursive: true });
        await writeFile(path.join(noKey, "pack.json"), "{}");
        expect(store.write(noKey, request)).toMatchObject({
            outcome: "failed",
            error: expect.stringContaining("progress key"),
        });
        expect(store.read(noKey)).toMatchObject({
            outcome: "failed",
            document: null,
            error: expect.stringContaining("progress key"),
        });

        const unsafe = path.join(root, "unsafe-key-game");
        await mkdir(unsafe, { recursive: true });
        await writeFile(path.join(unsafe, "pack.json"), JSON.stringify({ progressKey: "../other" }));
        expect(store.progressKeyFor(unsafe)).toBeNull();
    });

    it("does not write a file for an invalid request", () => {
        expect(store.write(installDir, null)).toMatchObject({ outcome: "failed" });
        expect(store.write(installDir, ["nope"])).toMatchObject({ outcome: "failed" });
        expect(fs.existsSync(progressDir)).toBe(false);
    });
});

describe("progress document size", () => {
    it("refuses a request larger than the limit and keeps the existing document", async () => {
        expect(store.write(installDir, request)).toEqual({ outcome: "written", error: null });
        const file = path.join(progressDir, "com.example.sablehours.json");
        const before = await readFile(file, "utf-8");
        const oversized = {
            ...request,
            savedVariables: { blob: "x".repeat(33 * 1024 * 1024) },
        };
        const result = store.write(installDir, oversized);
        expect(result.outcome).toBe("failed");
        expect(await readFile(file, "utf-8")).toBe(before);
    });

    it("refuses to read a document larger than the limit", async () => {
        await mkdir(progressDir, { recursive: true });
        const file = path.join(progressDir, "com.example.sablehours.json");
        // Valid JSON, so the size check is what refuses it rather than the parser.
        const document = JSON.stringify({
            schemaVersion: 1,
            progressKey: "com.example.sablehours",
            writtenAt: "2026-12-05T00:00:00.000Z",
            storyId: "story-1",
            savedVariables: { blob: "x".repeat(33 * 1024 * 1024) },
            persistentVariables: {},
            anchor: null,
            visitedSceneIds: [],
        });
        await writeFile(file, document);
        expect(JSON.parse(await readFile(file, "utf-8")).schemaVersion).toBe(1);
        const result = store.read(installDir);
        expect(result.outcome).toBe("failed");
        expect(result.document).toBeNull();
    });

    it("still reads a document at the limit", async () => {
        expect(store.write(installDir, request)).toEqual({ outcome: "written", error: null });
        expect(store.read(installDir).outcome).toBe("found");
    });
});
