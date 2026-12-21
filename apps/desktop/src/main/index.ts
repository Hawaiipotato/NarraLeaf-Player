import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
    app,
    BrowserWindow,
    dialog,
    ipcMain,
    Menu,
    net,
    protocol,
    type IpcMainEvent,
    type IpcMainInvokeEvent,
} from "electron";
import {
    GAME_CHANNEL,
    LAUNCHER_CHANNEL,
    type DefaultLaunchMode,
    type InstallReport,
    type LauncherError,
    type LauncherSettings,
    type LaunchRequest,
    type Result,
} from "@narraleaf/player-launcher-protocol";
import { AppController } from "./app-controller";
import { parsePlayerCliOptions } from "./cli-options";
import { initMainI18n, t, tn } from "./i18n";
import { APP_DISPLAY_NAME, configurePlayerCli, configurePlayerElectronPaths } from "./paths";

app.setName(APP_DISPLAY_NAME);
try {
    configurePlayerCli(parsePlayerCliOptions(process.argv.slice(1)));
    configurePlayerElectronPaths();
} catch (error) {
    dialog.showErrorBox(APP_DISPLAY_NAME, error instanceof Error ? error.message : String(error));
    app.exit(1);
}
if (process.platform === "win32") {
    app.setAppUserModelId("cn.mewbaka.narraleaf.player");
}

protocol.registerSchemesAsPrivileged([
    {
        scheme: "player-icon",
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
        },
    },
]);

const hasSingleInstanceLock = app.requestSingleInstanceLock();
let controller: AppController | null = null;
let launcherLoaded = false;
const pendingPackageFiles: string[] = [];
let packageFlush: Promise<void> | null = null;

if (!hasSingleInstanceLock) {
    app.quit();
} else {
    app.on("second-instance", (_event, argv, workingDirectory) => {
        controller?.focusLauncher();
        queuePackageArguments(argv, workingDirectory);
        void flushPendingPackages();
    });
    app.on("open-file", (event, filePath) => {
        event.preventDefault();
        queuePackageFile(filePath);
        void flushPendingPackages();
    });

    queuePackageArguments(process.argv.slice(1), process.cwd());

    app.whenReady().then(async () => {
        initMainI18n(preferredLanguageTags());
        controller = new AppController(app.getVersion());
        controller.onBoothEnded(releasePendingPackages);
        try {
            await controller.start();
        } catch (error) {
            dialog.showErrorBox(
                t("launcher.errors.startupTitle"),
                error instanceof Error ? error.message : String(error),
            );
            app.quit();
            return;
        }
        registerPlayerIconProtocol(controller);
        registerIpc(controller);
        installApplicationMenu();
        const window = controller.createLauncherWindow();
        window.webContents.once("did-finish-load", () => {
            launcherLoaded = true;
            void flushPendingPackages();
        });
        app.on("activate", () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                const next = controller?.createLauncherWindow();
                next?.webContents.once("did-finish-load", () => {
                    launcherLoaded = true;
                    void flushPendingPackages();
                });
            } else {
                controller?.focusLauncher();
            }
        });
    }).catch(error => {
        dialog.showErrorBox(
            t("launcher.errors.startupTitle"),
            error instanceof Error ? error.stack ?? error.message : String(error),
        );
        app.quit();
    });

    app.on("window-all-closed", () => {
        if (process.platform !== "darwin") {
            app.quit();
        }
    });
    app.on("before-quit", event => {
        // A booth session answers quit with the password prompt instead of ending.
        if (controller?.interceptQuit()) {
            event.preventDefault();
            return;
        }
        controller?.quit();
    });
}

function queuePackageArguments(argv: readonly string[], workingDirectory: string): void {
    for (const raw of argv) {
        if (!raw || raw.startsWith("-")) {
            continue;
        }
        const candidate = path.isAbsolute(raw) ? raw : path.resolve(workingDirectory, raw);
        if (path.extname(candidate).toLowerCase() === ".nlgame") {
            queuePackageFile(candidate);
        }
    }
}

function queuePackageFile(filePath: string): void {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved) || pendingPackageFiles.includes(resolved)) {
        return;
    }
    pendingPackageFiles.push(resolved);
}

function flushPendingPackages(): Promise<void> {
    if (packageFlush) return packageFlush;
    const active = controller;
    if (!active) return Promise.resolve();
    if (pendingPackageFiles.length === 0) return Promise.resolve();
    // A booth owns the screen; the import waits until the operator leaves the session.
    if (active.isBoothActive()) return Promise.resolve();
    if (!active.hasLauncherWindow()) {
        launcherLoaded = false;
        const window = active.createLauncherWindow();
        window.webContents.once("did-finish-load", () => {
            launcherLoaded = true;
            void flushPendingPackages();
        });
        return Promise.resolve();
    }
    if (!launcherLoaded) return Promise.resolve();
    const files = pendingPackageFiles.splice(0, pendingPackageFiles.length);
    active.focusLauncher();
    packageFlush = (async () => {
        try {
            const reports = await active.installFromFiles(files);
            reportInstallResults(active, reports);
            await launchInstalledPackage(active, reports);
        } finally {
            packageFlush = null;
            if (pendingPackageFiles.length > 0) void flushPendingPackages();
        }
    })();
    return packageFlush;
}

/** Run queued file-open requests after a booth releases the launcher. */
function releasePendingPackages(): void {
    if (pendingPackageFiles.length > 0) void flushPendingPackages();
}

/**
 * A package that arrived from outside the launcher (file association, argv, drop) is a request
 * to play it now, not to add it to a collection. One package: open it in the default mode.
 */
async function launchInstalledPackage(active: AppController, reports: InstallReport[]): Promise<void> {
    const succeeded = reports.filter((report): report is Extract<InstallReport, { ok: true }> => report.ok);
    if (succeeded.length !== 1) {
        return;
    }
    const report = succeeded[0];
    if (!report) {
        return;
    }
    try {
        const game = active.snapshot().games.find(entry => entry.gameId === report.gameId);
        const result = await active.launchGame({
            gameId: report.gameId,
            mode: game?.effectiveLaunchMode ?? "start",
        });
        if (!result.ok) {
            active.toast({ kind: "error", message: result.error.message });
        }
    } catch (error) {
        active.toast({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    }
}

function reportInstallResults(active: AppController, reports: InstallReport[]): void {
    if (reports.length === 0) {
        return;
    }
    const succeeded = reports.filter(report => report.ok);
    const failed = reports.filter(report => !report.ok);
    if (succeeded.length === 1) {
        const only = succeeded[0];
        if (only?.ok) {
            const message = only.action === "updated"
                ? t("launcher.install.updated", { title: only.title })
                : only.action === "reinstalled"
                    ? t("launcher.install.reinstalled", { title: only.title })
                    : t("launcher.install.imported", { title: only.title });
            active.toast({ kind: "success", message });
        }
    } else if (succeeded.length > 1) {
        active.toast({
            kind: "success",
            message: tn("launcher.install.importedMany", succeeded.length),
        });
    }
    const firstFailure = failed[0];
    if (firstFailure && !firstFailure.ok) {
        active.toast({ kind: "error", message: firstFailure.error.message });
    }
}

function registerPlayerIconProtocol(active: AppController): void {
    protocol.handle("player-icon", async request => {
        try {
            const url = new URL(request.url);
            if (url.hostname !== "game") {
                return new Response("Not found", { status: 404 });
            }
            const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
            if (segments.length !== 2) {
                return new Response("Not found", { status: 404 });
            }
            const [gameId, variant] = segments;
            if (!gameId || !variant || (variant !== "tile" && variant !== "wide" && variant !== "large")) {
                return new Response("Not found", { status: 404 });
            }
            const file = active.library.iconFile(gameId, variant);
            if (!file) {
                return new Response("Not found", { status: 404 });
            }
            const response = await net.fetch(pathToFileURL(file).toString());
            const headers = new Headers(response.headers);
            headers.set("Cache-Control", "no-cache");
            return new Response(response.body, { status: response.status, headers });
        } catch {
            return new Response("Not found", { status: 404 });
        }
    });
}

export function registerIpc(active: AppController): void {
    ipcMain.on(GAME_CHANNEL.boot, (event: IpcMainEvent) => {
        event.returnValue = active.bootConfigForWebContents(event.sender.id);
    });
    ipcMain.handle(GAME_CHANNEL.hostRequest, (event, payload: unknown) =>
        active.handleHostRequest(event, payload as { method: string; params?: unknown }));
    // Booth channels are keyed by the sending webContents, so only the session's own game page
    // can report input or ask to leave.
    ipcMain.on(GAME_CHANNEL.boothReady, (event: IpcMainEvent) => {
        active.handleBoothReady(event.sender.id);
    });
    ipcMain.on(GAME_CHANNEL.boothActivity, (event: IpcMainEvent) => {
        active.handleBoothActivity(event.sender.id);
    });
    ipcMain.handle(GAME_CHANNEL.boothAction, (event, action: unknown) =>
        active.handleBoothAction(event.sender.id, action));

    ipcMain.handle(LAUNCHER_CHANNEL.snapshot, (event: IpcMainInvokeEvent) => {
        requireLauncher(active, event);
        return active.snapshot();
    });
    ipcMain.handle(LAUNCHER_CHANNEL.installFromDialog, (event: IpcMainInvokeEvent) => {
        if (!active.isLauncherSender(event)) {
            return [];
        }
        return active.installFromDialog();
    });
    ipcMain.handle(LAUNCHER_CHANNEL.installPaths, async (event: IpcMainInvokeEvent, paths: unknown) => {
        if (!active.isLauncherSender(event)) {
            return [];
        }
        const list = Array.isArray(paths) ? paths.filter((value): value is string => typeof value === "string") : [];
        const reports = await active.installFromFiles(list);
        void launchInstalledPackage(active, reports);
        return reports;
    });
    ipcMain.handle(LAUNCHER_CHANNEL.removeGame,
        resultHandler(active, (event, gameId: unknown) => active.removeGame(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.launchGame,
        resultHandler(active, (event, request: unknown) => active.launchGame(parseLaunchRequest(request))));
    ipcMain.handle(LAUNCHER_CHANNEL.setGameLaunchMode,
        resultHandler(active, (event, gameId: unknown, mode: unknown) =>
            active.setGameLaunchMode(requireString(gameId), parseLaunchModeOverride(mode))));
    ipcMain.handle(LAUNCHER_CHANNEL.setSettings,
        resultHandler(active, (event, patch: unknown) => active.setSettings(parseSettingsPatch(patch))));
    ipcMain.handle(LAUNCHER_CHANNEL.setBoothSettings,
        resultHandler(active, (event, patch: unknown) => active.setBoothSettings(patch)));
    ipcMain.handle(LAUNCHER_CHANNEL.setBoothPin,
        resultHandler(active, (event, pin: unknown) => active.setBoothPin(pin === null ? null : requireString(pin))));
    ipcMain.handle(LAUNCHER_CHANNEL.startBooth,
        resultHandler(active, (event, gameId: unknown) => active.startBooth(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.setLayout,
        resultHandler(active, (event, layout: unknown) => active.setLayout(layout)));
    ipcMain.handle(LAUNCHER_CHANNEL.chooseSaveLocation,
        resultHandler(active, () => active.chooseSaveLocation()));
    ipcMain.handle(LAUNCHER_CHANNEL.resetSaveLocation,
        resultHandler(active, () => active.resetSaveLocation()));
    ipcMain.handle(LAUNCHER_CHANNEL.revealSaveLocation,
        resultHandler(active, () => active.revealSaveLocation()));
    ipcMain.handle(LAUNCHER_CHANNEL.reviewSaveLocation,
        resultHandler(active, (event, gameId: unknown) => active.reviewSaveLocation(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.confirmSaveLocation,
        resultHandler(active, (event, id: unknown) => active.confirmSaveLocation(requireString(id))));
    ipcMain.handle(LAUNCHER_CHANNEL.cancelSaveLocation,
        resultHandler(active, (event, id: unknown) => active.cancelSaveLocation(requireString(id))));
    ipcMain.handle(LAUNCHER_CHANNEL.listSaves,
        resultHandler(active, (event, gameId: unknown) => active.listSaves(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.readSavePreview,
        resultHandler(active, (event, gameId: unknown, id: unknown) =>
            active.readSavePreview(requireString(gameId), requireString(id))));
    ipcMain.handle(LAUNCHER_CHANNEL.deleteSave,
        resultHandler(active, (event, gameId: unknown, id: unknown) =>
            active.deleteSave(requireString(gameId), requireString(id))));
    ipcMain.handle(LAUNCHER_CHANNEL.exportSave,
        resultHandler(active, (event, gameId: unknown) => active.exportSave(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.importSave,
        resultHandler(active, (event, gameId: unknown) => active.importSave(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.revealSave,
        resultHandler(active, (event, gameId: unknown) => active.revealSave(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.revealGameFolder,
        resultHandler(active, (event, gameId: unknown) => active.revealGameFolder(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.revealDataFolder,
        resultHandler(active, () => active.revealDataFolder()));
    ipcMain.handle(LAUNCHER_CHANNEL.listGameVersions,
        resultHandler(active, (event, gameId: unknown) => active.listGameVersions(requireString(gameId))));
    ipcMain.handle(LAUNCHER_CHANNEL.activateGameVersion,
        resultHandler(active, (event, gameId: unknown, installId: unknown) =>
            active.activateGameVersion(requireString(gameId), requireString(installId))));
    ipcMain.handle(LAUNCHER_CHANNEL.openExternal,
        resultHandler(active, (event, url: unknown) => active.openExternal(requireString(url))));
}

type ResultHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

type LauncherResultHandler = (
    event: IpcMainInvokeEvent,
    ...args: any[]
) => Promise<Result<any>> | Result<any>;

function resultHandler(
    active: AppController,
    handler: LauncherResultHandler,
): ResultHandler {
    return async (event, ...args) => {
        if (!active.isLauncherSender(event)) {
            return failure("denied", t("errors.onlyLauncher"));
        }
        try {
            return await handler(event, ...args);
        } catch (error) {
            return failure(
                "internal",
                error instanceof Error ? error.message : t("errors.requestFailed"),
            );
        }
    };
}

function failure(code: LauncherError["code"], message: string): Result<never> {
    return { ok: false, error: { code, message } };
}

function requireLauncher(active: AppController, event: IpcMainInvokeEvent): void {
    if (!active.isLauncherSender(event)) {
        throw new Error("Only the launcher window may call this channel");
    }
}

function requireString(value: unknown): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error("Expected a non-empty string");
    }
    return value;
}

function parseLaunchRequest(value: unknown): LaunchRequest {
    if (!value || typeof value !== "object") {
        throw new Error("Invalid launch request");
    }
    const record = value as Record<string, unknown>;
    const gameId = requireString(record.gameId);
    const mode = record.mode;
    if (mode !== "start" && mode !== "quickStart" && mode !== "continue") {
        throw new Error("Invalid launch mode");
    }
    return {
        gameId,
        mode,
        ...(typeof record.saveId === "string" && record.saveId ? { saveId: record.saveId } : {}),
    };
}

function parseLaunchModeOverride(value: unknown): DefaultLaunchMode | null {
    if (value === null) {
        return null;
    }
    if (value !== "start" && value !== "quickStart") {
        throw new Error("Invalid default launch mode");
    }
    return value;
}

function parseSettingsPatch(value: unknown): Partial<LauncherSettings> {
    if (!value || typeof value !== "object") {
        throw new Error("Invalid settings");
    }
    const record = value as Record<string, unknown>;
    const patch: Partial<LauncherSettings> = {};
    if (record.defaultLaunchMode !== undefined) {
        if (record.defaultLaunchMode !== "start" && record.defaultLaunchMode !== "quickStart") {
            throw new Error("Invalid default launch mode");
        }
        patch.defaultLaunchMode = record.defaultLaunchMode;
    }
    if (record.theme !== undefined) {
        if (record.theme !== "system" && record.theme !== "light" && record.theme !== "dark") {
            throw new Error("Invalid theme");
        }
        patch.theme = record.theme;
    }
    if (record.liveTiles !== undefined) {
        if (typeof record.liveTiles !== "boolean") {
            throw new Error("Invalid live tiles setting");
        }
        patch.liveTiles = record.liveTiles;
    }
    return patch;
}

function preferredLanguageTags(): string[] {
    try {
        const tags = app.getPreferredSystemLanguages();
        return tags.length > 0 ? tags : [app.getLocale()];
    } catch {
        return [app.getLocale()];
    }
}

function installApplicationMenu(): void {
    const template: Electron.MenuItemConstructorOptions[] = [
        ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
        { role: "editMenu" },
        { role: "windowMenu" },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
