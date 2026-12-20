import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { t } from "./i18n";
import {
    DirectoryLockedError, removeUnderCooperativeLock, rmdirUnderCooperativeLock, withDirectoryLocks,
} from "./directory-lock";
import { quarantineFile, restoreQuarantined } from "./safe-removal";

type Identity = { dev: string; ino: string; size: string; mtimeNs: string };
export type CustodyMarker = {
    createdAt: number;
    createdAtISO: string;
    purpose: "transient" | "preserved";
    reason: string;
    entries: Record<string, Identity>;
};

export const CUSTODY_LIMITS = {
    bytes: 128 * 1024 * 1024,
    directories: 256,
    transientDays: 30,
    preservedDays: 180,
} as const;

export const CUSTODY_PREFIX = ".cleanup-";
const MARKER = "marker.json";
const DAY = 86_400_000;
type RecordOnDisk = { directory: fs.BigIntStats; stamp: fs.BigIntStats; marker: CustodyMarker };
// Notices can refer to a link source even when the destination was never verified.
// Keep these observations in memory, separate from the marker used by the sweeper.
type Observation = { last: Identity; origin: "file" | "linkSource" };
const reminded = new Set<string>();
const inUse = new Map<string, RecordOnDisk & { observations: Map<string, Observation> }>();
let notify: (detail: string) => void = () => {};

export function onRetention(handler: (detail: string) => void): void {
    notify = handler;
}

function stat(file: string): fs.BigIntStats {
    return fs.lstatSync(file, { bigint: true });
}

function identity(s: fs.BigIntStats): Identity {
    return { dev: String(s.dev), ino: String(s.ino), size: String(s.size), mtimeNs: String(s.mtimeNs) };
}

function matches(s: fs.BigIntStats, expected: Identity): boolean {
    return s.isFile() && s.nlink === 1n && String(s.dev) === expected.dev && String(s.ino) === expected.ino &&
        String(s.size) === expected.size && String(s.mtimeNs) === expected.mtimeNs;
}

function checkDirectory(dir: string, expected: fs.BigIntStats): void {
    const s = stat(dir);
    if (!s.isDirectory() || s.dev !== expected.dev || s.ino !== expected.ino) throw new Error(`Directory changed at ${dir}`);
}

function checkMarker(dir: string, record: RecordOnDisk): void {
    checkDirectory(dir, record.directory);
    if (!matches(stat(path.join(dir, MARKER)), identity(record.stamp))) throw new Error(`Marker changed at ${dir}`);
}

export function rememberForNotice(file: string, owner: fs.BigIntStats, origin: Observation["origin"]): void {
    inUse.get(path.dirname(file))?.observations.set(file, { last: identity(owner), origin });
}

function formatIdentity({ dev, ino, size, mtimeNs }: Identity): string {
    return `dev=${dev} ino=${ino} size=${size} mtimeNs=${mtimeNs}`;
}

type SettingsNotice = { file: string; previous: fs.BigIntStats | undefined };

function describe(file: string, current: fs.BigIntStats): string {
    return `${path.resolve(file)} (${formatIdentity(identity(current))})`;
}

function unknown(file: string, error: unknown, history?: string): string {
    const details = [t("errors.currentIdentityUnknown")];
    if (history) details.push(history);
    details.push(String(error));
    return `${path.resolve(file)} (${details.join("; ")})`;
}

// Shared settings are deliberately absent from the scratch deletion allowlist. Only inspect
// prior names inside validated, preserved workspaces. A marker alone proves no file identity.
function* priorNames(file: string, lines: string[]): Generator<string> {
    try {
        for (const dir of listCustody(path.dirname(file))) {
            try {
                const record = readRecord(dir);
                if (record.marker.purpose !== "preserved") continue;
                for (const name of fs.readdirSync(dir)) {
                    if (/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.prior$/.test(name)) {
                        checkMarker(dir, record);
                        yield path.join(dir, name);
                    }
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") lines.push(String(error));
            }
        }
    } catch (error) {
        lines.push(String(error));
    }
}

function retentionDetails(names: string[], settings?: SettingsNotice): string[] {
    const lines: string[] = [];
    let current: fs.BigIntStats | undefined;
    if (settings) {
        const { file, previous } = settings;
        try {
            current = stat(file);
            lines.push(describe(file, current));
        } catch (error) {
            const history = previous && `${t("errors.identityBeforeSave")} ${formatIdentity(identity(previous))}`;
            lines.push(unknown(file, error, history), t("errors.currentLocationUnknown"));
        }
    }
    let missing = current?.isFile() ? current.nlink - 1n : 0n;
    function add(file: string, candidate = false): void {
        const observation = inUse.get(path.dirname(file))?.observations.get(file);
        try {
            const entry = stat(file);
            if (current && missing > 0n && (candidate || observation) && entry.isFile() &&
                entry.dev === current.dev && entry.ino === current.ino && entry.nlink === current.nlink &&
                entry.size === current.size && entry.mtimeNs === current.mtimeNs) {
                lines.push(`${describe(file, entry)} ${t("errors.sameSettingsFile")}`);
                missing--;
            } else if (!candidate) lines.push(describe(file, entry));
        } catch (error) {
            if (candidate) {
                lines.push(`${t("errors.unverifiedSettingsLink")} ${unknown(file, error)}`);
                return;
            }
            const label = t(observation?.origin === "linkSource" ? "errors.lastKnownLinkSource" : "errors.lastKnownIdentity");
            lines.push(unknown(file, error, observation && `${label} ${formatIdentity(observation.last)}`));
        }
    }
    for (const name of names) add(name);
    if (settings && missing > 0n) {
        for (const file of priorNames(settings.file, lines)) {
            add(file, true);
            if (!missing) break;
        }
        if (missing) lines.push(t("errors.otherLinkUnknown"));
    }
    return lines;
}

function sendNotice(reason: string, names: string[], settings?: SettingsNotice): string {
    const detail = [reason, ...retentionDetails(names, settings)].join("\n");
    try {
        notify(detail);
    } catch (error) {
        console.error(detail, error);
    }
    return detail;
}

export function reportRetention(file: string, reason: string, settings?: SettingsNotice): string {
    const names = [file];
    try {
        if (stat(file).isDirectory() && path.basename(file).startsWith(CUSTODY_PREFIX)) {
            for (const name of fs.readdirSync(file)) names.push(path.join(file, name));
        }
    } catch (error) {
        reason += ` (${String(error)})`;
    }
    return sendNotice(reason, names, settings);
}

// Pin the marker before updating it. An interrupted write leaves an invalid marker, which
// disqualifies the entire directory from automatic deletion.
function writeMarker(dir: string, record: RecordOnDisk, create = false): void {
    if (!create) checkMarker(dir, record);
    const file = path.join(dir, MARKER);
    const fd = fs.openSync(file, create ? "wx+" : "r+", 0o600);
    try {
        if (!create && !matches(fs.fstatSync(fd, { bigint: true }), identity(record.stamp))) {
            throw new Error(`Marker changed at ${file}`);
        }
        const bytes = Buffer.from(`${JSON.stringify(record.marker)}\n`);
        if (fs.writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error(`Short marker write at ${file}`);
        fs.ftruncateSync(fd, bytes.length);
        record.stamp = fs.fstatSync(fd, { bigint: true });
        checkMarker(dir, record);
    } finally {
        fs.closeSync(fd);
    }
}

function readRecord(dir: string): RecordOnDisk {
    const directory = stat(dir);
    checkDirectory(dir, directory);
    const file = path.join(dir, MARKER);
    const stamp = stat(file);
    if (!stamp.isFile() || stamp.nlink !== 1n) throw new Error(`Unexpected marker at ${file}`);
    const marker: CustodyMarker = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Number.isSafeInteger(marker.createdAt) || marker.createdAt < 0 ||
        (marker.purpose !== "transient" && marker.purpose !== "preserved") || typeof marker.reason !== "string" ||
        !marker.entries || typeof marker.entries !== "object" || Array.isArray(marker.entries)) {
        throw new Error(`Incomplete marker at ${file}`);
    }
    const record = { directory, stamp, marker };
    checkMarker(dir, record);
    return record;
}

export function readMarker(dir: string): CustodyMarker | undefined {
    try {
        return readRecord(dir).marker;
    } catch {
        return undefined;
    }
}

// Restrict enumeration while a publish is active. Callers hold the cooperative directory
// lock; a same-account process that ignores that lock is outside the cooperative threat model.
export function createCustody(directory: string, reason: string): string {
    return withDirectoryLocks([directory], () => createCustodyLocked(directory, reason));
}

function createCustodyLocked(directory: string, reason: string): string {
    const dir = fs.mkdtempSync(path.join(path.resolve(directory), CUSTODY_PREFIX));
    const createdAt = Date.now();
    const marker: CustodyMarker = {
        createdAt, createdAtISO: new Date(createdAt).toISOString(), purpose: "transient", reason, entries: {},
    };
    const owner = stat(dir);
    try {
        if (process.platform !== "win32") fs.chmodSync(dir, 0o300);
        const record = { directory: owner, stamp: owner, marker };
        writeMarker(dir, record, true);
        inUse.set(dir, { ...record, observations: new Map() });
        return dir;
    } catch (error) {
        checkDirectory(dir, owner);
        if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
        throw new Error(reportRetention(dir, String(error)));
    }
}

export function custodyName(dir: string, suffix: string): string {
    return path.join(dir, `${randomUUID()}${suffix}`);
}

// Register only scratch data whose creating descriptor or verified source is known.
// An interrupted capture of a shared file must always survive a sweep.
// A predictable marker path must not reveal the private, unlistable names.
function entryKey(name: string): string {
    return createHash("sha256").update(name).digest("hex");
}

export function recordScratch(file: string, owner: fs.BigIntStats): void {
    const dir = path.dirname(file);
    withDirectoryLocks([path.dirname(dir)], () => {
        const record = inUse.get(dir);
        if (!record) throw new Error(`Inactive custody at ${dir}`);
        rememberForNotice(file, owner, "file");
        record.marker.entries[entryKey(path.basename(file))] = identity(owner);
        writeMarker(dir, record);
    });
}

function removeVerified(file: string, verify: (stat: fs.BigIntStats) => boolean, label: string): void {
    const quarantined = quarantineFile(file);
    if (!verify(quarantined.stat)) {
        throw new Error(`${label} changed at ${file}; retained at ${quarantined.path}`);
    }
    try {
        removeUnderCooperativeLock(quarantined.path);
    } catch (error) {
        let detail = String(error);
        if (fs.lstatSync(quarantined.path, { throwIfNoEntry: false })) {
            try {
                if (!restoreQuarantined(quarantined)) {
                    detail += `; original name is occupied; retained at ${quarantined.path}`;
                }
            } catch (restoreError) {
                detail += `; restore failed: ${String(restoreError)}; retained at ${quarantined.path}`;
            }
        }
        throw new Error(detail);
    }
}

function finish(dir: string, record: RecordOnDisk): void {
    checkMarker(dir, record);
    removeVerified(path.join(dir, MARKER), stat => matches(stat, identity(record.stamp)), "Marker");
    checkDirectory(dir, record.directory);
    rmdirUnderCooperativeLock(dir);
}

function preserve(dir: string, record: RecordOnDisk, reason: string, settings?: SettingsNotice): string {
    try {
        record.marker.purpose = "preserved";
        record.marker.reason = reason;
        writeMarker(dir, record);
    } catch (error) {
        reason += ` (${String(error)})`;
    }
    return reportRetention(dir, reason, settings);
}

export function closeCustody(dir: string, reason: string, settings?: SettingsNotice): string | undefined {
    try {
        return withDirectoryLocks([path.dirname(dir)], () => closeCustodyLocked(dir, reason, settings));
    } catch (error) {
        if (!(error instanceof DirectoryLockedError)) throw error;
        inUse.delete(dir);
        return reportRetention(dir, `${reason} (${String(error)})`, settings);
    }
}

function closeCustodyLocked(dir: string, reason: string, settings?: SettingsNotice): string | undefined {
    const record = inUse.get(dir);
    if (!record) throw new Error(`Inactive custody at ${dir}`);
    try {
        checkDirectory(dir, record.directory);
        if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
        if (fs.readdirSync(dir).some(name => name !== MARKER)) return preserve(dir, record, reason, settings);
        finish(dir, record);
        return settings ? sendNotice(reason, [], settings) : undefined;
    } catch (error) {
        return reportRetention(dir, `${reason} (${String(error)})`, settings);
    } finally {
        inUse.delete(dir);
    }
}

export function reportInterrupted(dir: string, reason: string): string {
    try {
        return withDirectoryLocks([path.dirname(dir)], () => reportInterruptedLocked(dir, reason));
    } catch (error) {
        if (!(error instanceof DirectoryLockedError)) throw error;
        return reportRetention(dir, `${reason} (${String(error)})`);
    }
}

function reportInterruptedLocked(dir: string, reason: string): string {
    try {
        const record = readRecord(dir);
        if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
        return preserve(dir, record, reason);
    } catch (error) {
        return reportRetention(dir, `${reason} (${String(error)})`);
    }
}

export function listCustody(directory: string): string[] {
    try {
        return fs.readdirSync(directory).filter(name => name.startsWith(CUSTODY_PREFIX))
            .map(name => path.resolve(directory, name))
            .filter(dir => !inUse.has(dir) && fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
}

function entries(dir: string, record: RecordOnDisk): string[] {
    checkMarker(dir, record);
    const files = fs.readdirSync(dir).filter(name => name !== MARKER);
    for (const name of files) checkEntry(dir, record, name);
    return files;
}

function checkEntry(dir: string, record: RecordOnDisk, name: string): void {
    const expected = record.marker.entries[entryKey(name)];
    const file = path.join(dir, name);
    if (!expected || !matches(stat(file), expected)) throw new Error(`Unrecognized file at ${file}`);
}

/** Called after resolving the active settings file, under the cooperative directory lock. */
export function sweepCustody(directory: string, now = Date.now()): { removed: string[]; preserved: string[] } {
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return { removed: [], preserved: [] };
    try {
        return withDirectoryLocks([directory], () => sweepCustodyLocked(directory, now));
    } catch (error) {
        if (!(error instanceof DirectoryLockedError)) throw error;
        let preserved: string[] = [];
        try { preserved = listCustody(directory); } catch { /* report the parent anyway */ }
        reportRetention(directory, String(error));
        return { removed: [], preserved };
    }
}

function sweepCustodyLocked(directory: string, now: number): { removed: string[]; preserved: string[] } {
    const removed: string[] = [];
    const preserved: string[] = [];
    const candidates: { dir: string; record: RecordOnDisk; size: number }[] = [];
    const unreadable: { dir: string; time: number; reason: string }[] = [];
    for (const dir of listCustody(directory)) {
        let record: RecordOnDisk | undefined;
        try {
            record = readRecord(dir);
            if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
            const { marker } = record;
            if (marker.purpose === "preserved") {
                preserved.push(dir);
                if (now - marker.createdAt >= CUSTODY_LIMITS.preservedDays * DAY && !reminded.has(dir)) {
                    reportRetention(dir, marker.reason);
                    reminded.add(dir);
                }
                continue;
            }
            const size = entries(dir, record).reduce((sum, name) => sum + Number(record!.marker.entries[entryKey(name)]!.size), 0);
            candidates.push({ dir, record, size });
        } catch (error) {
            preserved.push(dir);
            if (record) preserve(dir, record, String(error));
            else {
                const time = fs.lstatSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? now;
                unreadable.push({ dir, time, reason: String(error) });
            }
        }
    }
    // Fall back to directory time for ordering notices only. An unreadable marker
    // gives us no evidence that any entry is ours to remove.
    unreadable.sort((a, b) => a.time - b.time);
    for (const entry of unreadable) reportRetention(entry.dir, entry.reason);
    candidates.sort((a, b) => a.record.marker.createdAt - b.record.marker.createdAt);
    let bytes = candidates.reduce((total, entry) => total + entry.size, 0);
    let count = candidates.length;
    for (const { dir, record, size } of candidates) {
        if (now - record.marker.createdAt < CUSTODY_LIMITS.transientDays * DAY &&
            bytes <= CUSTODY_LIMITS.bytes && count <= CUSTODY_LIMITS.directories) break;
        let moved: string | undefined;
        let owned = false;
        try {
            // Take the candidate out of the shared listing atomically, then verify the
            // directory object and every registered entry again at the private name.
            const target = path.join(path.dirname(dir), `${CUSTODY_PREFIX}${randomUUID()}`);
            fs.renameSync(dir, target);
            moved = target;
            const directory = stat(moved);
            if (!directory.isDirectory() || directory.dev !== record.directory.dev ||
                directory.ino !== record.directory.ino) {
                throw new Error(`Directory changed at ${dir}`);
            }
            owned = true;
            for (const name of entries(moved, record)) {
                const expected = record.marker.entries[entryKey(name)];
                if (!expected) throw new Error(`Unrecognized file at ${path.join(moved, name)}`);
                removeVerified(path.join(moved, name), stat => matches(stat, expected), "File");
            }
            finish(moved, record);
            removed.push(dir);
        } catch (error) {
            let kept = moved ?? dir;
            if (moved) {
                try {
                    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
                        fs.renameSync(moved, dir);
                        kept = dir;
                    }
                } catch {
                    // Keep the private name when the original cannot be restored safely.
                }
            }
            preserved.push(kept);
            let reason = String(error);
            if (moved && kept !== moved) reason = reason.split(moved).join(kept);
            if (owned || !moved) preserve(kept, record, reason);
            else reportRetention(kept, reason);
        }
        bytes -= size;
        count--;
    }
    return { removed, preserved };
}
