import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
    InstallAction,
    InstallReport,
    LauncherError,
} from "@narraleaf/player-launcher-protocol";
import type { PlayerPaths } from "./paths";
import { t } from "./i18n";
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
     * never silently overwrite.
     */
    confirmReplace(input: {
        existing: { title: string; author: string; version: string };
        incoming: { title: string; author: string; version: string };
        conflict: boolean;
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
        let read: PlayerPackageReadResult;
        try {
            read = await readPlayerPackage(file);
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
        if (existing) {
            const conflict = existing.manifest.author !== read.manifest.author
                || existing.manifest.title !== read.manifest.title;
            const replace = await prompts.confirmReplace({
                existing: {
                    title: existing.manifest.title,
                    author: existing.manifest.author,
                    version: existing.manifest.version,
                },
                incoming: {
                    title: read.manifest.title,
                    author: read.manifest.author,
                    version: read.manifest.version,
                },
                conflict,
            });
            if (!replace) {
                return {
                    ok: false,
                    file,
                    error: { code: "cancelled", message: t("errors.cancelled") },
                };
            }
        }

        const versionsDir = path.join(gameDir, "versions");
        const installId = uniqueInstallId(read.manifest.version);
        const finalDir = path.join(versionsDir, installId);
        const stagingDir = path.join(versionsDir, `.staging-${randomUUID()}`);
        try {
            fs.mkdirSync(versionsDir, { recursive: true });
            await extractPlayerPackage(file, stagingDir, { verify: true });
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
        };
        try {
            writeJsonFileAtomic(path.join(gameDir, "current.json"), current);
        } catch (error) {
            fs.rmSync(finalDir, { recursive: true, force: true });
            return { ok: false, file, error: toLauncherError(error, t("errors.recordFailed")) };
        }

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
            const versionsDir = path.join(game.gameDir, "versions");
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(versionsDir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries) {
                if (!entry.isDirectory() || entry.name === game.current.installId) {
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

    private gameDir(gameId: string): string {
        return path.join(this.paths.gamesDir, gameStorageKey(gameId));
    }

    private read(gameDir: string): InstalledGame | null {
        let current: CurrentInstall;
        try {
            current = parseCurrentInstall(fs.readFileSync(path.join(gameDir, "current.json"), "utf-8"));
        } catch {
            return null;
        }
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
    };
}

function isSafeInstallId(value: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes("..");
}

function uniqueInstallId(version: string): string {
    const slug = version.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "") || "0";
    return `${slug}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
}

export function toLauncherError(error: unknown, fallback: string): LauncherError {
    if (error instanceof PackageError) {
        if (error.code === "unsupported_version") {
            return { code: "unsupported", message: t("errors.newerPlayer") };
        }
        if (error.code === "not_a_package") {
            return { code: "invalid_argument", message: t("errors.notPackage") };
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
