import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
    buildPlayerProgressDocument,
    isSafeProgressKey,
    isWithinPlayerProgressSize,
    normalizePlayerProgressDocument,
    PLAYER_PROGRESS_FILE_EXTENSION,
    type PlayerProgressExportResult,
    type PlayerProgressImportResult,
} from "@narraleaf/player-protocol";

/**
 * The progress document for one title.
 *
 * `progressKey` is read from the installed `pack.json`, never from the game: a key taken from the
 * caller would turn `progress.read`/`progress.write` into a way to reach another title's document.
 * The key is cached per install directory, which is immutable for a version, so the pack is parsed
 * at most once per running game.
 */

const NO_KEY = "This build carries no progress key.";
const INVALID_REQUEST = "The progress request is invalid.";
const TOO_LARGE = "The progress document is larger than this Player writes.";

export class ProgressStore {
    private readonly keys = new Map<string, string | null>();

    constructor(readonly directory: string) {}

    progressKeyFor(installDir: string): string | null {
        const resolved = path.resolve(installDir);
        const cached = this.keys.get(resolved);
        if (cached !== undefined) {
            return cached;
        }
        let key: string | null = null;
        try {
            const pack = JSON.parse(
                fs.readFileSync(path.join(resolved, "pack.json"), "utf-8"),
            ) as { progressKey?: unknown };
            key = isSafeProgressKey(pack.progressKey) ? pack.progressKey.trim() : null;
        } catch {
            key = null;
        }
        this.keys.set(resolved, key);
        return key;
    }

    fileFor(progressKey: string): string {
        return path.join(this.directory, `${progressKey}${PLAYER_PROGRESS_FILE_EXTENSION}`);
    }

    read(installDir: string): PlayerProgressImportResult {
        const key = this.progressKeyFor(installDir);
        if (!key) {
            return { outcome: "failed", document: null, error: NO_KEY };
        }
        let raw: string;
        try {
            // Checked before the file is read: an oversized document must not reach memory.
            const stats = fs.statSync(this.fileFor(key));
            if (!isWithinPlayerProgressSize(stats.size)) {
                return { outcome: "failed", document: null, error: TOO_LARGE };
            }
            raw = fs.readFileSync(this.fileFor(key), "utf-8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
                return { outcome: "missing", document: null, error: null };
            }
            return { outcome: "failed", document: null, error: describe(error) };
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch (error) {
            return {
                outcome: "failed",
                document: null,
                error: `The progress file could not be read: ${describe(error)}`,
            };
        }
        const document = normalizePlayerProgressDocument(parsed);
        if (!document) {
            return {
                outcome: "failed",
                document: null,
                error: "The progress file was written by a newer version of this game.",
            };
        }
        if (document.progressKey && document.progressKey !== key) {
            return {
                outcome: "failed",
                document: null,
                error: "The progress file belongs to a different game.",
            };
        }
        return { outcome: "found", document, error: null };
    }

    write(installDir: string, request: unknown): PlayerProgressExportResult {
        const key = this.progressKeyFor(installDir);
        if (!key) {
            return { outcome: "failed", error: NO_KEY };
        }
        if (!request || typeof request !== "object" || Array.isArray(request)) {
            return { outcome: "failed", error: INVALID_REQUEST };
        }
        const temporary = path.join(this.directory, `.${key}.${randomUUID()}.tmp`);
        try {
            fs.mkdirSync(this.directory, { recursive: true });
            const document = buildPlayerProgressDocument(key, request, new Date().toISOString());
            // Two spaces and a trailing newline: this is an interchange document a player or a
            // support desk may open, and it is small enough that legibility costs nothing.
            const serialised = `${JSON.stringify(document, null, 2)}\n`;
            // Measured before anything is written, so an oversized request leaves the existing
            // document in place instead of replacing it with a truncated one.
            if (!isWithinPlayerProgressSize(Buffer.byteLength(serialised, "utf-8"))) {
                return { outcome: "failed", error: TOO_LARGE };
            }
            fs.writeFileSync(temporary, serialised, "utf-8");
            fs.renameSync(temporary, this.fileFor(key));
            return { outcome: "written", error: null };
        } catch (error) {
            fs.rmSync(temporary, { force: true });
            return { outcome: "failed", error: describe(error) };
        }
    }
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
