/**
 * Version numbers and names that cross the Studio → package → Player boundary.
 *
 * Each number moves independently:
 * - `PLAYER_PACKAGE_FORMAT_VERSION` is the container's byte layout (magic and trailer).
 * - `PLAYER_MANIFEST_SCHEMA_VERSION` is the manifest object's shape.
 * - `PLAYER_HOST_API_VERSION` is what `window.__NL_PLAYER_HOST__` speaks.
 *
 * A new optional field is not a version bump. A field that changes meaning, or a method whose
 * arguments a host cannot accept, is.
 */

export const PLAYER_PACKAGE_EXTENSION = ".nlgame" as const;

/** Reverse-DNS MIME type for file associations that can carry one. */
export const PLAYER_PACKAGE_MIME_TYPE = "application/vnd.narraleaf.game" as const;

export const PLAYER_PACKAGE_FORMAT = "narraleaf-player.game-package" as const;
export const PLAYER_PACKAGE_FORMAT_VERSION = 1 as const;

export const PLAYER_MANIFEST_FILENAME = "manifest.json" as const;
export const PLAYER_MANIFEST_SCHEMA_VERSION = 1 as const;

export const PLAYER_HOST_GLOBAL = "__NL_PLAYER_HOST__" as const;
export const PLAYER_HOST_API_VERSION = 1 as const;

/** The progress document a title's editions exchange. See `docs/spec/progress-transfer.md`. */
export const PLAYER_PROGRESS_SCHEMA_VERSION = 1 as const;
export const PLAYER_PROGRESS_FILE_EXTENSION = ".json";
export const PLAYER_PROGRESS_DIRECTORY_SEGMENTS = ["NarraLeaf", "progress"] as const;

/** The file the package entry document is expected to be named. */
export const PLAYER_ENTRY_FILENAME = "index.html" as const;

/**
 * Capability keys a host advertises and a manifest may require.
 *
 * Values are strings rather than booleans so a host can state the granularity it actually has
 * (`saves.capture` from `saves.file`) and a future format can add a key without inventing a new
 * manifest field.
 */
export const PLAYER_CAPABILITY = {
    quickStart: "launch.quickStart",
    saveFile: "saves.file",
    saveCapture: "saves.capture",
    persistence: "persistence.store",
    fullscreen: "window.fullscreen",
    windowScale: "window.scale",
    screenshot: "screenshot.save",
    progress: "progress.transfer",
} as const;

export type PlayerCapability = typeof PLAYER_CAPABILITY[keyof typeof PLAYER_CAPABILITY];
