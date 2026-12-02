import { describe, expect, it } from "vitest";
import {
    buildStoredRecord,
    captureToDataUrl,
    headerToPublic,
    headerToSaveRecord,
    normalizeSaveId,
    parseCaptureDataUrl,
    parseStoredHeader,
    readCompatibilityStamp,
    readSavedGameLine,
    SaveInputError,
} from "./save-format";

const PNG_DATA_URL = "data:image/png;base64,aGVsbG8=";

describe("save ids", () => {
    it("rejects path-shaped ids", () => {
        expect(() => normalizeSaveId("../slot")).toThrow(SaveInputError);
        expect(() => normalizeSaveId("a/b")).toThrow(SaveInputError);
        expect(() => normalizeSaveId("")).toThrow(SaveInputError);
    });

    it("keeps Studio's reserved ids", () => {
        expect(normalizeSaveId("@autosave.0")).toBe("@autosave.0");
        expect(normalizeSaveId("@locale.restart")).toBe("@locale.restart");
    });
});

describe("capture", () => {
    it("reads and re-encodes a data URL", () => {
        const capture = parseCaptureDataUrl(PNG_DATA_URL);
        expect(capture?.mime).toBe("image/png");
        expect(capture && Buffer.from(capture.bytes).toString("utf-8")).toBe("hello");
        expect(capture && captureToDataUrl(capture)).toBe(PNG_DATA_URL);
    });

    it("refuses a non-image data URL", () => {
        expect(() => parseCaptureDataUrl("data:text/plain;base64,aGVsbG8=")).toThrow(SaveInputError);
    });

    it("treats an absent capture as no capture", () => {
        expect(parseCaptureDataUrl(undefined)).toBeNull();
    });
});

describe("save records", () => {
    it("derives the quote from the engine's metadata", () => {
        expect(readSavedGameLine({ meta: { lastSentence: "Hello", lastSpeaker: "Alice" } }))
            .toEqual({ line: "Hello", speaker: "Alice" });
        expect(readSavedGameLine({ meta: {} })).toEqual({});
    });

    it("preserves createdAt and stamps the new update time", () => {
        const record = buildStoredRecord({
            id: "slot-1",
            savedGame: { meta: { lastSentence: "Line" }, state: 1 },
            capture: parseCaptureDataUrl(PNG_DATA_URL),
            user: { custom: true },
            compatibility: {
                protocol: 1,
                storyId: "story",
                storyHash: "hash",
                gameVersion: "1.0.0",
            },
            playtimeSeconds: 30,
            now: "2026-12-02T12:00:00.000Z",
            previousCreatedAt: "2026-12-01T10:00:00.000Z",
        });
        expect(record.header).toMatchObject({
            id: "slot-1",
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-02T12:00:00.000Z",
            line: "Line",
            playtimeSeconds: 30,
            user: { custom: true },
        });
        expect(record.updatedAtMs).toBe(Date.parse("2026-12-02T12:00:00.000Z"));
    });

    it("round-trips a stored header into the Host API record", () => {
        const stored = buildStoredRecord({
            id: "slot-1",
            savedGame: { meta: { lastSentence: "Line", lastSpeaker: "Alice" } },
            capture: parseCaptureDataUrl(PNG_DATA_URL),
            user: { custom: "x" },
            compatibility: undefined,
            playtimeSeconds: undefined,
            now: "2026-12-02T12:00:00.000Z",
            previousCreatedAt: null,
        });
        const parsed = parseStoredHeader(stored.header);
        expect(headerToPublic(parsed)).not.toHaveProperty("user");
        const record = headerToSaveRecord(parsed, { state: 1 }, stored.capture);
        expect(record.metadata).toMatchObject({
            id: "slot-1",
            type: "save",
            capture: PNG_DATA_URL,
            user: { custom: "x" },
        });
    });

    it("rejects a damaged timestamp while reading", () => {
        expect(() => parseStoredHeader({
            id: "slot-1",
            createdAt: "not a date",
            updatedAt: "2026-12-02T12:00:00.000Z",
        })).toThrow(SaveInputError);
    });

    it("rejects a partial compatibility stamp", () => {
        expect(() => readCompatibilityStamp({ protocol: 1, storyId: "x" })).toThrow(SaveInputError);
    });
});
