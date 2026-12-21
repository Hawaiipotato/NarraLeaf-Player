import type {
    PlayerSaveCompatibilityStamp,
    PlayerSaveHeader,
    PlayerSaveMetadata,
    PlayerSaveRecord,
} from "@narraleaf/player-protocol";

/**
 * Pure conversions between the Host API's JSON and the rows stored in `.nlsave`.
 *
 * Everything here is testable without Electron or SQLite. The store itself only moves these values
 * in and out of transactions.
 */

/** SQLite's `application_id` for `.nlsave`: the ASCII bytes "NLSV". */
export const SAVE_APPLICATION_ID = 0x4E4C5356;
export const SAVE_SCHEMA_VERSION = 1;
export const SAVE_FILE_EXTENSION = ".nlsave";

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
export const MAX_PERSISTENCE_VALUE_BYTES = 5 * 1024 * 1024;
export const MAX_SAVED_GAME_JSON_BYTES = 32 * 1024 * 1024;
const MAX_USER_METADATA_BYTES = 1024 * 1024;
const CAPTURE_PATTERN = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;

export class SaveInputError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SaveInputError";
    }
}

/** A header as stored in `slots.header_json`: header fields plus the record-only `user` blob. */
export type StoredSaveHeader = PlayerSaveHeader & {
    user?: unknown;
};

export type StoredCapture = {
    bytes: Uint8Array;
    mime: string;
};

export function normalizeSaveId(value: unknown): string {
    if (typeof value !== "string") {
        throw new SaveInputError("Save id must be a string");
    }
    const id = value.trim();
    if (!id || id.length > 200 || id === "." || id === "..") {
        throw new SaveInputError("Invalid save id");
    }
    if (/[\\/\u0000-\u001f\u007f]/.test(id)) {
        throw new SaveInputError("Save id cannot contain path separators or control characters");
    }
    return id;
}

export function parseCaptureDataUrl(value: unknown): StoredCapture | null {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value !== "string") {
        throw new SaveInputError("Capture must be a data URL");
    }
    const match = CAPTURE_PATTERN.exec(value);
    if (!match || !match[1] || !match[2]) {
        throw new SaveInputError("Capture must be a base64 data URL of PNG, JPEG or WebP");
    }
    const bytes = Buffer.from(match[2], "base64");
    if (bytes.byteLength > MAX_CAPTURE_BYTES) {
        throw new SaveInputError("Capture is larger than 8 MiB");
    }
    return { mime: match[1].toLowerCase(), bytes };
}

export function captureToDataUrl(capture: { bytes: Uint8Array; mime: string }): string {
    return `data:${capture.mime};base64,${Buffer.from(capture.bytes).toString("base64")}`;
}

export function readSavedGameLine(savedGame: unknown): { line?: string; speaker?: string } {
    const meta = savedGame && typeof savedGame === "object"
        ? (savedGame as { meta?: unknown }).meta
        : undefined;
    const fields = meta && typeof meta === "object" ? meta as Record<string, unknown> : {};
    return {
        ...(typeof fields.lastSentence === "string" && fields.lastSentence.length > 0
            ? { line: fields.lastSentence }
            : {}),
        ...(typeof fields.lastSpeaker === "string" && fields.lastSpeaker.length > 0
            ? { speaker: fields.lastSpeaker }
            : {}),
    };
}

export function readCompatibilityStamp(value: unknown): PlayerSaveCompatibilityStamp | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new SaveInputError("compatibility must be an object");
    }
    const record = value as Record<string, unknown>;
    if (typeof record.protocol !== "number"
        || !Number.isFinite(record.protocol)
        || typeof record.storyId !== "string"
        || typeof record.storyHash !== "string"
        || typeof record.gameVersion !== "string") {
        throw new SaveInputError("compatibility is incomplete");
    }
    return {
        protocol: record.protocol,
        storyId: record.storyId,
        storyHash: record.storyHash,
        gameVersion: record.gameVersion,
    };
}

export function normalizeJsonValue(value: unknown, label: string, maxBytes: number): unknown {
    if (value === undefined) {
        return null;
    }
    let serialized: string | undefined;
    try {
        serialized = JSON.stringify(value);
    } catch {
        throw new SaveInputError(`${label} 必须是可序列化的 JSON`);
    }
    if (serialized === undefined) {
        return null;
    }
    if (Buffer.byteLength(serialized, "utf-8") > maxBytes) {
        throw new SaveInputError(`${label} 过大`);
    }
    return JSON.parse(serialized);
}

export function normalizeUserMetadata(value: unknown): unknown {
    return normalizeJsonValue(value, "metadata", MAX_USER_METADATA_BYTES);
}

export function normalizeSavedGame(value: unknown): { savedGame: unknown; json: string } {
    const savedGame = normalizeJsonValue(value, "savedGame", MAX_SAVED_GAME_JSON_BYTES);
    return { savedGame, json: JSON.stringify(savedGame) };
}

export function normalizePlaytimeSeconds(value: unknown): number | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new SaveInputError("playtimeSeconds must be a non-negative number");
    }
    return value;
}

export type WriteSaveInput = {
    id: string;
    savedGame: unknown;
    capture: StoredCapture | null;
    user: unknown;
    compatibility: PlayerSaveCompatibilityStamp | undefined;
    playtimeSeconds: number | undefined;
    now: string;
    previousCreatedAt: string | null;
};

export function buildStoredRecord(input: WriteSaveInput): {
    header: StoredSaveHeader;
    savedGameJson: string;
    capture: StoredCapture | null;
    updatedAtMs: number;
} {
    const line = readSavedGameLine(input.savedGame);
    const savedGame = normalizeSavedGame(input.savedGame);
    const header: StoredSaveHeader = {
        id: input.id,
        createdAt: input.previousCreatedAt ?? input.now,
        updatedAt: input.now,
        ...(input.compatibility ? { compatibility: input.compatibility } : {}),
        ...(input.playtimeSeconds !== undefined ? { playtimeSeconds: input.playtimeSeconds } : {}),
        ...line,
        user: input.user,
    };
    return {
        header,
        savedGameJson: savedGame.json,
        capture: input.capture,
        updatedAtMs: Date.parse(input.now),
    };
}

/** Read the stored header, rejecting rows that no reader could trust. */
export function parseStoredHeader(value: unknown): StoredSaveHeader {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new SaveInputError("The stored save header is damaged");
    }
    const record = value as Record<string, unknown>;
    const id = normalizeSaveId(record.id);
    const createdAt = requireIsoDate(record.createdAt);
    const updatedAt = requireIsoDate(record.updatedAt);
    const compatibility = readCompatibilityStamp(record.compatibility);
    const playtimeSeconds = record.playtimeSeconds === undefined
        ? undefined
        : normalizePlaytimeSeconds(record.playtimeSeconds);
    return {
        id,
        createdAt,
        updatedAt,
        ...(compatibility ? { compatibility } : {}),
        ...(playtimeSeconds !== undefined ? { playtimeSeconds } : {}),
        ...(typeof record.line === "string" && record.line ? { line: record.line } : {}),
        ...(typeof record.speaker === "string" && record.speaker ? { speaker: record.speaker } : {}),
        ...("user" in record ? { user: record.user } : {}),
    };
}

export function headerToPublic(header: StoredSaveHeader): PlayerSaveHeader {
    const { user: _user, ...publicHeader } = header;
    return publicHeader;
}

export function headerToSaveRecord(
    header: StoredSaveHeader,
    savedGame: unknown,
    capture: StoredCapture | null,
): PlayerSaveRecord {
    const metadata: PlayerSaveMetadata = {
        id: header.id,
        type: "save",
        createdAt: header.createdAt,
        updatedAt: header.updatedAt,
        ...(capture ? { capture: captureToDataUrl(capture) } : {}),
        ...(header.compatibility ? { compatibility: header.compatibility } : {}),
        ...(header.playtimeSeconds !== undefined ? { playtimeSeconds: header.playtimeSeconds } : {}),
        ...(header.user !== undefined && header.user !== null ? { user: header.user } : {}),
    };
    return { version: 1, metadata, savedGame };
}

function requireIsoDate(value: unknown): string {
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
        throw new SaveInputError("The stored save timestamp is damaged");
    }
    return value;
}
