import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
    DEFAULT_LAUNCHER_SETTINGS,
    type BoothSettings,
    type DefaultLaunchMode,
    type LauncherSettings,
    type LibraryLayout,
    type ThemePreference,
} from "@narraleaf/player-launcher-protocol";
import {
    hashBoothPin,
    normalizeBoothPinRecord,
    verifyBoothPin,
    type BoothPinRecord,
} from "./booth-pin";
import { normalizeBoothSettings } from "./booth-settings";

/**
 * Small JSON documents written atomically.
 *
 * The launcher's own state is not worth a database, but it is worth never reading a half-written
 * file: every writer goes through a sibling temp file and a rename, which is atomic on every
 * filesystem the desktop targets.
 */
export function readJsonFile<T>(file: string, fallback: T): T {
    try {
        return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
    } catch {
        return fallback;
    }
}

export function writeJsonFileAtomic(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
    fs.renameSync(temporary, file);
}

export type GameLibraryState = {
    lastPlayedAt?: string;
    launchCount: number;
    launchModeOverride?: DefaultLaunchMode;
};

type LibraryStateFile = {
    schemaVersion: 1;
    games: Record<string, GameLibraryState>;
    /**
     * The tile arrangement as last stored. Kept raw: it is normalized against the installed games
     * every time it is read, so a removed game or a hand-edited file cannot break the grid.
     */
    layout?: unknown;
};

export type SettingsRecovery = {
    /** A copy of the file as it was before recovery, kept next to the settings file. */
    backupPath: string;
    /** The custom save directory recovered from a damaged document, when its value was readable. */
    recoveredSavesDirectory: string | null;
};

export class SettingsStore {
    private settings: LauncherSettings;
    /**
     * A save directory the player chose, absolute, or null for the default. Kept out of
     * `LauncherSettings` because it is never patched from the page: changing it moves files and is
     * a host flow of its own.
     */
    private savesDirectory: string | null;
    private boothSettings: BoothSettings;
    /**
     * The booth exit password as a salted hash. It never leaves the host, so it is not part of
     * `BoothSettings`, which the launcher page receives.
     */
    private boothPin: BoothPinRecord | null;
    private recovery: SettingsRecovery | null = null;

    constructor(private readonly file: string) {
        const loaded = readSettingsDocument(file);
        let raw: unknown = null;
        let recoveredSavesDirectory: string | null = null;
        let recovery: SettingsRecovery | null = null;
        if (loaded.status === "invalid") {
            recovery = {
                backupPath: preserveCorruptSettings(file),
                recoveredSavesDirectory: extractSavesDirectory(loaded.text),
            };
            recoveredSavesDirectory = recovery.recoveredSavesDirectory;
        } else if (loaded.status === "ok") {
            if (!isSettingsRecord(loaded.value)) {
                recovery = {
                    backupPath: preserveCorruptSettings(file),
                    recoveredSavesDirectory: null,
                };
            } else {
                raw = loaded.value;
                if (hasInvalidSavesDirectory(loaded.value)) {
                    recovery = {
                        backupPath: preserveCorruptSettings(file),
                        recoveredSavesDirectory: null,
                    };
                }
            }
        }
        this.settings = normalizeSettings(raw);
        this.savesDirectory = recoveredSavesDirectory ?? normalizeSavesDirectory(raw);
        const record = isSettingsRecord(raw) ? raw : {};
        this.boothSettings = normalizeBoothSettings(record.booth);
        this.boothPin = normalizeBoothPinRecord(record.boothPin);
        this.recovery = recovery;
        if (recovery) {
            this.save();
        }
    }

    /** The recovery details from construction, or null when the settings file was healthy. */
    getRecovery(): SettingsRecovery | null {
        return this.recovery ? { ...this.recovery } : null;
    }

    get(): LauncherSettings {
        return { ...this.settings };
    }

    update(patch: Partial<LauncherSettings>): LauncherSettings {
        this.settings = normalizeSettings({ ...this.settings, ...patch });
        this.save();
        return this.get();
    }

    getSavesDirectory(): string | null {
        return this.savesDirectory;
    }

    setSavesDirectory(directory: string | null): void {
        this.savesDirectory = directory;
        this.save();
    }

    getBoothSettings(): BoothSettings {
        return {
            ...this.boothSettings,
            audio: { ...this.boothSettings.audio },
        };
    }

    setBoothSettings(settings: BoothSettings): BoothSettings {
        this.boothSettings = normalizeBoothSettings(settings);
        this.save();
        return this.getBoothSettings();
    }

    hasBoothPin(): boolean {
        return this.boothPin !== null;
    }

    setBoothPin(pin: string | null): void {
        this.boothPin = pin === null ? null : hashBoothPin(pin);
        this.save();
    }

    verifyBoothPin(pin: string): boolean {
        return verifyBoothPin(pin, this.boothPin);
    }

    private save(): void {
        writeJsonFileAtomic(this.file, {
            ...this.settings,
            ...(this.savesDirectory ? { savesDirectory: this.savesDirectory } : {}),
            booth: this.boothSettings,
            ...(this.boothPin ? { boothPin: this.boothPin } : {}),
        });
    }
}

function normalizeSavesDirectory(value: unknown): string | null {
    const directory = value && typeof value === "object" ? (value as Record<string, unknown>).savesDirectory : undefined;
    return typeof directory === "string" && path.isAbsolute(directory) ? path.normalize(directory) : null;
}

type SettingsDocument =
    | { status: "missing" }
    | { status: "ok"; value: unknown; text: string }
    | { status: "invalid"; text: string };

function readSettingsDocument(file: string): SettingsDocument {
    let text: string;
    try {
        text = fs.readFileSync(file, "utf-8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return { status: "missing" };
        }
        throw error;
    }
    try {
        return { status: "ok", value: JSON.parse(text), text };
    } catch {
        return { status: "invalid", text };
    }
}

function isSettingsRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasInvalidSavesDirectory(value: Record<string, unknown>): boolean {
    if (!Object.prototype.hasOwnProperty.call(value, "savesDirectory")) {
        return false;
    }
    const directory = value.savesDirectory;
    return directory !== null && (typeof directory !== "string" || !path.isAbsolute(directory));
}

function extractSavesDirectory(text: string): string | null {
    const match = /"savesDirectory"\s*:\s*("(?:\\.|[^"\\])*")/.exec(text);
    if (!match?.[1]) {
        return null;
    }
    try {
        const value: unknown = JSON.parse(match[1]);
        return typeof value === "string" && path.isAbsolute(value) ? path.normalize(value) : null;
    } catch {
        return null;
    }
}

function preserveCorruptSettings(file: string): string {
    const directory = path.dirname(file);
    const stem = path.basename(file);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(directory, `${stem}.corrupt-${stamp}-${randomUUID().slice(0, 8)}`);
    fs.copyFileSync(file, backupPath, fs.constants.COPYFILE_EXCL);
    return backupPath;
}

export class LibraryStateStore {
    private state: LibraryStateFile;

    constructor(private readonly file: string) {
        const raw = readJsonFile<unknown>(file, null);
        this.state = normalizeLibraryState(raw);
    }

    get(gameId: string): GameLibraryState {
        return this.state.games[gameId] ?? { launchCount: 0 };
    }

    recordLaunch(gameId: string, now: string): void {
        const previous = this.get(gameId);
        this.state.games[gameId] = {
            ...previous,
            lastPlayedAt: now,
            launchCount: previous.launchCount + 1,
        };
        this.save();
    }

    setLaunchModeOverride(gameId: string, mode: DefaultLaunchMode | null): void {
        const previous = this.get(gameId);
        const next: GameLibraryState = { ...previous };
        if (mode === null) {
            delete next.launchModeOverride;
        } else {
            next.launchModeOverride = mode;
        }
        this.state.games[gameId] = next;
        this.save();
    }

    forget(gameId: string): void {
        delete this.state.games[gameId];
        this.save();
    }

    all(): Record<string, GameLibraryState> {
        return this.state.games;
    }

    getLayout(): unknown {
        return this.state.layout ?? null;
    }

    setLayout(layout: LibraryLayout): void {
        this.state.layout = layout;
        this.save();
    }

    private save(): void {
        writeJsonFileAtomic(this.file, this.state);
    }
}

function normalizeSettings(value: unknown): LauncherSettings {
    const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
    const mode = record.defaultLaunchMode;
    const theme = record.theme;
    return {
        defaultLaunchMode: mode === "quickStart" ? "quickStart" : "start",
        theme: theme === "light" || theme === "dark" ? theme as ThemePreference : "system",
        liveTiles: typeof record.liveTiles === "boolean" ? record.liveTiles : DEFAULT_LAUNCHER_SETTINGS.liveTiles,
    };
}

function normalizeLibraryState(value: unknown): LibraryStateFile {
    const state: LibraryStateFile = { schemaVersion: 1, games: {} };
    if (!value || typeof value !== "object") {
        return state;
    }
    const layout = (value as { layout?: unknown }).layout;
    if (layout && typeof layout === "object") {
        state.layout = layout;
    }
    const games = (value as { games?: unknown }).games;
    if (!games || typeof games !== "object" || Array.isArray(games)) {
        return state;
    }
    for (const [gameId, raw] of Object.entries(games as Record<string, unknown>)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            continue;
        }
        const record = raw as Record<string, unknown>;
        const launchCount = typeof record.launchCount === "number" && Number.isFinite(record.launchCount)
            ? Math.max(0, Math.trunc(record.launchCount))
            : 0;
        const entry: GameLibraryState = { launchCount };
        if (typeof record.lastPlayedAt === "string" && Number.isFinite(Date.parse(record.lastPlayedAt))) {
            entry.lastPlayedAt = record.lastPlayedAt;
        }
        if (record.launchModeOverride === "start" || record.launchModeOverride === "quickStart") {
            entry.launchModeOverride = record.launchModeOverride;
        }
        state.games[gameId] = entry;
    }
    return state;
}

export const SETTINGS_DEFAULTS = DEFAULT_LAUNCHER_SETTINGS;
