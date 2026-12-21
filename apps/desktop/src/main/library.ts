import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
    extractPlayerPackage,
    readPlayerPackage,
    type PlayerPackageReadResult,
} from "@narraleaf/player-format/node";
import {
    missingPlayerRuntimeFiles,
    PlayerPackageError as PackageError,
} from "@narraleaf/player-format";
import {
    parsePlayerGameManifest,
    PLAYER_HOST_API_VERSION,
    PLAYER_PACKAGE_EXTENSION,
    type PlayerGameManifest,
} from "@narraleaf/player-protocol";
import type {
    GameVersion,
    InstallAction,
    InstallReport,
    LauncherError,
} from "@narraleaf/player-launcher-protocol";
import type { PlayerPaths } from "./paths";
import { t } from "./i18n";
import { saveError, SaveStoreError } from "./save-errors";
import type { SaveStoreRegistry } from "./save-store";
import { writeJsonFileAtomic } from "./state";

/**
 * The installed-game directory.
 *
 *     games/<publisher>__<game>/
 *         current.json                    which version dir is live
 *         versions/<version>-<suffix>/    the extracted package
 *
 * Installing extracts to a staging directory and renames it into place, so a crash mid-install
 * leaves the previous version playable. Old version directories are left for the next launch to
 * clean up, which keeps a currently running game's files from disappearing under it.
 */

export type CurrentInstall = {
    schemaVersion: 1;
    gameId: string;
    version: string;
    /** Directory name inside `versions/`; not a path, so it cannot escape. */
    installId: string;
    installedAt: string;
    packageName: string;
    packageBytes: number;
    /**
     * The publisher key that signed the installed package, or null for an unsigned one. Updates
     * are checked against it: this is the "trust on first use" pin.
     */
    signer: InstallSigner | null;
};

export type InstallSigner = {
    publicKey: string;
    fingerprint: string;
};

/** One entry in `versions.json`: an extracted version kept for a quick switch back. */
type VersionRecord = {
    installId: string;
    version: string;
    installedAt: string;
    packageName: string;
    packageBytes: number;
    signer: InstallSigner | null;
};

/** Versions kept per game, the live one included. Older ones are pruned on install. */
const VERSION_RETENTION = 5;

/**
 * How the incoming package's signature relates to the installed one's.
 * - `same`: both signed by one key.
 * - `added`: the installed copy is unsigned, the incoming one is signed.
 * - `changed`: both signed, by different keys.
 * - `removed`: the installed copy is signed, the incoming one is not.
 * - `none`: neither is signed.
 */
export type SignatureChange = "same" | "added" | "changed" | "removed" | "none";

export type InstallGameFacts = { title: string; author: string; version: string };

type PackageSnapshot = {
    directory: string;
    path: string;
    sha256: string;
};

export type InstalledGame = {
    gameId: string;
    gameDir: string;
    installDir: string;
    current: CurrentInstall;
    manifest: PlayerGameManifest;
};

export type InstallPrompts = {
    /**
     * Ask before replacing an installed version. Called with `conflict: true` when the incoming
     * package names a different author or title for the same gameId - the case the spec says must
     * never silently overwrite - or when its signature does not continue the installed one's.
     * Matching signatures clear the conflict: the same key may rename its own game.
     */
    confirmReplace(input: {
        existing: InstallGameFacts & { fingerprint: string | null };
        incoming: InstallGameFacts & { fingerprint: string | null };
        conflict: boolean;
        signature: SignatureChange;
    }): Promise<boolean>;
    /**
     * Ask before installing a new game whose publisher segment already belongs to a signed game,
     * when the incoming package is signed by another key or not signed at all.
     */
    confirmPublisher(input: {
        incoming: InstallGameFacts & { fingerprint: string | null };
        publisher: string;
        known: { title: string; fingerprint: string };
    }): Promise<boolean>;
};

export type IconVariant = "tile" | "wide" | "large";

export function gameStorageKey(gameId: string): string {
    const [publisher = "", game = ""] = gameId.replace(/^@/, "").split("/");
    return `${publisher}__${game}`;
}

/** `<publisher>.<game>.game.localhost`; each game gets its own origin on the local server. */
export function gameHostname(gameId: string): string {
    const [publisher = "", game = ""] = gameId.replace(/^@/, "").split("/");
    return `${publisher}.${game}.game.localhost`;
}

export function gameIdFromHostname(hostname: string): string | null {
    const labels = hostname.toLowerCase().split(".");
    if (labels.length !== 4 || labels[2] !== "game" || labels[3] !== "localhost") {
        return null;
    }
    const [publisher, game] = labels;
    if (!publisher || !game) {
        return null;
    }
    return `@${publisher}/${game}`;
}

export class GameLibrary {
    constructor(private readonly paths: PlayerPaths) {}

    get gamesDir(): string {
        return this.paths.gamesDir;
    }

    list(): InstalledGame[] {
        const games: InstalledGame[] = [];
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(this.paths.gamesDir, { withFileTypes: true });
        } catch {
            return games;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                continue;
            }
            const game = this.read(path.join(this.paths.gamesDir, entry.name));
            if (game) {
                games.push(game);
            }
        }
        return games.sort((left, right) => left.manifest.title.localeCompare(right.manifest.title));
    }

    get(gameId: string): InstalledGame | null {
        return this.read(this.gameDir(gameId));
    }

    async installFile(file: string, prompts: InstallPrompts): Promise<InstallReport> {
        if (path.extname(file).toLowerCase() !== PLAYER_PACKAGE_EXTENSION) {
            return {
                ok: false,
                file,
                error: { code: "invalid_argument", message: t("errors.choosePackage") },
            };
        }
        let snapshot: PackageSnapshot;
        try {
            snapshot = await this.preparePackageSnapshot(file);
        } catch (error) {
            return { ok: false, file, error: toLauncherError(error, t("errors.readPackage")) };
        }
        try {
            return await this.installSnapshot(file, snapshot, prompts);
        } finally {
            fs.rmSync(snapshot.directory, { recursive: true, force: true });
        }
    }

    /**
     * Copy the package before showing any prompt. The private copy is what gets read, judged by
     * the player and extracted, so the bytes cannot change between those steps. The original path
     * is hashed again after the prompt to make a swap visible instead of silently installing the
     * approved copy under a changed source file.
     */
    private async preparePackageSnapshot(file: string): Promise<PackageSnapshot> {
        const sourceDigest = await fileDigest(file);
        const directory = fs.mkdtempSync(path.join(this.paths.dataDir, ".package-"));
        const snapshotPath = path.join(directory, `package${PLAYER_PACKAGE_EXTENSION}`);
        try {
            fs.copyFileSync(
                file,
                snapshotPath,
                fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE,
            );
            const snapshotDigest = await fileDigest(snapshotPath);
            if (snapshotDigest !== sourceDigest) {
                throw packageChangedError();
            }
            return { directory, path: snapshotPath, sha256: snapshotDigest };
        } catch (error) {
            fs.rmSync(directory, { recursive: true, force: true });
            throw error;
        }
    }

    private async installSnapshot(
        file: string,
        snapshot: PackageSnapshot,
        prompts: InstallPrompts,
    ): Promise<InstallReport> {
        let read: PlayerPackageReadResult;
        try {
            read = await readPlayerPackage(snapshot.path);
        } catch (error) {
            return { ok: false, file, error: toLauncherError(error, t("errors.readPackage")) };
        }
        if (read.manifest.hostApi > PLAYER_HOST_API_VERSION) {
            return {
                ok: false,
                file,
                error: {
                    code: "unsupported",
                    message: `这个游戏需要更新的 NarraLeaf Player（Host API ${read.manifest.hostApi}）`,
                },
            };
        }
        const missingFiles = missingPlayerRuntimeFiles(read.index, read.manifest);
        if (missingFiles.length > 0) {
            return {
                ok: false,
                file,
                error: {
                    code: "invalid_argument",
                    message: t("errors.missingRuntime", { files: missingFiles.join(", ") }),
                },
            };
        }

        const gameDir = this.gameDir(read.manifest.gameId);
        const existing = this.read(gameDir);
        const signer: InstallSigner | null = read.signer
            ? { publicKey: read.signer.publicKey, fingerprint: read.signer.fingerprint }
            : null;
        const incoming = {
            title: read.manifest.title,
            author: read.manifest.author,
            version: read.manifest.version,
            fingerprint: signer?.fingerprint ?? null,
        };
        const cancelled: InstallReport = {
            ok: false,
            file,
            error: { code: "cancelled", message: t("errors.cancelled") },
        };
        if (existing) {
            const signature = signatureChange(existing.current.signer, signer);
            const conflict = signature === "changed" || signature === "removed"
                || (signature !== "same"
                    && (existing.manifest.author !== read.manifest.author
                        || existing.manifest.title !== read.manifest.title));
            const replace = await prompts.confirmReplace({
                existing: {
                    title: existing.manifest.title,
                    author: existing.manifest.author,
                    version: existing.manifest.version,
                    fingerprint: existing.current.signer?.fingerprint ?? null,
                },
                incoming,
                conflict,
                signature,
            });
            if (!replace) {
                return cancelled;
            }
        } else {
            const known = this.knownPublisherKey(read.manifest.gameId, signer);
            if (known && !(await prompts.confirmPublisher({ incoming, publisher: publisherOf(read.manifest.gameId), known }))) {
                return cancelled;
            }
        }

        const confirmedDigest = await fileDigest(file).catch(() => null);
        if (confirmedDigest !== snapshot.sha256) {
            return {
                ok: false,
                file,
                error: toLauncherError(packageChangedError(), t("errors.installFailed")),
            };
        }

        const versionsDir = path.join(gameDir, "versions");
        const installId = uniqueInstallId(read.manifest.version);
        const finalDir = path.join(versionsDir, installId);
        const stagingDir = path.join(versionsDir, `.staging-${randomUUID()}`);
        try {
            fs.mkdirSync(versionsDir, { recursive: true });
            const extracted = await extractPlayerPackage(snapshot.path, stagingDir, { verify: true });
            // The prompts above judged the package `readPlayerPackage` saw; a file replaced while a
            // dialog was open must not install under that judgement. The snapshot closes the
            // extraction-time race, and this final comparison keeps future format readers honest.
            if (extracted.gameId !== read.manifest.gameId
                || extracted.gameId !== read.index.gameId
                || (extracted.signer?.publicKey ?? null) !== (signer?.publicKey ?? null)
                || extracted.extractedCount !== read.index.files.length
                || extracted.extractedBytes !== read.bodyLength) {
                throw packageChangedError();
            }
            fs.renameSync(stagingDir, finalDir);
        } catch (error) {
            fs.rmSync(stagingDir, { recursive: true, force: true });
            return { ok: false, file, error: toLauncherError(error, t("errors.installFailed")) };
        }

        const now = new Date().toISOString();
        const current: CurrentInstall = {
            schemaVersion: 1,
            gameId: read.manifest.gameId,
            version: read.manifest.version,
            installId,
            installedAt: now,
            packageName: path.basename(file),
            packageBytes: read.byteLength,
            signer,
        };
        try {
            writeJsonFileAtomic(path.join(gameDir, "current.json"), current);
        } catch (error) {
            fs.rmSync(finalDir, { recursive: true, force: true });
            return { ok: false, file, error: toLauncherError(error, t("errors.recordFailed")) };
        }
        this.rememberVersion(gameDir, current);

        const action: InstallAction = existing
            ? existing.manifest.version === read.manifest.version ? "reinstalled" : "updated"
            : "installed";
        return {
            ok: true,
            file,
            gameId: read.manifest.gameId,
            title: read.manifest.title,
            version: read.manifest.version,
            action,
        };
    }

    remove(gameId: string): boolean {
        const gameDir = this.gameDir(gameId);
        if (!fs.existsSync(gameDir)) {
            return false;
        }
        fs.rmSync(gameDir, { recursive: true, force: true });
        return true;
    }

    /** Delete every version directory other than the one `current.json` points at. */
    cleanupOldVersions(): void {
        for (const game of this.list()) {
            const keep = new Set([game.current.installId, ...this.versionRecords(game.gameDir).map(record => record.installId)]);
            const versionsDir = path.join(game.gameDir, "versions");
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(versionsDir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries) {
                if (!entry.isDirectory() || keep.has(entry.name)) {
                    continue;
                }
                if (!entry.name.startsWith(".staging-") && !isSafeInstallId(entry.name)) {
                    continue;
                }
                try {
                    fs.rmSync(path.join(versionsDir, entry.name), { recursive: true, force: true });
                } catch {
                    // A file held open by a running game; the next launch tries again.
                }
            }
        }
    }

    /**
     * Every version kept for a game, newest first. The live one comes from `current.json`; the
     * rest are the extracted directories `versions.json` remembers, so a quick test can go back
     * to the build it replaced.
     */
    versions(gameId: string): GameVersion[] {
        const game = this.get(gameId);
        if (!game) {
            return [];
        }
        const records = new Map<string, VersionRecord>();
        for (const record of this.versionRecords(game.gameDir)) {
            records.set(record.installId, record);
        }
        records.set(game.current.installId, {
            installId: game.current.installId,
            version: game.current.version,
            installedAt: game.current.installedAt,
            packageName: game.current.packageName,
            packageBytes: game.current.packageBytes,
            signer: game.current.signer,
        });
        const versions: GameVersion[] = [];
        for (const record of records.values()) {
            const dir = path.join(game.gameDir, "versions", record.installId);
            if (record.installId !== game.current.installId && !fs.existsSync(path.join(dir, "manifest.json"))) {
                continue;
            }
            versions.push({
                installId: record.installId,
                version: record.version,
                installedAt: record.installedAt,
                active: record.installId === game.current.installId,
                signer: record.signer ? { fingerprint: record.signer.fingerprint } : null,
            });
        }
        return versions.sort((left, right) => right.installedAt.localeCompare(left.installedAt));
    }

    /** Makes an already extracted version live again. Saves are not touched. */
    activateVersion(gameId: string, installId: string): { version: string } | null {
        const game = this.get(gameId);
        if (!game || !isSafeInstallId(installId)) {
            return null;
        }
        const record = this.versionRecords(game.gameDir).find(entry => entry.installId === installId);
        if (!record) {
            return null;
        }
        const installDir = path.join(game.gameDir, "versions", installId);
        let manifest: PlayerGameManifest;
        try {
            manifest = parsePlayerGameManifest(
                JSON.parse(fs.readFileSync(path.join(installDir, "manifest.json"), "utf-8")),
            );
        } catch {
            return null;
        }
        if (manifest.gameId !== gameId) {
            return null;
        }
        const current: CurrentInstall = {
            ...game.current,
            version: record.version,
            installId,
            installedAt: record.installedAt,
            packageName: record.packageName,
            packageBytes: record.packageBytes,
            signer: record.signer,
        };
        writeJsonFileAtomic(path.join(game.gameDir, "current.json"), current);
        return { version: record.version };
    }

    iconFile(gameId: string, variant: IconVariant): string | null {
        const game = this.get(gameId);
        if (!game) {
            return null;
        }
        const relativePath = game.manifest.icons?.[variant];
        if (!relativePath) {
            return null;
        }
        const root = path.resolve(game.installDir);
        const target = path.resolve(root, relativePath);
        if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
            return null;
        }
        return fs.existsSync(target) && fs.statSync(target).isFile() ? target : null;
    }

    /**
     * A signed game from the same publisher segment whose key the incoming package does not share,
     * or null when there is nothing to warn about. A publisher may hold several keys the player
     * has already accepted; matching any of them is enough.
     */
    private knownPublisherKey(gameId: string, signer: InstallSigner | null): { title: string; fingerprint: string } | null {
        const publisher = publisherOf(gameId);
        const signed = this.list().filter(game => game.gameId !== gameId
            && publisherOf(game.gameId) === publisher
            && game.current.signer !== null);
        if (signed.length === 0 || (signer && signed.some(game => game.current.signer?.publicKey === signer.publicKey))) {
            return null;
        }
        const first = signed[0]!;
        return { title: first.manifest.title, fingerprint: first.current.signer!.fingerprint };
    }

    private gameDir(gameId: string): string {
        return path.join(this.paths.gamesDir, gameStorageKey(gameId));
    }

    /**
     * Adds the installed version to `versions.json` and drops the oldest entries past the
     * retention limit. A failed write only costs a rollback target, never the install itself.
     */
    private rememberVersion(gameDir: string, current: CurrentInstall): void {
        const records = this.versionRecords(gameDir).filter(record => record.installId !== current.installId);
        records.unshift({
            installId: current.installId,
            version: current.version,
            installedAt: current.installedAt,
            packageName: current.packageName,
            packageBytes: current.packageBytes,
            signer: current.signer,
        });
        try {
            writeJsonFileAtomic(path.join(gameDir, "versions.json"), {
                schemaVersion: 1,
                versions: records.slice(0, VERSION_RETENTION),
            });
        } catch {
            // Rollback is a convenience; the installed game is already live.
        }
    }

    private versionRecords(gameDir: string): VersionRecord[] {
        let raw: unknown;
        try {
            raw = JSON.parse(fs.readFileSync(path.join(gameDir, "versions.json"), "utf-8"));
        } catch {
            return [];
        }
        const list = raw && typeof raw === "object" ? (raw as { versions?: unknown }).versions : undefined;
        if (!Array.isArray(list)) {
            return [];
        }
        const records: VersionRecord[] = [];
        for (const entry of list) {
            if (!entry || typeof entry !== "object") {
                continue;
            }
            const record = entry as Record<string, unknown>;
            if (typeof record.installId !== "string"
                || !isSafeInstallId(record.installId)
                || typeof record.version !== "string"
                || typeof record.installedAt !== "string") {
                continue;
            }
            records.push({
                installId: record.installId,
                version: record.version,
                installedAt: record.installedAt,
                packageName: typeof record.packageName === "string" ? record.packageName : "",
                packageBytes: typeof record.packageBytes === "number" ? record.packageBytes : 0,
                signer: parseSigner(record.signer),
            });
        }
        return records;
    }

    private read(gameDir: string): InstalledGame | null {
        const currentPath = path.join(gameDir, "current.json");
        try {
            return this.readCurrent(gameDir, parseCurrentInstall(fs.readFileSync(currentPath, "utf-8")));
        } catch {
            // A torn pointer is recoverable when the extracted versions are still intact. Keep the
            // unreadable pointer for diagnosis, rebuild it from a complete manifest, and expose the
            // recovered install rather than making the game disappear from the library.
            return this.recoverCurrent(gameDir);
        }
    }

    private readCurrent(gameDir: string, current: CurrentInstall): InstalledGame | null {
        const installDir = path.resolve(gameDir, "versions", current.installId);
        const root = path.resolve(gameDir, "versions");
        if (!installDir.startsWith(`${root}${path.sep}`)) {
            return null;
        }
        try {
            const manifest = parsePlayerGameManifest(
                JSON.parse(fs.readFileSync(path.join(installDir, "manifest.json"), "utf-8")),
            );
            if (manifest.gameId !== current.gameId) {
                return null;
            }
            return { gameId: current.gameId, gameDir, installDir, current, manifest };
        } catch {
            return null;
        }
    }

    private recoverCurrent(gameDir: string): InstalledGame | null {
        const currentPath = path.join(gameDir, "current.json");
        const versionsDir = path.join(gameDir, "versions");
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(versionsDir, { withFileTypes: true });
        } catch {
            return null;
        }
        const candidates: { current: CurrentInstall; game: InstalledGame; mtime: number }[] = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || !isSafeInstallId(entry.name) || entry.name.startsWith(".staging-")) continue;
            const installDir = path.join(versionsDir, entry.name);
            try {
                const manifest = parsePlayerGameManifest(
                    JSON.parse(fs.readFileSync(path.join(installDir, "manifest.json"), "utf-8")),
                );
                const stat = fs.statSync(path.join(installDir, "manifest.json"));
                const current: CurrentInstall = {
                    schemaVersion: 1,
                    gameId: manifest.gameId,
                    version: manifest.version,
                    installId: entry.name,
                    installedAt: stat.mtime.toISOString(),
                    packageName: "",
                    packageBytes: 0,
                    signer: null,
                };
                candidates.push({ current, game: { gameId: manifest.gameId, gameDir, installDir, current, manifest }, mtime: stat.mtimeMs });
            } catch {
                // An incomplete extraction cannot be used as a recovery source.
            }
        }
        candidates.sort((a, b) => b.mtime - a.mtime);
        const recovered = candidates[0]?.game;
        if (!recovered) return null;
        try {
            if (fs.existsSync(currentPath)) {
                const backup = path.join(gameDir, `current.json.corrupt-${Date.now()}`);
                fs.copyFileSync(currentPath, backup, fs.constants.COPYFILE_EXCL);
            }
            writeJsonFileAtomic(currentPath, recovered.current);
        } catch {
            // The recovered in-memory view still lets the user launch or reinstall.
        }
        return recovered;
    }
}

function parseCurrentInstall(raw: string): CurrentInstall {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value.schemaVersion !== 1
        || typeof value.gameId !== "string"
        || typeof value.version !== "string"
        || typeof value.installId !== "string"
        || !isSafeInstallId(value.installId)
        || typeof value.installedAt !== "string"
        || !Number.isFinite(Date.parse(value.installedAt))) {
        throw new Error("Invalid current.json");
    }
    return {
        schemaVersion: 1,
        gameId: value.gameId,
        version: value.version,
        installId: value.installId,
        installedAt: value.installedAt,
        packageName: typeof value.packageName === "string" ? value.packageName : "",
        packageBytes: typeof value.packageBytes === "number" ? value.packageBytes : 0,
        signer: parseSigner(value.signer),
    };
}

/** Installs from before signing have no field; anything malformed counts as unsigned. */
function parseSigner(value: unknown): InstallSigner | null {
    if (!value || typeof value !== "object") {
        return null;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.publicKey !== "string" || typeof record.fingerprint !== "string") {
        return null;
    }
    return { publicKey: record.publicKey, fingerprint: record.fingerprint };
}

export function signatureChange(installed: InstallSigner | null, incoming: InstallSigner | null): SignatureChange {
    if (installed && incoming) {
        return installed.publicKey === incoming.publicKey ? "same" : "changed";
    }
    if (installed) {
        return "removed";
    }
    return incoming ? "added" : "none";
}

/** `mewbaka` for `@mewbaka/my-game`. */
export function publisherOf(gameId: string): string {
    return gameId.replace(/^@/, "").split("/")[0] ?? "";
}

function isSafeInstallId(value: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes("..");
}

function uniqueInstallId(version: string): string {
    const slug = version.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "") || "0";
    return `${slug}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
}

async function fileDigest(file: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) {
        hash.update(chunk as Buffer);
    }
    return hash.digest("hex");
}

function packageChangedError(): PackageError {
    return new PackageError("bad_signature", "The package changed during installation");
}

export function toLauncherError(error: unknown, fallback: string,
    saves?: Pick<SaveStoreRegistry, "launcherError">, gameId?: string): LauncherError {
    if (error instanceof SaveStoreError) return saves?.launcherError(error, gameId) ?? saveError(error);
    if (error instanceof PackageError) {
        if (error.code === "unsupported_version") {
            return { code: "unsupported", message: t("errors.newerPlayer") };
        }
        if (error.code === "not_a_package") {
            return { code: "invalid_argument", message: t("errors.notPackage") };
        }
        if (error.code === "bad_signature") {
            return { code: "invalid_argument", message: t("errors.badSignature") };
        }
        if (error.code === "io_error" || error.code === "checksum_mismatch") {
            return { code: "io_error", message: t("errors.readPackage") };
        }
        return { code: "invalid_argument", message: t("errors.readPackage") };
    }
    if (error instanceof Error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
            return { code: "not_found", message: t("errors.fileNotFound") };
        }
        if (code === "EACCES" || code === "EPERM") {
            return { code: "io_error", message: t("errors.noPermission") };
        }
        return { code: "io_error", message: fallback };
    }
    return { code: "internal", message: fallback };
}
