import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { t } from "./i18n";
import {
    closeCustody, createCustody, custodyName, listCustody, recordScratch, rememberForNotice,
    reportInterrupted, reportRetention, sweepCustody,
} from "./custody";
import { captureFile, OutsideLinkError, releaseLinked, RetainedFileError } from "./file-cleanup";
import { withDirectoryLocks } from "./directory-lock";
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

/** Library state is best-effort. Settings require a confirmed version before publication. */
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

export class SettingsCommittedError extends Error {
    constructor(message: string, readonly version: SettingsVersion) {
        super(message);
    }
}
export class SettingsUnconfirmedError extends Error {
    constructor(message: string, readonly directoryUnknown = false) {
        super(message);
    }
}

function matchesFile(file: string, owner: fs.BigIntStats): boolean {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return !!stat && stat.isFile() && stat.dev === owner.dev && stat.ino === owner.ino;
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// Read the same path as startup. An exclusive link may have taken effect even if it threw.
function readSettings(file: string): Buffer | undefined {
    try {
        return fs.readFileSync(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !fs.lstatSync(file, { throwIfNoEntry: false })) {
            return undefined;
        }
        throw error;
    }
}

function inspectSettings(file: string, errors: string[]): Buffer | undefined {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            return readSettings(file);
        } catch (error) {
            if (!attempt) errors.push(`Could not read ${file}: ${describe(error)}`);
        }
    }
    // An independent open also works when whole-file reads or metadata lookups fail.
    const fd = fs.openSync(file, "r");
    try {
        const blocks: Buffer[] = [];
        for (;;) {
            const block = Buffer.allocUnsafe(8192);
            const length = fs.readSync(fd, block);
            if (!length) return Buffer.concat(blocks);
            blocks.push(block.subarray(0, length));
        }
    } finally {
        fs.closeSync(fd);
    }
}

// The version belongs to the bytes from which the in-memory settings were derived.
type SettingsVersion = { owner: fs.BigIntStats; bytes: Buffer };

class SettingsChangedError extends Error {}

function sameVersion(actual: fs.BigIntStats, expected: fs.BigIntStats): boolean {
    return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino &&
        actual.size === expected.size && actual.mtimeNs === expected.mtimeNs && actual.mode === expected.mode;
}

function verify(file: string, version: SettingsVersion, links?: bigint, errors?: string[]): void {
    const current = fs.lstatSync(file, { bigint: true });
    const check = (stat: fs.BigIntStats) => {
        if (!sameVersion(stat, version.owner)) throw new SettingsChangedError(`Settings changed at ${file}`);
        if (links !== undefined && stat.nlink !== links) throw new OutsideLinkError(`Outside link to ${file}`);
    };
    check(current);
    const bytes = errors ? inspectSettings(file, errors) : fs.readFileSync(file);
    if (!bytes?.equals(version.bytes)) throw new SettingsChangedError(`Settings changed at ${file}`);
    check(fs.lstatSync(file, { bigint: true }));
}

function loadVersion(file: string): SettingsVersion | undefined {
    const owner = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    const bytes = inspectSettings(file, []);
    if (!owner && !bytes) return undefined;
    if (!owner?.isFile() || !bytes || !sameVersion(fs.lstatSync(file, { bigint: true }), owner)) {
        throw new SettingsChangedError(`Settings changed at ${file}`);
    }
    return { owner, bytes };
}

function discardTemporary(file: string, owner: fs.BigIntStats, data: Buffer, complete: boolean): void {
    const custody = path.dirname(file);
    rememberForNotice(file, owner, "file");
    const held = custodyName(custody, ".discard");
    const options = { custody, strictLinks: true, releaseOnReclaim: true };
    function verifyDisposable(slot: string): void {
        if (complete) return verify(slot, { owner, bytes: data });
        if (!sameVersion(fs.lstatSync(slot, { bigint: true }), owner) ||
            (process.platform !== "win32" && (owner.mode & 0o222n) !== 0n)) {
            throw new Error(`Unconfirmed settings temporary: ${file}`);
        }
    }
    const errors: string[] = [];
    function dispose(name: string, destination?: string): void {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                if (!matchesFile(name, owner)) return;
                if (attempt) verifyDisposable(name);
                captureFile(name, verifyDisposable, { ...options, ...(destination ? { destination } : {}), verifyDisposable });
                return;
            } catch (error) {
                errors.push(describe(error));
                if (error instanceof OutsideLinkError) throw new OutsideLinkError(errors.join("; "));
                if (error instanceof RetainedFileError) throw new RetainedFileError(errors.join("; "));
            }
        }
    }
    dispose(file, complete ? held : undefined);
    if (complete) dispose(held);
    if (errors.length) throw new Error(`Could not clean ${file} via ${held}: ${errors.join("; ")}`);
}

// A failed exclusive link may have installed the candidate. Keep the reader pinned across
// publication so a path read failure can be reconciled without replacing another writer.
function confirmPublication(file: string, reader: number, version: SettingsVersion, errors: string[]): boolean {
    let ours: boolean | undefined;
    try {
        ours = matchesFile(file, version.owner);
    } catch (error) {
        errors.push(describe(error));
    }
    let bytes: Buffer | undefined;
    try {
        bytes = inspectSettings(file, errors);
        if (!bytes && ours === false) return false;
        if (ours && !matchesFile(file, version.owner)) ours = false;
    } catch (error) {
        errors.push(describe(error));
        function identify(): fs.BigIntStats {
            try {
                return fs.statSync(file, { bigint: true });
            } catch (error) {
                errors.push(describe(error));
                return fs.lstatSync(file, { bigint: true });
            }
        }
        const before = identify();
        bytes = fs.readFileSync(reader);
        if (!sameVersion(before, version.owner) || !sameVersion(identify(), version.owner)) {
            throw new Error(`Could not verify settings at ${file}`);
        }
        ours ??= true;
    }
    if (!ours || !bytes?.equals(version.bytes) || !sameVersion(fs.fstatSync(reader, { bigint: true }), version.owner)) {
        throw new SettingsChangedError(`Settings changed at ${file}`);
    }
    return true;
}

function installSettings(file: string, data: string, previous: SettingsVersion | undefined,
    defer: (release: () => void) => void, beforeCommit?: () => void): SettingsVersion {
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true });
    return withDirectoryLocks([directory], () => installSettingsLocked(file, data, previous, defer, beforeCommit));
}

function installSettingsLocked(file: string, data: string, previous: SettingsVersion | undefined,
    defer: (release: () => void) => void, beforeCommit?: () => void): SettingsVersion {
    const directory = path.dirname(file);
    const custody = createCustody(directory, `Publishing ${file}`);
    const temporary = custodyName(custody, ".tmp");
    const prior = custodyName(custody, ".prior");
    const guarded = process.platform !== "win32";
    const errors: string[] = [];
    const bytes = Buffer.from(data);
    let fd: number | undefined;
    let reader: number | undefined;
    let owner: fs.BigIntStats | undefined;
    let written = false;
    let installed: SettingsVersion | undefined;
    let uncertain = false;
    let conflict = false;
    let isolated = false;
    let temporaryExposed = false;
    let linked: { name: string; version: SettingsVersion } | undefined;
    const parent = fs.lstatSync(custody, { bigint: true });
    try {
        fd = fs.openSync(temporary, "wx", guarded ? 0o400 : 0o666);
        owner = fs.fstatSync(fd, { bigint: true });
        if (!matchesFile(temporary, owner) || owner.size !== 0n) throw new Error(`Settings temporary changed: ${temporary}`);
        try {
            fs.writeFileSync(fd, data);
            owner = fs.fstatSync(fd, { bigint: true });
            if (owner.size !== BigInt(bytes.length)) throw new Error(`Incomplete settings write: ${temporary}`);
            written = true;
        } finally {
            if (!written) owner = fs.fstatSync(fd, { bigint: true });
        }
        if (guarded) fs.fchmodSync(fd, 0o666 & ~process.umask());
        owner = fs.fstatSync(fd, { bigint: true });
        const candidate = { owner, bytes };
        verify(temporary, candidate, 1n);
        recordScratch(temporary, owner);
        reader = fs.openSync(temporary, "r");
        beforeCommit?.();
        verify(temporary, candidate, 1n);
        uncertain = true;
        if (previous) {
            captureFile(file, slot => verify(slot, previous), { custody, destination: prior, strictLinks: true });
            isolated = true;
            verify(prior, previous, 1n);
        }
        verify(temporary, candidate, 1n);
        try {
            fs.linkSync(temporary, file);
        } catch (error) {
            errors.push(`Could not publish ${temporary} to ${file}: ${describe(error)}`);
            if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                conflict = true;
                throw error;
            }
        }
        linked = { name: temporary, version: candidate };
        if (!confirmPublication(file, reader, candidate, errors)) {
            uncertain = !!previous;
            throw new Error(`Settings publication failed at ${file}`);
        }
        installed = candidate;
        uncertain = false;
        releaseLinked(temporary, file, () => verify(temporary, candidate));
        linked = undefined;
        if (previous) {
            const check = (slot: string) => verify(slot, previous);
            captureFile(prior, check, { custody, strictLinks: true, verifyDisposable: check });
        }
    } catch (error) {
        errors.push(describe(error));
        // A competing writer may have selected a different directory even on a theme-only edit.
        if (uncertain && ((previous && !isolated) || error instanceof SettingsChangedError)) conflict = true;
        temporaryExposed = error instanceof OutsideLinkError && (!uncertain || isolated);
        if (!installed && previous && isolated) {
            try {
                verify(prior, previous, 1n);
                fs.linkSync(prior, file);
                linked = { name: prior, version: previous };
                verify(file, previous, 2n, errors);
                releaseLinked(prior, file, () => verify(prior, previous));
                linked = undefined;
                uncertain = false;
            } catch (restoreError) {
                if ((restoreError as NodeJS.ErrnoException).code === "EEXIST" && linked?.name !== temporary) conflict = true;
                errors.push(`Restoring ${prior} to ${file}: ${describe(restoreError)}`);
            }
        }
        // Publication or restoration may have succeeded just before the path became
        // unreadable. Retry only the private release, after proving both names again.
        if (linked && !temporaryExposed) {
            const { name, version } = linked;
            defer(() => {
                const current = fs.lstatSync(custody, { bigint: true });
                if (!current.isDirectory() || parent.dev !== current.dev || parent.ino !== current.ino) return;
                verify(file, version, 2n);
                releaseLinked(name, file, () => verify(name, version, 2n));
            });
        }
    } finally {
        if (!installed && fd !== undefined && !temporaryExposed) {
            try {
                discardTemporary(temporary, owner ?? fs.fstatSync(fd, { bigint: true }), bytes, written);
            } catch (error) {
                errors.push(`Check ${temporary}: ${describe(error)}`);
            }
        }
        for (const handle of [reader, fd]) {
            if (handle === undefined) continue;
            try {
                fs.closeSync(handle);
            } catch (error) {
                errors.push(`Closing settings for ${file}: ${describe(error)}`);
            }
        }
        const reason = errors.join("; ") || `Publishing ${file}`;
        const detail = closeCustody(custody, reason, uncertain ? { file, previous: previous?.owner } : undefined);
        if (detail) errors.splice(0, errors.length, detail);
    }
    if (uncertain) throw new SettingsUnconfirmedError(`${t("errors.settingsUnconfirmed", { file })} ${errors.join("; ")}`, conflict);
    if (!installed) throw new Error(errors.join("; "));
    if (errors.length) throw new SettingsCommittedError(errors.join("; "), installed);
    return installed;
}

export class SettingsStore {
    private settings!: LauncherSettings;
    private version: SettingsVersion | undefined;
    private retryRelease: (() => void) | undefined;
    private missingNotice: string | undefined;
    /**
     * A save directory the player chose, absolute, or null for the default. Kept out of
     * `LauncherSettings` because it is never patched from the page: changing it moves files and is
     * a host flow of its own.
     */
    private savesDirectory!: string | null;
    private boothSettings!: BoothSettings;
    /**
     * The booth exit password as a salted hash. It never leaves the host, so it is not part of
     * `BoothSettings`, which the launcher page receives.
     */
    private boothPin!: BoothPinRecord | null;
    private recovery: SettingsRecovery | null = null;

    // A failed publication can leave the record uncertain even when both versions
    // select the same save directory. Only a pending directory blocks save I/O.
    private pending: "directory" | "settings" | "pin" | null = "directory";

    constructor(
        private readonly file: string,
        private readonly defaultDirectory?: string,
        private readonly applyTheme?: (theme: LauncherSettings["theme"]) => void,
    ) {
        this.load(null);
        let loaded: SettingsDocument;
        try {
            this.version = loadVersion(file);
            loaded = readSettingsDocument(file, this.version);
        } catch {
            // Startup I/O failures stay on the existing recovery path. Do not misclassify an
            // unreadable settings file as corrupt JSON or overwrite it.
            loaded = { status: "missing" };
        }
        let raw: unknown = null;
        let recoveredSavesDirectory: string | null = null;
        if (loaded.status === "invalid") {
            this.recovery = {
                backupPath: preserveCorruptSettings(file),
                recoveredSavesDirectory: extractSavesDirectory(loaded.text),
            };
            recoveredSavesDirectory = this.recovery.recoveredSavesDirectory;
        } else if (loaded.status === "ok") {
            if (!isSettingsRecord(loaded.value)) {
                this.recovery = {
                    backupPath: preserveCorruptSettings(file),
                    recoveredSavesDirectory: null,
                };
            } else {
                raw = loaded.value;
                if (hasInvalidSavesDirectory(loaded.value)) {
                    this.recovery = {
                        backupPath: preserveCorruptSettings(file),
                        recoveredSavesDirectory: null,
                    };
                }
            }
        }
        this.version = undefined;
        this.load(raw);
        if (recoveredSavesDirectory) this.savesDirectory = recoveredSavesDirectory;
        if (this.recovery) {
            // The damaged file still occupies the target name. Pin it as the previous version so
            // the exclusive-link publication can replace it without overwriting it silently.
            this.version = loadVersion(file);
            this.save({}, undefined, true);
        }
        if (!this.confirmSettings()) this.applyTheme?.(this.settings.theme);
    }

    /** Recovery details from construction, or null when the settings file was healthy. */
    getRecovery(): SettingsRecovery | null {
        return this.recovery ? { ...this.recovery } : null;
    }

    confirmDirectory(): boolean {
        return this.pending !== "directory" || this.confirmSettings();
    }

    // A missing name during publication is ambiguous. Resolve it before starting any sweep.
    confirmSettings(): boolean {
        if (!this.pending) return true;
        let version: SettingsVersion | undefined;
        try {
            version = loadVersion(this.file);
            if (!version) {
                const dirs = listCustody(path.dirname(this.file));
                if (dirs.length || this.version) {
                    this.pending = "directory";
                    this.missingNotice ??= (dirs.length ? dirs : [this.file]).map(dir =>
                        reportInterrupted(dir, t("errors.settingsMissing", { file: this.file }))).join("\n");
                    return false;
                }
            }
        } catch {
            return false;
        }
        const data = version?.bytes;
        let raw: unknown = null;
        if (data) {
            try {
                raw = JSON.parse(data.toString("utf8"));
            } catch {
                return false;
            }
        }
        this.load(raw);
        this.version = version;
        this.missingNotice = undefined;
        this.pending = null;
        this.sweep();
        this.applyTheme?.(this.settings.theme);
        return true;
    }

    private sweep(): void {
        try {
            sweepCustody(path.dirname(this.file));
        } catch (error) {
            reportRetention(path.dirname(this.file), describe(error));
        }
    }

    pauseReason(): string {
        return this.missingNotice ? `${t("errors.savesPaused")} ${this.missingNotice}` : t("errors.savesPaused");
    }

    private requireSettings(): void {
        if (!this.confirmSettings()) {
            throw new SettingsUnconfirmedError(this.pending === "directory" ? this.pauseReason() : t("errors.settingsUnavailable"));
        }
    }

    private load(raw: unknown): void {
        this.settings = normalizeSettings(raw);
        this.savesDirectory = normalizeSavesDirectory(raw);
        const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
        this.boothSettings = normalizeBoothSettings(record.booth);
        this.boothPin = normalizeBoothPinRecord(record.boothPin);
    }

    get(): LauncherSettings {
        this.confirmSettings();
        return { ...this.settings };
    }

    update(patch: Partial<LauncherSettings>): LauncherSettings {
        this.requireSettings();
        this.save({ settings: normalizeSettings({ ...this.settings, ...patch }) });
        return this.get();
    }

    getSavesDirectory(): string | null {
        this.confirmDirectory();
        return this.savesDirectory;
    }

    setSavesDirectory(directory: string | null, beforeCommit?: () => void): void {
        this.save({ directory }, beforeCommit);
    }

    getBoothSettings(): BoothSettings {
        this.confirmSettings();
        return {
            ...this.boothSettings,
            audio: { ...this.boothSettings.audio },
        };
    }

    setBoothSettings(settings: BoothSettings): BoothSettings {
        this.save({ booth: normalizeBoothSettings(settings) });
        return this.getBoothSettings();
    }

    hasBoothPin(): boolean {
        this.confirmSettings();
        return this.boothPin !== null;
    }

    setBoothPin(pin: string | null): void {
        this.save({ pin: pin === null ? null : hashBoothPin(pin) });
    }

    verifyBoothPin(pin: string): boolean {
        // An active booth can still exit during an unrelated preference write failure.
        if (!this.confirmSettings() && this.pending !== "settings") return false;
        return verifyBoothPin(pin, this.boothPin);
    }

    private save(patch: {
        settings?: LauncherSettings;
        directory?: string | null;
        booth?: BoothSettings;
        pin?: BoothPinRecord | null;
    }, beforeCommit?: () => void, recovering = false): void {
        if (!recovering) this.requireSettings();
        const { settings = this.settings, directory = this.savesDirectory,
            booth = this.boothSettings, pin = this.boothPin } = patch;
        const data = `${JSON.stringify({
            ...settings,
            ...(directory ? { savesDirectory: directory } : {}),
            booth,
            ...(pin ? { boothPin: pin } : {}),
        }, null, 2)}\n`;
        let warning: SettingsCommittedError | undefined;
        try {
            if (this.retryRelease) {
                try {
                    this.retryRelease();
                } catch {
                    // The original warning identifies the retained files. A new write
                    // must still pass the same version and link checks as any other.
                }
                this.retryRelease = undefined;
            }
            this.version = installSettings(this.file, data, this.version, release => { this.retryRelease = release; }, beforeCommit);
        } catch (error) {
            const next = directory ?? this.defaultDirectory;
            const current = this.savesDirectory ?? this.defaultDirectory;
            const changed = next && current ? path.resolve(next) !== path.resolve(current) : next !== current;
            if (error instanceof SettingsUnconfirmedError) {
                this.pending = changed || error.directoryUnknown ? "directory" : patch.pin !== undefined ? "pin" : "settings";
                if (this.pending !== "directory") throw error;
                throw new SettingsUnconfirmedError(`${error.message}. ${t("errors.savesPaused")}`);
            }
            if (!(error instanceof SettingsCommittedError)) throw error;
            this.version = error.version;
            warning = error;
        }
        this.sweep();
        this.settings = settings;
        this.savesDirectory = directory;
        this.boothSettings = booth;
        this.boothPin = pin;
        if (patch.settings) this.applyTheme?.(settings.theme);
        if (warning) throw warning;
    }
}

type SettingsDocument =
    | { status: "missing" }
    | { status: "ok"; value: unknown; text: string }
    | { status: "invalid"; text: string };

function readSettingsDocument(file: string, version?: SettingsVersion): SettingsDocument {
    let text: string;
    try {
        text = version ? version.bytes.toString("utf8") : fs.readFileSync(file, "utf-8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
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
    if (!Object.prototype.hasOwnProperty.call(value, "savesDirectory")) return false;
    const directory = value.savesDirectory;
    return directory !== null && (typeof directory !== "string" || !path.isAbsolute(directory));
}

function extractSavesDirectory(text: string): string | null {
    const match = /"savesDirectory"\s*:\s*("(?:\\.|[^"\\])*")/.exec(text);
    if (!match?.[1]) return null;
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

function normalizeSavesDirectory(value: unknown): string | null {
    const directory = value && typeof value === "object" ? (value as Record<string, unknown>).savesDirectory : undefined;
    return typeof directory === "string" && path.isAbsolute(directory) ? path.normalize(directory) : null;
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
