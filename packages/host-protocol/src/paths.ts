import { PlayerProtocolError } from "./errors.js";

/**
 * Rules for values that identify a game or locate a file inside a package.
 *
 * These are duplicated nowhere: the Studio export, the desktop reader and the test fixtures all
 * import this module. The Kotlin and Swift readers implement the same rules against the JSON
 * Schemas in `schema/`; the shared fixtures are what keep the three honest.
 */

/**
 * `@publisher/game`, lowercase letters, digits and hyphens, no leading or trailing hyphen.
 *
 * Deliberately narrower than a filesystem name: the same string becomes a storage key, a directory
 * name and a save filename, so accepting a character here would mean solving it in three places.
 */
const GAME_ID_PATTERN = /^@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const GAME_ID_SEGMENT_MAX = 63;

export function isValidGameId(value: unknown): value is string {
    if (typeof value !== "string" || value.length > GAME_ID_SEGMENT_MAX * 2 + 2) {
        return false;
    }
    if (!GAME_ID_PATTERN.test(value)) {
        return false;
    }
    const [publisher, game] = value.slice(1).split("/");
    return Boolean(publisher && game
        && publisher.length <= GAME_ID_SEGMENT_MAX
        && game.length <= GAME_ID_SEGMENT_MAX);
}

const WINDOWS_RESERVED_NAMES = new Set([
    "con", "prn", "aux", "nul",
    "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
    "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

/**
 * Whether a package-relative path can be extracted on every platform the Player targets.
 *
 * A package is untrusted input. This rejects the shapes that mean something different on one
 * filesystem than on another - `..` escapes, Windows separators and reserved device names, drive
 * letters, trailing dots/spaces - rather than normalizing them and hoping the reader agrees.
 */
export function isSafeRelativePath(value: unknown, maxLength = 512): value is string {
    if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
        return false;
    }
    if (value.startsWith("/") || value.endsWith("/") || value.includes("\\") || value.includes("\0")) {
        return false;
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
        return false;
    }
    if (/^[A-Za-z]:/.test(value)) {
        return false;
    }
    const segments = value.split("/");
    return segments.every(segment => {
        if (!segment || segment === "." || segment === "..") {
            return false;
        }
        if (segment.endsWith(".") || segment.endsWith(" ")) {
            return false;
        }
        const stem = segment.split(".")[0]?.toLowerCase() ?? "";
        return !WINDOWS_RESERVED_NAMES.has(stem);
    });
}

/**
 * A path is case-insensitively unique across a package.
 *
 * macOS and Windows are case-insensitive by default, so `Assets/A.png` and `assets/a.png` are two
 * entries in the index and one file after extraction. Rejecting the pair at export time is the only
 * place where the author can still see it as a mistake rather than as a missing image.
 */
export function assertCaseInsensitiveUniquePaths(paths: readonly string[], field: string): void {
    const seen = new Map<string, string>();
    for (const path of paths) {
        const folded = path.toLowerCase();
        const previous = seen.get(folded);
        if (previous !== undefined) {
            throw new PlayerProtocolError(
                "invalid_value",
                field,
                `Package paths "${previous}" and "${path}" differ only by case`,
            );
        }
        seen.set(folded, path);
    }
}
