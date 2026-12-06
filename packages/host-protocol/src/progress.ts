import { PLAYER_PROGRESS_SCHEMA_VERSION } from "./constants.js";

/**
 * Carrying a player between two editions of one title.
 *
 * A demo and its full game are two packages with two gameIds, so they deliberately cannot read
 * each other's saves. What the author chooses to carry across - persistent variables, an anchor
 * scene, the visited-scene record - is a small JSON document in a directory shared by both, named
 * by `pack.progressKey`. The file format is identical to Studio's `gameProgressFile.ts`; a title
 * built once by Studio's desktop target and once as a `.nlgame` reads the same document.
 *
 * The shell, never the game, decides which file is involved: `progressKey` comes from the
 * installed `pack.json`, and the Host API accepts no key parameter. A game that could name the
 * file could read another title's progress.
 */

export type PlayerProgressAnchor = {
    sceneId: string;
    sceneRuntimeName: string;
};

export type PlayerProgressDocument = {
    schemaVersion: typeof PLAYER_PROGRESS_SCHEMA_VERSION;
    progressKey: string;
    writtenAt: string;
    storyId: string;
    savedVariables: Record<string, unknown>;
    persistentVariables: Record<string, unknown>;
    anchor: PlayerProgressAnchor | null;
    visitedSceneIds: string[];
};

/** What the running game states. The key, version and timestamp are the shell's facts. */
export type PlayerProgressExportRequest = {
    storyId: string;
    savedVariables: Record<string, unknown>;
    persistentVariables: Record<string, unknown>;
    anchor: PlayerProgressAnchor | null;
    visitedSceneIds: string[];
};

export type PlayerProgressExportResult =
    | { outcome: "written"; error: null }
    | { outcome: "failed"; error: string };

/**
 * `missing` is not an error: it is the ordinary state of a player who never exported. Authors
 * branch on the difference between it and `failed`.
 */
export type PlayerProgressImportResult =
    | { outcome: "found"; document: PlayerProgressDocument; error: null }
    | { outcome: "missing"; document: null; error: null }
    | { outcome: "failed"; document: null; error: string };

/**
 * Whether a `pack.progressKey` may become a file name.
 *
 * The key is authored data inside an untrusted package. It names one file inside the shared
 * progress directory, so separators, traversal and platform-hostile names are refused rather than
 * normalized - a key that had to be repaired is not the key Studio will look for.
 */
/**
 * The most one progress document may hold, in bytes of its serialised form.
 *
 * The document is an interchange file a player or a support desk may open, and a running game
 * states its contents. Bounding it keeps one game from filling the disk or stalling the host on a
 * document nobody was going to read, the way the save store bounds a saved game.
 */
export const PLAYER_PROGRESS_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Whether a serialised document is within {@link PLAYER_PROGRESS_MAX_BYTES}.
 *
 * Callers check this before writing, and on the size of a file before reading it, so an
 * oversized document never reaches memory.
 */
export function isWithinPlayerProgressSize(bytes: number): boolean {
    return Number.isFinite(bytes) && bytes >= 0 && bytes <= PLAYER_PROGRESS_MAX_BYTES;
}

export function isSafeProgressKey(value: unknown): value is string {
    if (typeof value !== "string") {
        return false;
    }
    const key = value.trim();
    if (!key || key.length > 200 || key.startsWith(".")) {
        return false;
    }
    if (/[/\\\u0000-\u001f\u007f:*?"<>|]/.test(key)) {
        return false;
    }
    return !/[. ]$/.test(key);
}

function normalizeValueRecord(raw: unknown): Record<string, unknown> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {};
    }
    return Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).filter(([key]) => key.trim()),
    );
}

function normalizeAnchor(raw: unknown): PlayerProgressAnchor | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    const sceneId = typeof record.sceneId === "string" ? record.sceneId.trim() : "";
    if (!sceneId) {
        return null;
    }
    const sceneRuntimeName = typeof record.sceneRuntimeName === "string"
        ? record.sceneRuntimeName.trim()
        : "";
    return { sceneId, sceneRuntimeName };
}

/**
 * One document from whatever was on disk, or `null` for a version this build cannot read.
 *
 * Everything below the version degrades rather than fails: a missing record reads as empty and a
 * bad anchor reads as none. Refusing a player's whole progress over a field nothing was going to
 * read is the worse outcome.
 */
export function normalizePlayerProgressDocument(raw: unknown): PlayerProgressDocument | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    if (record.schemaVersion !== PLAYER_PROGRESS_SCHEMA_VERSION) {
        return null;
    }
    return {
        schemaVersion: PLAYER_PROGRESS_SCHEMA_VERSION,
        progressKey: typeof record.progressKey === "string" ? record.progressKey.trim() : "",
        writtenAt: typeof record.writtenAt === "string" ? record.writtenAt : "",
        storyId: typeof record.storyId === "string" ? record.storyId.trim() : "",
        savedVariables: normalizeValueRecord(record.savedVariables),
        persistentVariables: normalizeValueRecord(record.persistentVariables),
        anchor: normalizeAnchor(record.anchor),
        visitedSceneIds: Array.isArray(record.visitedSceneIds)
            ? record.visitedSceneIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            : [],
    };
}

/** The document the shell writes, from what the game stated and what the build knows. */
export function buildPlayerProgressDocument(
    progressKey: string,
    request: unknown,
    writtenAt: string,
): PlayerProgressDocument {
    const record = request && typeof request === "object" && !Array.isArray(request)
        ? request as Record<string, unknown>
        : {};
    return {
        schemaVersion: PLAYER_PROGRESS_SCHEMA_VERSION,
        progressKey,
        writtenAt,
        storyId: typeof record.storyId === "string" ? record.storyId.trim() : "",
        savedVariables: normalizeValueRecord(record.savedVariables),
        persistentVariables: normalizeValueRecord(record.persistentVariables),
        anchor: normalizeAnchor(record.anchor),
        visitedSceneIds: Array.isArray(record.visitedSceneIds)
            ? record.visitedSceneIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            : [],
    };
}
