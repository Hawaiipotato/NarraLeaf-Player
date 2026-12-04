import fs from "node:fs";
import path from "node:path";
import {
    app,
    BrowserWindow,
    dialog,
    nativeTheme,
    shell,
    type IpcMainInvokeEvent,
    type MessageBoxOptions,
    type MessageBoxReturnValue,
    type OpenDialogOptions,
} from "electron";
import {
    LAUNCHER_CHANNEL,
    type DefaultLaunchMode,
    type GameRuntimeState,
    type InstallReport,
    type LauncherSettings,
    type LauncherSnapshot,
    type LauncherToast,
    type LaunchMode,
    type LaunchRequest,
    type LibraryGame,
    type LibraryLayout,
    type Result,
    type SaveLocation,
    type SaveLocationChange,
    type SaveSlotSummary,
    normalizeLayout,
    sameLayout,
} from "@narraleaf/player-launcher-protocol";
import type { PlayerLaunchOptions, PlayerSaveHeader } from "@narraleaf/player-protocol";
import { PLAYER_HOST_API_VERSION } from "@narraleaf/player-protocol";
import { GameLibrary, toLauncherError, type InstalledGame, type InstallPrompts } from "./library";
import { getPlayerPaths, type PlayerPaths } from "./paths";
import { LibraryStateStore, SettingsStore } from "./state";
import { SaveStoreRegistry, SaveStoreError } from "./save-store";
import { GameContentServer } from "./game-server";
import { HostApi, type GameContext } from "./host-api";
import { ProgressStore } from "./progress-store";
import {
    checkSaveDirectory,
    planRelocation,
    relocateSaves,
    removeStaleTemporaries,
    sameDirectory,
    type ConflictPolicy,
    type DirectoryProblem,
    type RelocationPlan,
} from "./save-location";
import type { GameBootConfig, GameHostRequestPayload } from "../shared/game-boot";
import { t, tn } from "./i18n";

/**
 * Owns the launcher window and every running game window.
 *
 * Main-process concerns live here so `index.ts` stays lifecycle wiring: one place decides what a
 * launch means, what an install prompts for, and which game a window belongs to.
 */

type RunningGame = {
    gameId: string;
    game: InstalledGame;
    window: BrowserWindow;
    context: GameContext;
    webContentsId: number;
};

const GAME_WINDOW_DEFAULTS = {
    width: 1280,
    height: 720,
    minWidth: 800,
    minHeight: 450,
};

export class AppController {
    readonly paths: PlayerPaths;
    readonly library: GameLibrary;
    readonly saves: SaveStoreRegistry;
    private readonly settingsStore: SettingsStore;
    private readonly libraryState: LibraryStateStore;
    private readonly server = new GameContentServer();
    private readonly progress: ProgressStore;
    private readonly hostApi: HostApi;
    private readonly running = new Map<string, RunningGame>();
    private readonly runningByWebContents = new Map<number, RunningGame>();
    private launcherWindow: BrowserWindow | null = null;
    private libraryNotifyTimer: NodeJS.Timeout | null = null;
    private quitting = false;

    constructor(private readonly playerVersion: string) {
        this.paths = getPlayerPaths();
        this.library = new GameLibrary(this.paths);
        this.settingsStore = new SettingsStore(this.paths.settingsFile);
        this.saves = new SaveStoreRegistry(
            this.settingsStore.getSavesDirectory() ?? this.paths.savesDir,
            playerVersion,
        );
        this.libraryState = new LibraryStateStore(this.paths.libraryStateFile);
        nativeTheme.themeSource = this.settingsStore.get().theme;
        nativeTheme.on("updated", () => {
            const window = this.launcherWindow;
            if (window && !window.isDestroyed()) {
                window.setBackgroundColor(this.launcherBackgroundColor());
                if (process.platform !== "darwin") {
                    window.setTitleBarOverlay(this.launcherTitleBarOverlay());
                }
            }
        });
        this.progress = new ProgressStore(this.paths.progressDir);
        this.hostApi = new HostApi({
            paths: this.paths,
            saves: this.saves,
            progress: this.progress,
            playerVersion,
        });
    }

    async start(): Promise<void> {
        await this.server.start();
        this.library.cleanupOldVersions();
        this.persistLayout();
        if (this.saves.isAvailable()) {
            removeStaleTemporaries(this.saves.directory);
        }
    }

    createLauncherWindow(): BrowserWindow {
        if (this.launcherWindow && !this.launcherWindow.isDestroyed()) {
            return this.launcherWindow;
        }
        const window = new BrowserWindow({
            width: 1180,
            height: 780,
            minWidth: 900,
            minHeight: 600,
            show: false,
            backgroundColor: this.launcherBackgroundColor(),
            title: t("common.appName"),
            autoHideMenuBar: true,
            // Frameless like Studio's launcher: the page draws a 40px title strip. macOS keeps its
            // traffic lights, centred on that strip over the sidebar; Windows and Linux get their
            // native controls as an overlay at the strip's right end, in its colours.
            titleBarStyle: "hidden",
            ...(process.platform === "darwin"
                ? { trafficLightPosition: { x: 14, y: 12 } }
                : { titleBarOverlay: this.launcherTitleBarOverlay() }),
            webPreferences: {
                preload: path.join(__dirname, "../preload/launcher.js"),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                spellcheck: false,
            },
        });
        window.setMenu(null);
        window.once("ready-to-show", () => window.show());
        window.on("close", event => {
            if (this.quitting) {
                return;
            }
            event.preventDefault();
            app.quit();
        });
        window.on("closed", () => {
            this.launcherWindow = null;
        });
        window.webContents.setWindowOpenHandler(details => {
            openExternalIfAllowed(details.url);
            return { action: "deny" };
        });
        window.webContents.on("will-navigate", (event, url) => {
            if (!sameDocument(url, window.webContents.getURL())) {
                event.preventDefault();
                openExternalIfAllowed(url);
            }
        });
        const devServer = process.env.ELECTRON_RENDERER_URL;
        if (devServer) {
            void window.loadURL(devServer);
        } else {
            void window.loadFile(path.join(__dirname, "../renderer/index.html"));
        }
        this.launcherWindow = window;
        return window;
    }

    private launcherBackgroundColor(): string {
        return nativeTheme.shouldUseDarkColors ? "#0f1115" : "#eef0f4";
    }

    /** The title strip is `surface-sunken` with `fg-muted` glyphs; see the launcher's styles.css. */
    private launcherTitleBarOverlay(): Electron.TitleBarOverlayOptions {
        return nativeTheme.shouldUseDarkColors
            ? { color: "#0b0d12", symbolColor: "#9aa3ae", height: 40 }
            : { color: "#e3e6ec", symbolColor: "#5a6472", height: 40 };
    }

    focusLauncher(): void {
        const window = this.launcherWindow;
        if (!window || window.isDestroyed()) {
            return;
        }
        if (window.isMinimized()) {
            window.restore();
        }
        window.show();
        window.focus();
    }

    hasLauncherWindow(): boolean {
        return this.launcherWindow !== null && !this.launcherWindow.isDestroyed();
    }

    isLauncherSender(event: IpcMainInvokeEvent): boolean {
        return this.launcherWindow !== null
            && !this.launcherWindow.isDestroyed()
            && event.sender.id === this.launcherWindow.webContents.id;
    }

    snapshot(): LauncherSnapshot {
        const settings = this.settingsStore.get();
        const games = this.library.list().map(game => this.describeGame(game, settings));
        return {
            appVersion: this.playerVersion,
            platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
            dataDir: this.paths.dataDir,
            savesDir: this.saves.directory,
            saveLocation: this.saveLocation(),
            gamesDir: this.paths.gamesDir,
            portable: this.paths.portable,
            settings,
            games,
            layout: this.currentLayout(),
            runningGameIds: [...this.running.keys()],
        };
    }

    setLayout(layout: unknown): Result<LibraryLayout> {
        if (!layout || typeof layout !== "object") {
            return failure("invalid_argument", t("errors.invalidLayout"));
        }
        const normalized = normalizeLayout(layout, this.layoutHints());
        this.libraryState.setLayout(normalized);
        this.notifyLibraryChanged(true);
        return { ok: true, value: normalized };
    }

    /** The stored arrangement fitted to what is installed right now. */
    private currentLayout(): LibraryLayout {
        return normalizeLayout(this.libraryState.getLayout(), this.layoutHints());
    }

    /**
     * Writes the fitted arrangement back after the set of games changed, so a new game's position
     * is fixed where it first appeared and a removed game's old place is forgotten.
     */
    private persistLayout(): void {
        const stored = this.libraryState.getLayout();
        const next = this.currentLayout();
        if (stored === null || !sameLayout(stored as LibraryLayout, next)) {
            this.libraryState.setLayout(next);
        }
    }

    private layoutHints(): { gameId: string; hasWideArt: boolean }[] {
        return this.library.list().map(game => ({
            gameId: game.gameId,
            hasWideArt: this.library.iconFile(game.gameId, "wide") !== null,
        }));
    }

    async installFromDialog(): Promise<InstallReport[]> {
        const options: OpenDialogOptions = {
            title: t("launcher.dialog.importTitle"),
            properties: ["openFile", "multiSelections"],
            filters: [{ name: t("launcher.dialog.importFilter"), extensions: ["nlgame"] }],
        };
        const result = this.launcherWindow
            ? await dialog.showOpenDialog(this.launcherWindow, options)
            : await dialog.showOpenDialog(options);
        if (result.canceled || result.filePaths.length === 0) {
            return [];
        }
        return this.installFromFiles(result.filePaths);
    }

    async installFromFiles(files: string[]): Promise<InstallReport[]> {
        const unique = [...new Set(files.map(file => path.resolve(file)))];
        const reports: InstallReport[] = [];
        for (const file of unique) {
            const report = await this.library.installFile(file, {
                confirmReplace: input => this.confirmReplace(input),
                confirmPublisher: input => this.confirmPublisher(input),
            });
            reports.push(report);
        }
        if (reports.some(report => report.ok)) {
            this.persistLayout();
            this.notifyLibraryChanged(true);
        }
        return reports;
    }

    async removeGame(gameId: string): Promise<Result<{ removed: boolean; savesDeleted: boolean }>> {
        const game = this.library.get(gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        const response = await this.showMessage({
            type: "warning",
            title: t("launcher.dialog.remove.title"),
            message: t("launcher.dialog.remove.message", { title: game.manifest.title }),
            detail: t("launcher.dialog.remove.detail"),
            buttons: [
                t("launcher.dialog.remove.keepSaves"),
                t("launcher.dialog.remove.deleteSaves"),
                t("common.cancel"),
            ],
            defaultId: 0,
            cancelId: 2,
            noLink: true,
        });
        if (response.response === 2) {
            return { ok: true, value: { removed: false, savesDeleted: false } };
        }
        const deleteSaves = response.response === 1;
        this.closeGameWindow(gameId);
        try {
            this.library.remove(gameId);
        } catch (error) {
            return { ok: false, error: toLauncherError(error, t("errors.removeFailed")) };
        }
        this.libraryState.forget(gameId);
        this.persistLayout();
        let savesDeleted = false;
        if (deleteSaves) {
            this.saves.close(gameId);
            const savePath = this.saves.filePathFor(gameId);
            fs.rmSync(savePath, { force: true });
            const stem = path.basename(savePath, ".nlsave");
            try {
                for (const entry of fs.readdirSync(this.saves.backupsDirectory)) {
                    if (entry.startsWith(`${stem}-`)) {
                        fs.rmSync(path.join(this.saves.backupsDirectory, entry), { force: true });
                    }
                }
            } catch {
                // No backups directory yet.
            }
            savesDeleted = true;
        }
        this.notifyLibraryChanged(true);
        return { ok: true, value: { removed: true, savesDeleted } };
    }

    async launchGame(request: LaunchRequest): Promise<Result<null>> {
        const game = this.library.get(request.gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        if (game.manifest.hostApi > PLAYER_HOST_API_VERSION) {
            return failure("unsupported", t("errors.newerPlayer"));
        }
        if (!this.running.has(request.gameId) && !this.saves.isAvailable()) {
            return failure("io_error", t("errors.saveLocationUnavailable"));
        }
        const existing = this.running.get(request.gameId);
        if (existing) {
            if (existing.window.isMinimized()) {
                existing.window.restore();
            }
            existing.window.show();
            existing.window.focus();
            return { ok: true, value: null };
        }
        const mode = this.resolveLaunchMode(game, request.mode, request.saveId);
        if (!mode) {
            return failure("invalid_argument", t("errors.noSaves"));
        }
        try {
            this.openGameWindow(game, mode.mode, mode.saveId);
        } catch (error) {
            return { ok: false, error: toLauncherError(error, t("launcher.errors.launchFailed")) };
        }
        this.libraryState.recordLaunch(game.gameId, new Date().toISOString());
        this.notifyLibraryChanged(true);
        return { ok: true, value: null };
    }

    setGameLaunchMode(gameId: string, mode: DefaultLaunchMode | null): Result<null> {
        if (!this.library.get(gameId)) {
            return failure("not_found", t("errors.notInstalled"));
        }
        if (mode !== null && mode !== "start" && mode !== "quickStart") {
            return failure("invalid_argument", t("errors.invalidLaunchMode"));
        }
        this.libraryState.setLaunchModeOverride(gameId, mode);
        this.notifyLibraryChanged(true);
        return { ok: true, value: null };
    }

    setSettings(patch: Partial<LauncherSettings>): Result<LauncherSettings> {
        if (patch === null || typeof patch !== "object") {
            return failure("invalid_argument", t("errors.invalidSettings"));
        }
        if (patch.defaultLaunchMode !== undefined
            && patch.defaultLaunchMode !== "start"
            && patch.defaultLaunchMode !== "quickStart") {
            return failure("invalid_argument", t("errors.invalidLaunchMode"));
        }
        if (patch.theme !== undefined
            && patch.theme !== "system"
            && patch.theme !== "light"
            && patch.theme !== "dark") {
            return failure("invalid_argument", t("errors.invalidTheme"));
        }
        if (patch.liveTiles !== undefined && typeof patch.liveTiles !== "boolean") {
            return failure("invalid_argument", t("errors.invalidSettings"));
        }
        const settings = this.settingsStore.update(patch);
        nativeTheme.themeSource = settings.theme;
        this.notifyLibraryChanged(true);
        return { ok: true, value: settings };
    }

    listSaves(gameId: string): Result<SaveSlotSummary[]> {
        if (!this.library.get(gameId)) {
            return failure("not_found", t("errors.notInstalled"));
        }
        try {
            return {
                ok: true,
                value: this.saves.get(gameId).listHeaders().map(toSlotSummary),
            };
        } catch (error) {
            return { ok: false, error: saveError(error) };
        }
    }

    readSavePreview(gameId: string, id: string): Result<string | null> {
        try {
            return { ok: true, value: this.saves.get(gameId).readPreviewDataUrl(id) };
        } catch (error) {
            return { ok: false, error: saveError(error) };
        }
    }

    deleteSave(gameId: string, id: string): Result<{ deleted: boolean }> {
        if (this.running.has(gameId)) {
            return failure("conflict", t("errors.gameRunningDelete"));
        }
        try {
            return { ok: true, value: { deleted: this.saves.get(gameId).delete(id) } };
        } catch (error) {
            return { ok: false, error: saveError(error) };
        }
    }

    async exportSave(gameId: string): Promise<Result<{ path: string } | null>> {
        const game = this.library.get(gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        const defaultName = `${path.basename(this.saves.filePathFor(gameId), ".nlsave")}-${dateStamp()}.nlsave`;
        const options = {
            title: t("saves.dialog.exportTitle"),
            defaultPath: path.join(this.paths.dataDir, defaultName),
            filters: [{ name: t("saves.dialog.exportFilter"), extensions: ["nlsave"] }],
        };
        const result = this.launcherWindow
            ? await dialog.showSaveDialog(this.launcherWindow, options)
            : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) {
            return { ok: true, value: null };
        }
        try {
            this.saves.get(gameId).exportTo(result.filePath);
            return { ok: true, value: { path: result.filePath } };
        } catch (error) {
            return { ok: false, error: saveError(error) };
        }
    }

    async importSave(gameId: string): Promise<Result<{ imported: true; slotCount: number } | null>> {
        if (!this.library.get(gameId)) {
            return failure("not_found", t("errors.notInstalled"));
        }
        if (this.running.has(gameId)) {
            return failure("conflict", t("errors.gameRunningImport"));
        }
        const options: OpenDialogOptions = {
            title: t("saves.dialog.importTitle"),
            properties: ["openFile"],
            filters: [{ name: t("saves.dialog.exportFilter"), extensions: ["nlsave"] }],
        };
        const result = this.launcherWindow
            ? await dialog.showOpenDialog(this.launcherWindow, options)
            : await dialog.showOpenDialog(options);
        if (result.canceled || result.filePaths[0] === undefined) {
            return { ok: true, value: null };
        }
        try {
            const summary = this.saves.get(gameId).importFrom(result.filePaths[0]);
            this.notifyLibraryChanged(true);
            return { ok: true, value: { imported: true, slotCount: summary.count } };
        } catch (error) {
            return { ok: false, error: saveError(error) };
        }
    }

    revealSave(gameId: string): Result<null> {
        const savePath = this.saves.filePathFor(gameId);
        if (fs.existsSync(savePath)) {
            shell.showItemInFolder(savePath);
        } else {
            void shell.openPath(this.saves.directory);
        }
        return { ok: true, value: null };
    }

    revealSaveLocation(): Result<null> {
        if (!this.saves.isAvailable()) {
            return failure("io_error", t("errors.saveLocationUnavailable"));
        }
        void shell.openPath(this.saves.directory);
        return { ok: true, value: null };
    }

    async chooseSaveLocation(): Promise<Result<SaveLocationChange | null>> {
        if (this.running.size > 0) {
            return failure("conflict", t("errors.saveLocationGameRunning"));
        }
        const options: OpenDialogOptions = {
            title: t("settings.saveLocationDialog"),
            properties: ["openDirectory", "createDirectory"],
            ...(this.saves.isAvailable() ? { defaultPath: this.saves.directory } : {}),
        };
        const result = this.launcherWindow
            ? await dialog.showOpenDialog(this.launcherWindow, options)
            : await dialog.showOpenDialog(options);
        const target = result.filePaths[0];
        if (result.canceled || target === undefined) {
            return { ok: true, value: null };
        }
        const normalized = path.normalize(target);
        return this.moveSavesTo(normalized, sameDirectory(normalized, this.paths.savesDir) ? null : normalized);
    }

    async resetSaveLocation(): Promise<Result<SaveLocationChange | null>> {
        if (this.running.size > 0) {
            return failure("conflict", t("errors.saveLocationGameRunning"));
        }
        try {
            fs.mkdirSync(this.paths.savesDir, { recursive: true });
        } catch (error) {
            return { ok: false, error: toLauncherError(error, t("errors.saveLocationMoveFailed")) };
        }
        return this.moveSavesTo(this.paths.savesDir, null);
    }

    revealGameFolder(gameId: string): Result<null> {
        const game = this.library.get(gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        void shell.openPath(game.installDir);
        return { ok: true, value: null };
    }

    revealDataFolder(): Result<null> {
        void shell.openPath(this.paths.dataDir);
        return { ok: true, value: null };
    }

    async openExternal(url: string): Promise<Result<null>> {
        if (!isSafeExternalUrl(url)) {
            return failure("invalid_argument", t("errors.externalUrl"));
        }
        await shell.openExternal(url);
        return { ok: true, value: null };
    }

    /** Which game owns this sender, after checking that the frame is still on that game's origin. */
    resolveGameSender(event: IpcMainInvokeEvent): RunningGame | null {
        const entry = this.runningByWebContents.get(event.sender.id);
        if (!entry || entry.window.isDestroyed()) {
            return null;
        }
        const frame = event.senderFrame;
        if (!frame) {
            return null;
        }
        try {
            if (new URL(frame.url).origin !== this.server.originFor(entry.gameId)) {
                return null;
            }
        } catch {
            return null;
        }
        return entry;
    }

    bootConfigForWebContents(webContentsId: number): GameBootConfig | null {
        const entry = this.runningByWebContents.get(webContentsId);
        if (!entry) {
            return null;
        }
        return {
            protocol: PLAYER_HOST_API_VERSION,
            gameId: entry.gameId,
            capabilities: this.hostApi.capabilitiesFor(entry.game.manifest),
            launchOptions: entry.context.launchOptions,
        };
    }

    async handleHostRequest(
        event: IpcMainInvokeEvent,
        payload: GameHostRequestPayload,
    ): Promise<unknown> {
        const entry = this.resolveGameSender(event);
        if (!entry) {
            return { ok: false, error: { code: "denied", message: "Request origin is not a game" } };
        }
        if (!payload || typeof payload !== "object" || typeof payload.method !== "string") {
            return { ok: false, error: { code: "invalid_argument", message: "Malformed request" } };
        }
        const response = await this.hostApi.dispatch(entry.context, payload.method, payload.params);
        if (response.ok && (payload.method === "saves.write" || payload.method === "saves.delete")) {
            this.notifyLibraryChanged(false);
        }
        return response;
    }

    toast(toast: LauncherToast): void {
        this.sendLauncher(LAUNCHER_CHANNEL.toast, toast);
    }

    notifyLibraryChanged(immediate: boolean): void {
        if (immediate) {
            if (this.libraryNotifyTimer) {
                clearTimeout(this.libraryNotifyTimer);
                this.libraryNotifyTimer = null;
            }
            this.sendLauncher(LAUNCHER_CHANNEL.libraryChanged);
            return;
        }
        if (this.libraryNotifyTimer) {
            return;
        }
        this.libraryNotifyTimer = setTimeout(() => {
            this.libraryNotifyTimer = null;
            this.sendLauncher(LAUNCHER_CHANNEL.libraryChanged);
        }, 500);
    }

    quit(): void {
        this.quitting = true;
        for (const gameId of [...this.running.keys()]) {
            this.closeGameWindow(gameId);
        }
        this.saves.closeAll();
        void this.server.close();
    }

    isQuitting(): boolean {
        return this.quitting;
    }

    private saveLocation(): SaveLocation {
        return {
            path: this.saves.directory,
            defaultPath: this.paths.savesDir,
            custom: this.settingsStore.getSavesDirectory() !== null,
            available: this.saves.isAvailable(),
            changeable: true,
        };
    }

    /**
     * Moves every save file from the current directory to `target` and switches to it. `custom` is
     * what gets stored: the directory, or null when `target` is the default.
     *
     * Refuses while a game runs (its file is open). Asks once when both places hold a save for the
     * same game. When the current directory is missing there is nothing to move, so it only asks
     * before switching.
     */
    private async moveSavesTo(target: string, custom: string | null): Promise<Result<SaveLocationChange | null>> {
        if (this.running.size > 0) {
            return failure("conflict", t("errors.saveLocationGameRunning"));
        }
        const current = this.saves.directory;
        if (sameDirectory(current, target)) {
            this.settingsStore.setSavesDirectory(custom);
            this.notifyLibraryChanged(true);
            return { ok: true, value: { path: target, moved: 0, conflicts: 0 } };
        }
        const problem = checkSaveDirectory(target, [this.paths.gamesDir, this.saves.backupsDirectory]);
        if (problem) {
            return failure("invalid_argument", directoryProblemMessage(problem));
        }

        let plan: RelocationPlan | null = null;
        let policy: ConflictPolicy = "keepTarget";
        if (this.saves.isAvailable()) {
            plan = planRelocation(current, target);
            if (plan.conflicts.length > 0) {
                const response = await this.showMessage({
                    type: "question",
                    title: t("launcher.dialog.saveConflict.title"),
                    message: t("launcher.dialog.saveConflict.title"),
                    detail: tn("launcher.dialog.saveConflict.detail", plan.conflicts.length),
                    buttons: [
                        t("launcher.dialog.saveConflict.keepTarget"),
                        t("launcher.dialog.saveConflict.replaceTarget"),
                        t("common.cancel"),
                    ],
                    defaultId: 0,
                    cancelId: 2,
                    noLink: true,
                });
                if (response.response === 2) {
                    return { ok: true, value: null };
                }
                policy = response.response === 1 ? "replaceTarget" : "keepTarget";
            }
        } else {
            const response = await this.showMessage({
                type: "warning",
                title: t("launcher.dialog.saveUnavailable.title"),
                message: t("launcher.dialog.saveUnavailable.title"),
                detail: t("launcher.dialog.saveUnavailable.detail", { path: current }),
                buttons: [t("launcher.dialog.saveUnavailable.switch"), t("common.cancel")],
                defaultId: 0,
                cancelId: 1,
                noLink: true,
            });
            if (response.response === 1) {
                return { ok: true, value: null };
            }
        }

        this.saves.closeAll();
        let moved = 0;
        let conflicts = 0;
        if (plan) {
            try {
                ({ moved, conflicts } = relocateSaves(plan, policy, timeStamp()));
            } catch (error) {
                return failure("io_error", t("errors.saveLocationMoveFailedDetail", {
                    reason: error instanceof Error ? error.message : String(error),
                }));
            }
        }
        this.saves.setDirectory(target);
        this.settingsStore.setSavesDirectory(custom);
        this.notifyLibraryChanged(true);
        return { ok: true, value: { path: target, moved, conflicts } };
    }

    private describeGame(game: InstalledGame, settings: LauncherSettings): LibraryGame {
        const state = this.libraryState.get(game.gameId);
        const override = state.launchModeOverride ?? null;
        let effective: DefaultLaunchMode = override ?? settings.defaultLaunchMode;
        if (effective === "quickStart" && game.manifest.capabilities.quickStart !== true) {
            effective = "start";
        }
        let saveCount = 0;
        let latestSaveAt: string | null = null;
        let latestSaveId: string | null = null;
        let latestLine: string | null = null;
        let latestSpeaker: string | null = null;
        try {
            const summary = this.saves.peek(game.gameId);
            saveCount = summary.count;
            latestSaveAt = summary.latestUpdatedAt;
            latestSaveId = summary.latestSaveId;
            latestLine = summary.latestLine;
            latestSpeaker = summary.latestSpeaker;
        } catch {
            // A damaged save file must not hide the game from the launcher.
        }
        const version = encodeURIComponent(game.current.installedAt);
        const icon = (variant: "tile" | "wide" | "large"): string | undefined =>
            this.library.iconFile(game.gameId, variant)
                ? `player-icon://game/${encodeURIComponent(game.gameId)}/${variant}?v=${version}`
                : undefined;
        const tile = icon("tile");
        const wide = icon("wide");
        const large = icon("large");
        return {
            gameId: game.gameId,
            title: game.manifest.title,
            author: game.manifest.author,
            version: game.manifest.version,
            hostApi: game.manifest.hostApi,
            accentColor: game.manifest.accentColor ?? null,
            capabilities: { quickStart: game.manifest.capabilities.quickStart === true },
            installedAt: game.current.installedAt,
            installDir: game.installDir,
            saveFilePath: this.saves.filePathFor(game.gameId),
            lastPlayedAt: state.lastPlayedAt ?? null,
            launchCount: state.launchCount,
            launchModeOverride: override,
            effectiveLaunchMode: effective,
            saveCount,
            latestSaveAt,
            latestSaveId,
            latestLine,
            latestSpeaker,
            signer: game.current.signer ? { fingerprint: game.current.signer.fingerprint } : null,
            iconUrls: {
                ...(tile ? { tile } : {}),
                ...(wide ? { wide } : {}),
                ...(large ? { large } : {}),
            },
        };
    }

    private resolveLaunchMode(
        game: InstalledGame,
        requested: LaunchMode,
        saveId: string | undefined,
    ): { mode: LaunchMode; saveId?: string } | null {
        if (requested === "continue") {
            const summary = this.saves.peek(game.gameId);
            if (summary.count === 0) {
                return null;
            }
            const target = saveId ?? summary.latestSaveId ?? undefined;
            return { mode: "continue", ...(target ? { saveId: target } : {}) };
        }
        if (requested === "quickStart" && game.manifest.capabilities.quickStart === true) {
            return { mode: "quickStart" };
        }
        return { mode: "start" };
    }

    private openGameWindow(game: InstalledGame, mode: LaunchMode, saveId?: string): void {
        this.server.mount(game);
        const launchOptions: PlayerLaunchOptions = {
            mode,
            ...(mode === "continue" && saveId ? { saveId } : {}),
        };
        const window = new BrowserWindow({
            ...GAME_WINDOW_DEFAULTS,
            show: false,
            backgroundColor: "#000000",
            title: game.manifest.title,
            autoHideMenuBar: true,
            webPreferences: {
                preload: path.join(__dirname, "../preload/game.js"),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                webSecurity: true,
                spellcheck: false,
            },
        });
        window.setMenu(null);
        const context: GameContext = {
            gameId: game.gameId,
            manifest: game.manifest,
            installDir: game.installDir,
            launchOptions,
            window,
            restart: () => this.restartGame(game.gameId),
        };
        const entry: RunningGame = {
            gameId: game.gameId,
            game,
            window,
            context,
            webContentsId: window.webContents.id,
        };
        this.running.set(game.gameId, entry);
        this.runningByWebContents.set(entry.webContentsId, entry);

        window.webContents.setWindowOpenHandler(details => {
            openExternalIfAllowed(details.url);
            return { action: "deny" };
        });
        window.webContents.on("will-navigate", (event, url) => {
            const origin = this.server.originFor(game.gameId);
            let targetOrigin: string | null = null;
            try {
                targetOrigin = new URL(url).origin;
            } catch {
                targetOrigin = null;
            }
            if (targetOrigin !== origin) {
                event.preventDefault();
                openExternalIfAllowed(url);
            }
        });
        window.webContents.on("will-attach-webview", event => event.preventDefault());
        window.once("ready-to-show", () => window.show());
        window.on("closed", () => {
            this.finalizeRunning(entry);
        });
        this.notifyGameState(game.gameId, true, window.webContents.id);
        void window.loadURL(this.server.urlFor(game));
    }

    private restartGame(gameId: string): void {
        const entry = this.running.get(gameId);
        if (!entry) {
            return;
        }
        const game = entry.game;
        this.finalizeRunning(entry);
        entry.window.destroy();
        this.openGameWindow(game, "start");
        this.notifyLibraryChanged(true);
    }

    private closeGameWindow(gameId: string): void {
        const entry = this.running.get(gameId);
        if (!entry) {
            return;
        }
        this.finalizeRunning(entry);
        entry.window.destroy();
    }

    /** Releases a window's resources once, whether it closed itself or we closed it. */
    private finalizeRunning(entry: RunningGame): void {
        if (this.running.get(entry.gameId) !== entry) {
            return;
        }
        this.running.delete(entry.gameId);
        this.runningByWebContents.delete(entry.webContentsId);
        this.server.unmount(entry.gameId);
        this.saves.close(entry.gameId);
        this.notifyGameState(entry.gameId, false, null);
        this.notifyLibraryChanged(true);
    }

    private notifyGameState(gameId: string, running: boolean, windowId: number | null): void {
        const state: GameRuntimeState = { gameId, running, windowId };
        this.sendLauncher(LAUNCHER_CHANNEL.gameStateChanged, state);
    }

    private sendLauncher(channel: string, ...args: unknown[]): void {
        const window = this.launcherWindow;
        if (!window || window.isDestroyed()) {
            return;
        }
        window.webContents.send(channel, ...args);
    }

    private async confirmReplace(input: Parameters<InstallPrompts["confirmReplace"]>[0]): Promise<boolean> {
        const { existing, incoming } = input;
        const sameVersion = existing.version === incoming.version;
        let message: string;
        let detail: string;
        if (input.signature === "changed") {
            message = t("launcher.dialog.keyChanged.title");
            detail = t("launcher.dialog.keyChanged.detail", {
                title: existing.title,
                known: existing.fingerprint ?? "",
                incoming: incoming.fingerprint ?? "",
            });
        } else if (input.signature === "removed") {
            message = t("launcher.dialog.signatureRemoved.title");
            detail = t("launcher.dialog.signatureRemoved.detail", {
                title: existing.title,
                known: existing.fingerprint ?? "",
            });
        } else if (input.conflict) {
            message = t("launcher.dialog.conflict.title");
            detail = t("launcher.dialog.conflict.detail", { title: existing.title, author: existing.author });
        } else if (sameVersion) {
            message = t("launcher.dialog.reinstall.title");
            detail = t("launcher.dialog.reinstall.detail", { version: existing.version });
        } else {
            message = t("launcher.dialog.update.title");
            detail = t("launcher.dialog.update.detail", { version: existing.version, incoming: incoming.version });
        }
        // A broken signature chain defaults to Cancel: Enter should not be the way past it.
        const signatureWarning = input.signature === "changed" || input.signature === "removed";
        const response = await this.showMessage({
            type: input.conflict ? "warning" : "question",
            title: message,
            message,
            detail,
            buttons: [t("launcher.dialog.replace"), t("common.cancel")],
            defaultId: signatureWarning ? 1 : 0,
            cancelId: 1,
            noLink: true,
        });
        return response.response === 0;
    }

    private async confirmPublisher(input: Parameters<InstallPrompts["confirmPublisher"]>[0]): Promise<boolean> {
        const message = t("launcher.dialog.publisherKey.title");
        const values = {
            knownTitle: input.known.title,
            publisher: input.publisher,
            known: input.known.fingerprint,
            title: input.incoming.title,
            incoming: input.incoming.fingerprint ?? "",
        };
        const response = await this.showMessage({
            type: "warning",
            title: message,
            message,
            detail: input.incoming.fingerprint
                ? t("launcher.dialog.publisherKey.signed", values)
                : t("launcher.dialog.publisherKey.unsigned", values),
            buttons: [t("launcher.dialog.installAnyway"), t("common.cancel")],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
        });
        return response.response === 0;
    }

    private showMessage(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
        const window = this.launcherWindow;
        return window && !window.isDestroyed()
            ? dialog.showMessageBox(window, options)
            : dialog.showMessageBox(options);
    }
}

function toSlotSummary(header: PlayerSaveHeader): SaveSlotSummary {
    const autoMatch = /^@autosave\.(\d+)$/.exec(header.id);
    return {
        id: header.id,
        createdAt: header.createdAt,
        updatedAt: header.updatedAt,
        ...(header.playtimeSeconds !== undefined ? { playtimeSeconds: header.playtimeSeconds } : {}),
        ...(header.compatibility ? { compatibility: header.compatibility } : {}),
        ...(header.line ? { line: header.line } : {}),
        ...(header.speaker ? { speaker: header.speaker } : {}),
        reserved: header.id.startsWith("@"),
        autoSaveIndex: autoMatch?.[1] !== undefined ? Number(autoMatch[1]) : null,
    };
}

function saveError(error: unknown): { code: "io_error" | "conflict" | "unsupported" | "internal"; message: string } {
    if (error instanceof SaveStoreError) {
        if (error.code === "conflict") {
            return { code: "conflict", message: error.message };
        }
        if (error.code === "unsupported") {
            return { code: "unsupported", message: error.message };
        }
        return { code: "io_error", message: error.message };
    }
    return { code: "io_error", message: error instanceof Error ? error.message : t("errors.saveReadFailed") };
}

function failure(code: "invalid_argument" | "not_found" | "conflict" | "io_error" | "unsupported" | "internal", message: string) {
    return { ok: false as const, error: { code, message } };
}

function directoryProblemMessage(problem: DirectoryProblem): string {
    switch (problem) {
        case "forbidden":
            return t("errors.saveLocationForbidden");
        case "notWritable":
            return t("errors.noPermission");
        default:
            return t("errors.saveLocationNotFolder");
    }
}

/** `20261203-195301`, for backup names that sort by time. */
function timeStamp(): string {
    return new Date().toISOString().slice(0, 19).replace(/-|:/g, "").replace("T", "-");
}

function dateStamp(): string {
    return new Date().toISOString().slice(0, 10).replace(/-/g, "");
}

function sameDocument(url: string, current: string): boolean {
    if (current === "") {
        return false;
    }
    try {
        const next = new URL(url);
        const now = new URL(current);
        return next.origin === now.origin && next.pathname === now.pathname;
    } catch {
        return false;
    }
}

function isSafeExternalUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
    } catch {
        return false;
    }
}

function openExternalIfAllowed(url: string): void {
    if (isSafeExternalUrl(url)) {
        void shell.openExternal(url);
    }
}
