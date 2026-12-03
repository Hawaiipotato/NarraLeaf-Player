import { PLAYER_MANIFEST_SCHEMA_VERSION } from "./constants.js";
import { PlayerProtocolError } from "./errors.js";
import { isSafeRelativePath, isValidGameId } from "./paths.js";

/**
 * The metadata a launcher reads before the game starts.
 *
 * It ships at the package root and is the only file a launcher needs to draw a tile. Everything the
 * game itself needs is in `pack.json`; duplicating the title and icon here is what keeps the
 * launcher from compiling or parsing the game bundle.
 */
export type PlayerGameManifest = {
    schemaVersion: typeof PLAYER_MANIFEST_SCHEMA_VERSION;
    gameId: string;
    title: string;
    author: string;
    version: string;
    /** The Host API major version this game was built against. */
    hostApi: number;
    capabilities: PlayerGameCapabilities;
    /** Entry document, relative to the package root. */
    entry: string;
    icons?: PlayerGameIcons;
    /** `#rrggbb`; the launcher uses it to generate a tile when no wide/large image exists. */
    accentColor?: string;
};

/**
 * Author-declared behaviour a host may offer.
 *
 * A host that does not know a key ignores it. A key present and `false` means the author turned it
 * off deliberately, which is different from absent only to a UI that wants to explain why the
 * action is unavailable.
 */
export type PlayerGameCapabilities = {
    quickStart?: boolean;
    [key: string]: boolean | undefined;
};

export type PlayerGameIcons = {
    /** Square icon, 1:1. Falls back to the project icon embedded in the site. */
    tile?: string;
    /** Wide tile, 2:1. */
    wide?: string;
    /** Large tile, 4:3. */
    large?: string;
};

const ACCENT_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/**
 * Validate an untrusted manifest and return a normalized copy.
 *
 * Unknown top-level fields are dropped, not rejected: a package made by a newer Studio may carry
 * fields this host does not read, and refusing it would make every future addition a breaking
 * change. Unknown capability keys are kept when they are booleans, because the launcher may need
 * to pass them through without understanding them.
 */
export function parsePlayerGameManifest(value: unknown): PlayerGameManifest {
    const record = requireRecord(value, "manifest");
    const schemaVersion = record.schemaVersion;
    if (schemaVersion !== PLAYER_MANIFEST_SCHEMA_VERSION) {
        throw new PlayerProtocolError(
            "unsupported_version",
            "schemaVersion",
            typeof schemaVersion === "number" && schemaVersion > PLAYER_MANIFEST_SCHEMA_VERSION
                ? "This game needs a newer NarraLeaf Player"
                : "Unsupported manifest schema version",
        );
    }
    const gameId = requireString(record.gameId, "gameId", 128);
    if (!isValidGameId(gameId)) {
        throw new PlayerProtocolError(
            "invalid_value",
            "gameId",
            "gameId must look like @publisher/game, using lowercase letters, digits and hyphens",
        );
    }
    const hostApi = record.hostApi;
    if (typeof hostApi !== "number" || !Number.isInteger(hostApi) || hostApi < 1) {
        throw new PlayerProtocolError("invalid_value", "hostApi", "hostApi must be a positive integer");
    }
    // Required, like `schemaVersion` and `gameId`: the launcher reads this before the game runs,
    // and an absent object would be indistinguishable from "the author turned everything off".
    const raw = requireRecord(record.capabilities, "capabilities");
    const capabilities: PlayerGameCapabilities = {};
    for (const [key, enabled] of Object.entries(raw)) {
        if (typeof enabled !== "boolean") {
            throw new PlayerProtocolError(
                "invalid_type",
                `capabilities.${key}`,
                "Capability values must be booleans",
            );
        }
        capabilities[key] = enabled;
    }
    const entry = record.entry === undefined ? "index.html" : requireString(record.entry, "entry", 512);
    if (!isSafeRelativePath(entry)) {
        throw new PlayerProtocolError("unsafe_path", "entry", "entry must be a relative path inside the package");
    }
    const icons = readIcons(record.icons);
    const accentColor = record.accentColor;
    if (accentColor !== undefined) {
        if (typeof accentColor !== "string" || !ACCENT_COLOR_PATTERN.test(accentColor)) {
            throw new PlayerProtocolError("invalid_value", "accentColor", "accentColor must be #rrggbb");
        }
    }
    return {
        schemaVersion: PLAYER_MANIFEST_SCHEMA_VERSION,
        gameId,
        title: requireString(record.title, "title", 200),
        author: requireString(record.author, "author", 200),
        version: requireString(record.version, "version", 64),
        hostApi,
        capabilities,
        entry,
        ...(icons ? { icons } : {}),
        ...(typeof accentColor === "string" ? { accentColor } : {}),
    };
}

function readIcons(value: unknown): PlayerGameIcons | undefined {
    if (value === undefined) {
        return undefined;
    }
    const raw = requireRecord(value, "icons");
    const icons: PlayerGameIcons = {};
    for (const key of ["tile", "wide", "large"] as const) {
        const path = raw[key];
        if (path === undefined) {
            continue;
        }
        if (!isSafeRelativePath(path)) {
            throw new PlayerProtocolError("unsafe_path", `icons.${key}`, "Icon paths must be relative and safe");
        }
        icons[key] = path;
    }
    return Object.keys(icons).length > 0 ? icons : undefined;
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new PlayerProtocolError("invalid_type", path, "Expected an object");
    }
    return value as Record<string, unknown>;
}

function requireString(value: unknown, path: string, maxLength: number): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw new PlayerProtocolError("invalid_type", path, "Expected a non-empty string");
    }
    if (value.length > maxLength) {
        throw new PlayerProtocolError("invalid_value", path, `Expected at most ${maxLength} characters`);
    }
    return value;
}
