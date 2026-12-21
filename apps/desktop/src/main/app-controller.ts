import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    app,
    BrowserWindow,
    dialog,
    nativeTheme,
    powerSaveBlocker,
    shell,
    type IpcMainInvokeEvent,
    type MessageBoxOptions,
    type MessageBoxReturnValue,
    type OpenDialogOptions,
} from "electron";
import {
    BOOTH_LIMITS,
    GAME_CHANNEL,
    LAUNCHER_CHANNEL,
    type BoothSettings,
    type DefaultLaunchMode,
    type GameRuntimeState,
    type GameVersion,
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
    type SaveLocationReview,
    type SaveListResult,
    type SaveSlotSummary,
    normalizeLayout,
    sameLayout,
} from "@narraleaf/player-launcher-protocol";
import type { PlayerLaunchOptions, PlayerSaveHeader } from "@narraleaf/player-protocol";
import { isValidGameId, PLAYER_HOST_API_VERSION } from "@narraleaf/player-protocol";
import { GameLibrary, gameStorageKey, toLauncherError, type InstalledGame, type InstallPrompts } from "./library";
import { getPlayerPaths, type PlayerPaths } from "./paths";
import { onRetention } from "./custody";
import { DirectoryLockedError, withDirectoryLocks } from "./directory-lock";
import { LibraryStateStore, SettingsCommittedError, SettingsStore, SettingsUnconfirmedError } from "./state";
import { restrictedStatus } from "./save-errors";
import { SaveStoreRegistry, SaveStoreError } from "./save-store";
import { GameContentServer } from "./game-server";
import { HostApi, type GameContext } from "./host-api";
import { ProgressStore } from "./progress-store";
import { resolveGameSender } from "./game-sender";
import { BoothSession } from "./booth-session";
import { isValidBoothPin } from "./booth-pin";
import { mergeBoothSettings } from "./booth-settings";
import {
    checkSaveDirectory,
    isDirectoryAvailable,
    planRelocation,
    relocateSaves,
    sameDirectory,
    type ConflictPolicy,
    type DirectoryProblem,
    type RelocationPlan,
} from "./save-location";
import type { BoothAction, BoothOverlayState, GameBootConfig, GameHostRequestPayload } from "../shared/game-boot";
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

/**
 * The launcher window's chrome colours. The main process cannot read CSS custom properties, so
 * these are copied literals; they must stay equal to the tokens in
 * `packages/launcher-ui/src/styles.css` (listed in `docs/design-system.md` §2).
 */
const WINDOW_CHROME = {
    dark: {
        surface: "#0f1115",       // `--nl-surface`
        surfaceSunken: "#0b0d12", // `--nl-surface-sunken`
        fgMuted: "#9aa3ae",       // `--nl-fg-muted`
    },
    light: {
        surface: "#eef0f4",       // `--nl-surface`
        surfaceSunken: "#e3e6ec", // `--nl-surface-sunken`
        fgMuted: "#5a6472",       // `--nl-fg-muted`
    },
} as const;

/** `--nl-titlebar-height` in the launcher's styles.css. */
const TITLEBAR_HEIGHT = 40;

export class AppController {
    readonly paths: PlayerPaths;
    readonly library: GameLibrary;
    readonly saves: SaveStoreRegistry;
    private readonly settingsStore: SettingsStore;
    private readonly boothEndListeners = new Set<() => void>();
    private readonly libraryState: LibraryStateStore;
    private readonly server = new GameContentServer();
    private readonly progress: ProgressStore;
    private readonly hostApi: HostApi;
    private readonly running = new Map<string, RunningGame>();
    private readonly runningByWebContents = new Map<number, RunningGame>();
    private launcherWindow: BrowserWindow | null = null;
    private libraryNotifyTimer: NodeJS.Timeout | null = null;
    private quitting = false;
    private booth: BoothSession | null = null;
    /** True while the booth window is being replaced, so its `closed` event does not end the session. */
    private boothRestarting = false;
    private boothPowerBlockerId: number | null = null;
    private boothCrashTimer: NodeJS.Timeout | null = null;
    private boothHangTimer: NodeJS.Timeout | null = null;

    constructor(private readonly playerVersion: string) {
        this.paths = getPlayerPaths();
        this.library = new GameLibrary(this.paths);
        onRetention(reason => dialog.showErrorBox(t("errors.retainedFiles"), t("errors.retainedFilesDetail", { reason })));
        this.settingsStore = new SettingsStore(this.paths.settingsFile, this.paths.savesDir, theme => {
            nativeTheme.themeSource = theme;
        });
        const dataDir = (this.paths as { dataDir?: string }).dataDir ?? path.dirname(this.paths.settingsFile);
        this.saves = new SaveStoreRegistry(
            this.settingsStore.getSavesDirectory() ?? this.paths.savesDir,
            playerVersion,
            path.join(dataDir, "save-operations"),
            gameId => {
                const game = this.library.get(gameId);
                return game?.gameId === gameId && game.current ? installationOf(game) : null;
            },
            root => this.locationSetting(root),
            () => this.settingsStore.confirmDirectory()
                ? this.settingsStore.getSavesDirectory() ?? this.paths.savesDir
                : undefined,
        );
        this.libraryState = new LibraryStateStore(this.paths.libraryStateFile);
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
        const settingsRecovery = this.settingsStore.getRecovery();
        if (settingsRecovery) {
            const detail = settingsRecovery.recoveredSavesDirectory
                ? t("errors.settingsRecoveredDetail", {
                    backup: settingsRecovery.backupPath,
                    directory: settingsRecovery.recoveredSavesDirectory,
                })
                : t("errors.settingsRecoveredDetailNoDirectory", { backup: settingsRecovery.backupPath });
            await this.showMessage({
                type: "warning",
                title: t("errors.settingsRecovered"),
                message: t("errors.settingsRecovered"),
                detail,
                buttons: [t("common.done")],
                defaultId: 0,
                noLink: true,
            });
        }
        this.library.cleanupOldVersions();
        this.persistLayout();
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
        const chrome = nativeTheme.shouldUseDarkColors ? WINDOW_CHROME.dark : WINDOW_CHROME.light;
        return chrome.surface;
    }

    /** The title strip is `surface-sunken` with `fg-muted` glyphs; see the launcher's styles.css. */
    private launcherTitleBarOverlay(): Electron.TitleBarOverlayOptions {
        const chrome = nativeTheme.shouldUseDarkColors ? WINDOW_CHROME.dark : WINDOW_CHROME.light;
        return { color: chrome.surfaceSunken, symbolColor: chrome.fgMuted, height: TITLEBAR_HEIGHT };
    }

    focusLauncher(): void {
        if (this.booth) {
            this.focusBoothWindow();
            return;
        }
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
            booth: {
                settings: this.settingsStore.getBoothSettings(),
                pinConfigured: this.settingsStore.hasBoothPin(),
                active: this.booth !== null,
                gameId: this.booth?.gameId ?? null,
            },
            games,
            layout: this.currentLayout(),
            runningGameIds: [...this.running.keys()],
            features: {
                saveImport: "switch",
                revealInFileManager: true,
                dragAndDrop: true,
                boothMode: true,
                versionRollback: true,
            },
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
        // A booth owns the screen and the password; installing from a dropped or associated file
        // while it runs would only hide a launcher dialog behind the fullscreen game.
        if (this.booth) {
            return [];
        }
        const unique = [...new Set(files.map(file => path.resolve(file)))];
        const reports: InstallReport[] = [];
        for (const file of unique) {
            const report = await this.library.installFile(file, {
                confirmReplace: input => this.confirmReplace(input),
                confirmPublisher: input => this.confirmPublisher(input),
            });
            if (report.ok) this.saves.lifecycleChanged(report.gameId);
            reports.push(report);
        }
        if (reports.some(report => report.ok)) {
            this.persistLayout();
            this.notifyLibraryChanged(true);
        }
        return reports;
    }

    async removeGame(gameId: string): Promise<Result<{ removed: boolean; savesDeleted: boolean; retained?: boolean }>> {
        const game = this.library.get(gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        const consume = this.saves.removalDecision(gameId);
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
            // Enter is not the way to remove a game: the safe answer is the default.
            defaultId: 2,
            cancelId: 2,
            noLink: true,
        });
        if (response.response === 2) {
            return { ok: true, value: { removed: false, savesDeleted: false } };
        }
        const deleteSaves = response.response === 1;
        if (deleteSaves && !this.saves.confirmDirectory()) {
            return failure("io_error", this.settingsStore.pauseReason());
        }
        const savePath = deleteSaves ? this.saves.filePathFor(gameId) : "";
        const backupsDirectory = deleteSaves ? this.saves.backupsDirectory : "";
        const directories = deleteSaves
            ? [path.dirname(savePath), backupsDirectory].filter(isDirectoryAvailable)
            : [];
        let removed = false;
        let savesDeleted = false;
        let cleanup: (() => boolean) | undefined;
        try {
            return withDirectoryLocks(directories, () => {
                consume(deleteSaves);
                this.closeGameWindow(gameId);
                if (deleteSaves) cleanup = this.saves.prepareRemoval(gameId);
                this.library.remove(gameId);
                removed = true;
                this.saves.lifecycleChanged(gameId);
                this.libraryState.forget(gameId);
                this.persistLayout();
                const retained = cleanup?.() ?? false;
                savesDeleted = deleteSaves;
                this.notifyLibraryChanged(true);
                return { ok: true, value: { removed: true, savesDeleted, retained } };
            });
        } catch (error) {
            if (removed) {
                this.libraryState.forget(gameId);
                this.persistLayout();
                this.notifyLibraryChanged(true);
                const detail = this.saves.launcherError(error, gameId);
                return { ok: false, error: Object.assign(detail, {
                    removed: true, savesDeleted: false,
                    message: [t("errors.saveCleanupIncomplete"), detail.message].join("\n"),
                }) };
            }
            if (error instanceof DirectoryLockedError) {
                return failure("io_error", error.message);
            }
            if (error instanceof SaveStoreError) {
                return { ok: false, error: this.saves.launcherError(error, gameId) };
            }
            return { ok: false, error: toLauncherError(error, t("errors.removeFailed")) };
        }
    }

    async launchGame(request: LaunchRequest): Promise<Result<null>> {
        if (this.booth) {
            return failure("conflict", t("booth.errors.sessionRunning"));
        }
        const game = this.library.get(request.gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        if (game.manifest.hostApi > PLAYER_HOST_API_VERSION) {
            return failure("unsupported", t("errors.newerPlayer"));
        }
        if (!this.running.has(request.gameId) && !this.saves.isAvailable()) {
            if (!this.saves.confirmDirectory()) return failure("io_error", this.settingsStore.pauseReason());
            return { ok: false, error: this.saves.launcherError(new SaveStoreError("save_location_unavailable", [this.saves.directory])) };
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
        try {
            const mode = this.resolveLaunchMode(game, request.mode, request.saveId);
            if (!mode) {
                return failure("invalid_argument", t("errors.noSaves"));
            }
            this.openGameWindow(game, mode.mode, mode.saveId);
        } catch (error) {
            return { ok: false, error: toLauncherError(error, t("launcher.errors.launchFailed"), this.saves, game.gameId) };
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

    private settingsError(): Result<never> | null {
        const pauseReason = () => typeof this.settingsStore.pauseReason === "function"
            ? this.settingsStore.pauseReason()
            : t("errors.settingsUnavailable");
        if (!this.saves.confirmDirectory()) return failure("io_error", pauseReason());
        if (typeof this.settingsStore.confirmSettings === "function" && !this.settingsStore.confirmSettings()) {
            return failure("io_error", pauseReason());
        }
        return null;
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
        const error = this.settingsError();
        if (error) return error;
        const settings = this.settingsStore.update(patch);
        this.notifyLibraryChanged(true);
        return { ok: true, value: settings };
    }

    setBoothSettings(patch: unknown): Result<BoothSettings> {
        if (this.booth) {
            return failure("conflict", t("booth.errors.sessionRunning"));
        }
        const error = this.settingsError();
        if (error) return error;
        const merged = mergeBoothSettings(this.settingsStore.getBoothSettings(), patch);
        if (!merged) {
            return failure("invalid_argument", t("booth.errors.settingsInvalid"));
        }
        return { ok: true, value: this.settingsStore.setBoothSettings(merged) };
    }

    setBoothPin(pin: string | null): Result<{ configured: boolean }> {
        if (this.booth) {
            return failure("conflict", t("booth.errors.sessionRunning"));
        }
        if (pin !== null && !isValidBoothPin(pin)) {
            return failure(
                "invalid_argument",
                t("booth.errors.pinInvalid", {
                    min: BOOTH_LIMITS.pinLength.min,
                    max: BOOTH_LIMITS.pinLength.max,
                }),
            );
        }
        const error = this.settingsError();
        if (error) return error;
        this.settingsStore.setBoothPin(pin);
        this.notifyLibraryChanged(true);
        return { ok: true, value: { configured: pin !== null } };
    }

    /**
     * Starts a booth session for one game.
     *
     * Only one game runs at a time in booth mode: it owns the screen, and a stray window behind the
     * fullscreen one would be unreachable without the password. The exit password is required
     * before the session starts, so the operator cannot lock themselves out by accident.
     */
    startBooth(gameId: string): Result<null> {
        const game = this.library.get(gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        if (game.manifest.hostApi > PLAYER_HOST_API_VERSION) {
            return failure("unsupported", t("errors.newerPlayer"));
        }
        if (this.booth) {
            return failure("conflict", t("booth.errors.sessionRunning"));
        }
        if (this.running.size > 0) {
            return failure("conflict", t("booth.errors.gameRunning"));
        }
        const error = this.settingsError();
        if (error) return error;
        if (!this.settingsStore.hasBoothPin()) {
            return failure("invalid_argument", t("booth.errors.pinRequired"));
        }
        if (!this.saves.isAvailable()) {
            if (!this.saves.confirmDirectory()) return failure("io_error", this.settingsStore.pauseReason());
            return { ok: false, error: this.saves.launcherError(new SaveStoreError("save_location_unavailable", [this.saves.directory])) };
        }
        const settings = this.settingsStore.getBoothSettings();
        const state = this.libraryState.get(game.gameId);
        const mode = this.effectiveLaunchModeFor(
            game,
            state.launchModeOverride ?? this.settingsStore.get().defaultLaunchMode,
        );
        const session = new BoothSession({
            gameId,
            settings,
            verifyPin: pin => this.settingsStore.verifyBoothPin(pin),
            publish: overlay => this.sendBoothOverlay(overlay),
            setMuted: muted => this.setBoothAudioMuted(muted),
            resetGame: nextGameId => this.resetBoothGame(nextGameId),
            exit: () => this.exitBooth(),
            log: message => this.appendGameLog(this.booth?.gameId ?? gameId, message),
        });
        this.booth = session;
        try {
            this.openGameWindow(game, mode, undefined, session);
        } catch (error) {
            this.booth = null;
            session.dispose();
            return { ok: false, error: toLauncherError(error, t("launcher.errors.launchFailed"), this.saves, game.gameId) };
        }
        session.start();
        if (settings.keepScreenAwake) {
            this.boothPowerBlockerId = powerSaveBlocker.start("prevent-display-sleep");
        }
        this.libraryState.recordLaunch(game.gameId, new Date().toISOString());
        this.notifyLibraryChanged(true);
        const launcher = this.launcherWindow;
        if (launcher && !launcher.isDestroyed()) {
            launcher.hide();
        }
        return { ok: true, value: null };
    }

    /** Called after a booth closes, so external package requests can resume. */
    onBoothEnded(listener: () => void): () => void {
        this.boothEndListeners.add(listener);
        return () => this.boothEndListeners.delete(listener);
    }

    isBoothActive(): boolean {
        return this.booth !== null;
    }

    /** Stops a quit while a booth session runs and opens the exit prompt instead. */
    interceptQuit(): boolean {
        if (!this.booth) {
            return false;
        }
        this.booth.requestExit();
        this.focusBoothWindow();
        return true;
    }

    handleBoothReady(senderId: number): void {
        const entry = this.boothEntryForSender(senderId);
        if (!entry || !this.booth) {
            return;
        }
        entry.window.webContents.send(GAME_CHANNEL.boothOverlay, this.booth.currentOverlay());
    }

    handleBoothActivity(senderId: number): void {
        if (!this.boothEntryForSender(senderId)) {
            return;
        }
        this.booth?.handleActivity();
    }

    handleBoothAction(senderId: number, payload: unknown): { ok: boolean } {
        if (!this.booth || !this.boothEntryForSender(senderId)) {
            return { ok: false };
        }
        const action = parseBoothAction(payload);
        if (!action) {
            return { ok: false };
        }
        this.booth.handleAction(action);
        return { ok: true };
    }

    listSaves(gameId: string): SaveListResult {
        this.saves.cancelReview?.();
        if (!this.library.get(gameId)) {
            return failure("not_found", t("errors.notInstalled"));
        }
        try {
            const { headers, ...status } = this.saves.listForLauncher(gameId);
            return { ok: true, ...status, value: headers.map(toSlotSummary) };
        } catch (error) {
            return { ok: false, error: this.locationError(error, gameId) };
        }
    }

    readSavePreview(gameId: string, id: string): Result<string | null> {
        if (!this.library.get(gameId)) return failure("not_found", t("errors.notInstalled"));
        try {
            return { ok: true, value: this.saves.get(gameId).readPreviewDataUrl(id) };
        } catch (error) {
            return { ok: false, error: this.saves.launcherError(error, gameId) };
        }
    }

    deleteSave(gameId: string, id: string): Result<{ deleted: boolean }> {
        if (!this.library.get(gameId)) return failure("not_found", t("errors.notInstalled"));
        if (this.running.has(gameId)) {
            return failure("conflict", t("errors.gameRunningDelete"));
        }
        try {
            return { ok: true, value: { deleted: this.saves.get(gameId).delete(id) } };
        } catch (error) {
            return { ok: false, error: this.saves.launcherError(error, gameId) };
        }
    }

    async exportSave(gameId: string): Promise<Result<{ path: string } | null>> {
        const game = this.library.get(gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        const defaultName = `${path.basename(this.saves.filePathFor(gameId), ".nlsave")}-${dateStamp()}-${randomUUID()}.nlsave`;
        try {
            const consume = this.saves.get(gameId).select("export");
            const options = {
                title: t("saves.dialog.exportTitle"),
                defaultPath: path.join(app.getPath("documents"), defaultName),
                filters: [{ name: t("saves.dialog.exportFilter"), extensions: ["nlsave"] }],
            };
            const result = this.launcherWindow
                ? await dialog.showSaveDialog(this.launcherWindow, options)
                : await dialog.showSaveDialog(options);
            if (result.canceled || !result.filePath) {
                return { ok: true, value: null };
            }
            consume().exportTo(result.filePath);
            return { ok: true, value: { path: result.filePath } };
        } catch (error) {
            return { ok: false, error: this.saves.launcherError(error, gameId) };
        }
    }

    async importSave(gameId: string): Promise<Result<{ imported: true; slotCount: number } | null>> {
        const game = this.library.get(gameId);
        if (!game) {
            return failure("not_found", t("errors.notInstalled"));
        }
        if (this.running.has(gameId)) {
            return failure("conflict", t("errors.gameRunningImport"));
        }
        try {
            const consume = this.saves.get(gameId).select("import");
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
            if (this.running.has(gameId)) {
                return failure("conflict", t("errors.gameRunningImport"));
            }
            const store = consume();
            const { incoming, current, confirm } = store.prepareImport(result.filePaths[0]);
            const describe = (file: typeof incoming) => [
                file.path,
                t("saves.dialog.contents", { slots: file.slots, keys: file.persistence }),
                t("saves.locationReview.version", { version: file.version, sha256: file.sha256.slice(0, 16) }),
            ].join("\n");
            const response = await this.showMessage({
                type: "warning", title: t("saves.dialog.importTitle"),
                message: t(current ? "saves.dialog.replaceSave" : "saves.dialog.createSave", { gameId }),
                detail: [t("saves.candidate"), describe(incoming), "", t("saves.main"),
                    current ? describe(current) : `${store.filePath}\n${t("saves.fileAbsent")}`].join("\n"),
                buttons: [t(current ? "saves.dialog.replace" : "common.import"), t("common.cancel")],
                defaultId: 1, cancelId: 1, noLink: true,
            });
            if (response.response !== 0) return { ok: true, value: null };
            if (!this.library.get(gameId)) return failure("not_found", t("errors.notInstalled"));
            if (this.running.has(gameId)) return failure("conflict", t("errors.gameRunningImport"));
            const summary = confirm();
            this.notifyLibraryChanged(true);
            return { ok: true, value: { imported: true, slotCount: summary.count } };
        } catch (error) {
            return { ok: false, error: this.saves.launcherError(error, gameId) };
        }
    }

    revealSave(gameId: string): Result<null> {
        if (!this.library.get(gameId)) return failure("not_found", t("errors.notInstalled"));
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
            if (!this.saves.confirmDirectory()) return failure("io_error", this.settingsStore.pauseReason());
            return { ok: false, error: this.saves.launcherError(new SaveStoreError("save_location_unavailable", [this.saves.directory])) };
        }
        void shell.openPath(this.saves.directory);
        return { ok: true, value: null };
    }

    private locationError(error: unknown, gameId?: string) {
        const failure = this.saves.launcherError(error, gameId);
        if (failure.recovery && "locationReview" in failure.recovery) {
            try { this.locationSetting(); }
            catch { failure.recovery.locationReview = failure.recovery.locationReview === "linked" ? "both" : "settings"; }
        }
        return failure;
    }

    /** The settings owner supplies the durable choice. A retained configuration cannot authorize a rebind. */
    private locationSetting(directory = this.saves.directory): string {
        const file = this.paths.settingsFile;
        const parent = path.dirname(file);
        const dir = fs.lstatSync(parent, { bigint: true });
        const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!dir.isDirectory() || fs.realpathSync(parent) !== parent || !dir.ino || (stat && (!stat.isFile() || !stat.ino || stat.nlink !== 1n))
            || fs.readdirSync(parent).some(name => {
                if (name.endsWith(".prior")) return true;
                if (!name.startsWith(".cleanup-")) return false;
                const folder = path.join(parent, name);
                return !fs.lstatSync(folder).isDirectory() || fs.readdirSync(folder).some(item => item.endsWith(".prior"));
            })) throw new Error(t("saves.locationReview.settings"));
        const raw = stat ? fs.readFileSync(file, "utf8") : "{}";
        const data = JSON.parse(raw);
        const selected = this.settingsStore.getSavesDirectory();
        if (!data || typeof data !== "object" || Array.isArray(data) || (data.savesDirectory ?? null) !== selected
            || (selected ?? this.paths.savesDir) !== directory) throw new Error(t("saves.locationReview.settings"));
        return `${dir.dev}:${dir.ino}:${stat?.dev}:${stat?.ino}:${stat?.ctimeNs}:${raw}`;
    }

    async reviewSaveLocation(gameId: string): Promise<Result<SaveLocationReview>> {
        this.saves.cancelReview();
        if (typeof gameId !== "string" || !isValidGameId(gameId) || !this.library.get(gameId)) return failure("not_found", t("errors.notInstalled"));
        if (this.running.size) return failure("conflict", t("errors.saveLocationGameRunning"));
        let setting;
        try { setting = this.locationSetting(); }
        catch { return failure("conflict", t("saves.locationReview.settings")); }
        try {
            return { ok: true, value: this.saves.beginReview(gameId, setting) };
        } catch (error) {
            const cause = error instanceof SaveStoreError ? `\n${this.saves.launcherError(error).message}` : "";
            return failure("conflict", t("saves.locationReview.blocked") + cause);
        }
    }

    cancelSaveLocation(id: string): Result<null> {
        this.saves.cancelReview(id);
        return { ok: true, value: null };
    }

    confirmSaveLocation(id: string): Result<null> {
        let settings = false;
        try {
            if (this.running.size) {
                this.saves.cancelReview();
                return failure("conflict", t("errors.saveLocationGameRunning"));
            }
            const previous = this.saves.directory;
            this.saves.confirmReview(id, () => {
                settings = true;
                const result = this.locationSetting(previous);
                settings = false;
                return result;
            });
        } catch {
            return failure("conflict", t(settings ? "saves.locationReview.settings" : "saves.locationReview.changed"));
        }
        this.notifyLibraryChanged(true);
        return { ok: true, value: null };
    }

    async chooseSaveLocation(): Promise<Result<SaveLocationChange | null>> {
        if (this.running.size > 0) {
            return failure("conflict", t("errors.saveLocationGameRunning"));
        }
        const error = this.settingsError();
        if (error) return error;
        let recheck;
        try { recheck = this.saves.locationDecision(); }
        catch (error) { return { ok: false, error: this.locationError(error) }; }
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
        try { recheck(); }
        catch (error) { return { ok: false, error: this.locationError(error) }; }
        const normalized = path.normalize(target);
        return this.moveSavesTo(normalized, sameDirectory(normalized, this.paths.savesDir) ? null : normalized);
    }

    async resetSaveLocation(): Promise<Result<SaveLocationChange | null>> {
        if (this.running.size > 0) {
            return failure("conflict", t("errors.saveLocationGameRunning"));
        }
        const error = this.settingsError();
        if (error) return error;
        try {
            this.saves.checkRelocation(this.paths.savesDir);
        } catch (error) {
            if (error instanceof SaveStoreError) return { ok: false, error: this.locationError(error) };
            const reason = error instanceof Error ? error.message : String(error);
            return failure("io_error", `${t("errors.saveLocationMoveFailedDetail", { reason })} (${this.saves.directory})`);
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

    listGameVersions(gameId: string): Result<GameVersion[]> {
        if (!this.library.get(gameId)) {
            return failure("not_found", t("errors.notInstalled"));
        }
        return { ok: true, value: this.library.versions(gameId) };
    }

    activateGameVersion(gameId: string, installId: string): Result<{ version: string }> {
        if (this.running.has(gameId)) {
            return failure("conflict", t("errors.gameRunningDelete"));
        }
        const activated = this.library.activateVersion(gameId, installId);
        if (!activated) {
            return failure("not_found", t("errors.versionMissing"));
        }
        // Saves are shared between installed versions, but the cached store must be reopened
        // against the switched installation before the next snapshot, read or launch.
        this.saves.lifecycleChanged(gameId);
        this.notifyLibraryChanged(true);
        return { ok: true, value: activated };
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
        return resolveGameSender({
            running: this.runningByWebContents,
            isAlive: entry => !entry.window.isDestroyed(),
            originFor: gameId => this.server.originFor(gameId),
            senderId: event.sender.id,
            frameUrl: event.senderFrame?.url,
        });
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
            booth: entry.context.booth,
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
        if (response.ok && (payload.method === "saves.write" || payload.method === "saves.delete"
            || payload.method === "persistence.setValue" || payload.method === "persistence.removeValue")) {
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
        if (this.booth) {
            this.booth.dispose();
            this.booth = null;
        }
        this.stopBoothPowerBlocker();
        this.clearBoothCrashTimer();
        this.clearBoothHangTimer();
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
        const error = this.settingsError();
        if (error) return error;
        const current = this.saves.directory;
        const relocationFailure = (error: unknown) => {
            if (error instanceof SaveStoreError) return { ok: false as const, error: this.locationError(error) };
            const reason = error instanceof Error ? error.message : String(error);
            return failure("io_error", `${t("errors.saveLocationMoveFailedDetail", { reason })} (${current})`);
        };
        let committed = false;
        const warnings: string[] = [];
        const persist = (beforeCommit?: () => void) => {
            try {
                this.settingsStore.setSavesDirectory(custom, beforeCommit);
            } catch (error) {
                if (!(error instanceof SettingsCommittedError)) throw error;
                // Let relocation finish preserving the old handles before reporting the error.
                warnings.push(error.message);
            }
            committed = true;
        };
        const changedWithError = () => failure("io_error",
            `${t("settings.saveLocationChanged")} (${target}). ${warnings.join(". ")}`);
        try {
            try { this.saves.checkRelocation(target); }
            catch (error) { return relocationFailure(error); }
            if (sameDirectory(current, target)) {
                persist();
                if (warnings.length) return changedWithError();
                return { ok: true, value: { path: target, moved: 0, conflicts: 0 } };
            }
            const problem = checkSaveDirectory(target, [this.paths.gamesDir, this.saves.backupsDirectory]);
            if (problem) {
                return failure("invalid_argument", directoryProblemMessage(problem));
            }

            let recheck;
            try { recheck = this.saves.locationDecision(); }
            catch (error) { return relocationFailure(error); }
            let plan: RelocationPlan;
            try { plan = planRelocation(current, target); }
            catch (error) { return relocationFailure(error); }
            let policy: ConflictPolicy = "keepTarget";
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
            } else if (plan.sourceMissing) {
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

            if (this.running.size > 0) {
                return failure("conflict", t("errors.saveLocationGameRunning"));
            }
            if (!this.saves.confirmDirectory()) return failure("io_error", this.settingsStore.pauseReason());
            if (current !== this.saves.directory) {
                return failure("conflict", t("errors.saveLocationMoveFailed"));
            }
            try {
                recheck();
                this.saves.checkRelocation(target);
            } catch (error) {
                return relocationFailure(error);
            }
            this.saves.closeAll();
            const result = relocateSaves(plan, policy, timeStamp(), beforeCommit => {
                try {
                    this.saves.setDirectory(target, true);
                    persist(beforeCommit);
                } catch (error) {
                    this.saves.setDirectory(current, true);
                    throw error;
                }
            });
            if (warnings.length) return changedWithError();
            return { ok: true, value: { path: target, ...result } };
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            if (committed) {
                warnings.push(reason);
                return changedWithError();
            }
            if (error instanceof SettingsUnconfirmedError) {
                return failure("io_error", `${reason}. ${t("errors.saveLocations", { current, target })}`);
            }
            return failure("io_error", `${t("errors.saveLocationMoveFailedDetail", { reason })} (${current})`);
        } finally {
            if (committed) this.notifyLibraryChanged(true);
        }
    }

    private describeGame(game: InstalledGame, settings: LauncherSettings): LibraryGame {
        const state = this.libraryState.get(game.gameId);
        const override = state.launchModeOverride ?? null;
        const effective = this.effectiveLaunchModeFor(game, state.launchModeOverride ?? settings.defaultLaunchMode);
        let saveStatus;
        let saveCount = 0;
        let saveHealth: "ok" | "corrupt" = "ok";
        let latestSaveAt: string | null = null;
        let latestSaveId: string | null = null;
        let latestLine: string | null = null;
        let latestSpeaker: string | null = null;
        try {
            const summary = this.saves.peek(game.gameId);
            saveStatus = summary.saveStatus;
            saveCount = summary.count;
            latestSaveAt = summary.latestUpdatedAt;
            latestSaveId = summary.latestSaveId;
            latestLine = summary.latestLine;
            latestSpeaker = summary.latestSpeaker;
        } catch (error) {
            // A damaged save file must not hide the game from the launcher, but it must not look
            // like a game that never saved either.
            saveHealth = "corrupt";
            saveStatus = restrictedStatus(this.saves.launcherError(error, game.gameId));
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
            ...{ saveStatus },
            lastPlayedAt: state.lastPlayedAt ?? null,
            launchCount: state.launchCount,
            launchModeOverride: override,
            effectiveLaunchMode: effective,
            saveCount,
            saveHealth,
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
            const store = this.saves.get(game.gameId);
            const { headers, fileState, evidence, reason } = store.listForLauncher();
            const target = saveId === undefined ? headers[0] : headers.find(header => header.id === saveId);
            if (!target && (fileState === "incomplete" || saveId !== undefined)) {
                throw new SaveStoreError(reason ?? "save_slot_missing", [store.filePath], evidence);
            }
            return target ? { mode: "continue", saveId: target.id } : null;
        }
        if (requested === "quickStart" && game.manifest.capabilities.quickStart === true) {
            return { mode: "quickStart" };
        }
        return { mode: "start" };
    }

    /** The default action for a game's tile, after the per-game override and the capability check. */
    private effectiveLaunchModeFor(game: InstalledGame, requested: DefaultLaunchMode): DefaultLaunchMode {
        if (requested === "quickStart" && game.manifest.capabilities.quickStart !== true) {
            return "start";
        }
        return requested;
    }

    private openGameWindow(
        game: InstalledGame,
        mode: LaunchMode,
        saveId?: string,
        booth: BoothSession | null = null,
    ): void {
        this.saves.get(game.gameId).checkLaunch();
        this.server.mount(game);
        const boothActive = booth !== null;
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
            // A booth is a kiosk: no title bar, no menu, no Escape back to a desktop. The password
            // prompt in the page is the only way out.
            ...(boothActive ? { fullscreen: true, kiosk: true } : {}),
            webPreferences: {
                preload: path.join(__dirname, "../preload/game.js"),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                webSecurity: true,
                spellcheck: false,
                ...(boothActive ? { devTools: false } : {}),
            },
        });
        window.setMenu(null);
        if (boothActive) {
            window.setMenuBarVisibility(false);
            window.setFullScreen(true);
            window.setKiosk(true);
        }
        const context: GameContext = {
            installation: installationOf(game),
            gameId: game.gameId,
            manifest: game.manifest,
            installDir: game.installDir,
            launchOptions,
            window,
            booth: boothActive,
            restart: () => this.restartGame(game.gameId),
        };
        const entry: RunningGame = {
            gameId: game.gameId,
            game,
            window,
            context,
            webContentsId: window.webContents.id,
        };
        this.saves.setRunning(game.gameId, true);
        this.running.set(game.gameId, entry);
        this.runningByWebContents.set(entry.webContentsId, entry);

        window.webContents.setWindowOpenHandler(details => {
            // External links would leave the kiosk for a browser window a player could use.
            if (!boothActive) {
                openExternalIfAllowed(details.url);
            }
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
                if (!boothActive) {
                    openExternalIfAllowed(url);
                }
            }
        });
        window.webContents.on("will-attach-webview", event => event.preventDefault());
        if (!boothActive) {
            // A test session can open the console and reload the page without restarting the app.
            window.webContents.on("before-input-event", (event, input) => {
                if (input.type !== "keyDown") {
                    return;
                }
                const key = input.key.toLowerCase();
                const modified = input.control || input.meta;
                if (input.key === "F12" || (modified && input.shift && (key === "i" || input.code === "KeyI"))) {
                    event.preventDefault();
                    window.webContents.toggleDevTools();
                    return;
                }
                if (input.key === "F5" || (modified && key === "r")) {
                    event.preventDefault();
                    window.webContents.reloadIgnoringCache();
                }
            });
        }
        if (boothActive) {
            window.webContents.on("before-input-event", (event, input) => {
                if (input.type !== "keyDown") {
                    return;
                }
                const isExitChord = (input.control || input.meta)
                    && input.shift
                    && input.alt
                    && (input.key.toLowerCase() === "q" || input.code === "KeyQ");
                if (isExitChord) {
                    event.preventDefault();
                    booth.requestExit();
                    this.focusBoothWindow();
                }
            });
            // A game or its page can ask to leave fullscreen; the kiosk window goes back in.
            window.on("leave-full-screen", () => {
                if (this.booth === booth && !window.isDestroyed()) {
                    window.setFullScreen(true);
                }
            });
            // A hung renderer cannot draw the overlay, so an unresponsive window is reopened after
            // a grace period. A page that starts answering again cancels the restart.
            window.on("unresponsive", () => {
                if (this.booth !== booth || this.quitting || this.boothHangTimer !== null) {
                    return;
                }
                this.appendGameLog(game.gameId, "Game window stopped responding");
                this.boothHangTimer = setTimeout(() => {
                    this.boothHangTimer = null;
                    if (this.booth !== booth || this.quitting) {
                        return;
                    }
                    this.appendGameLog(game.gameId, "Still unresponsive; reopening the game");
                    this.restartBoothWindow();
                    if (this.booth !== booth) {
                        return;
                    }
                    booth.onWindowRecreated();
                    if (!booth.settings.restartOnCrash) {
                        booth.requestExit();
                    }
                }, 10_000);
            });
            window.on("responsive", () => {
                if (this.boothHangTimer === null) {
                    return;
                }
                clearTimeout(this.boothHangTimer);
                this.boothHangTimer = null;
                this.appendGameLog(game.gameId, "Game window responded again");
            });
            // Alt+F4, Cmd+W and the game's own `window.close()` all arrive here.
            window.on("close", event => {
                if (this.quitting || this.booth !== booth) {
                    return;
                }
                event.preventDefault();
                booth.requestExit();
                this.focusBoothWindow();
            });
        }
        window.webContents.on("render-process-gone", (_event, details) => {
            this.handleRenderProcessGone(entry, details.reason);
        });
        window.once("ready-to-show", () => window.show());
        window.on("closed", () => {
            const boothEnded = boothActive && this.booth === booth && !this.boothRestarting;
            this.finalizeRunning(entry);
            if (boothEnded) {
                this.handleBoothWindowClosed();
            }
        });
        this.notifyGameState(game.gameId, true, window.webContents.id);
        void window.loadURL(this.server.urlFor(game));
    }

    private restartGame(gameId: string): void {
        const entry = this.running.get(gameId);
        if (!entry) {
            return;
        }
        if (this.booth?.gameId === gameId) {
            this.restartBoothWindow();
            this.booth.onWindowRecreated();
            this.notifyLibraryChanged(true);
            return;
        }
        const game = entry.game;
        const options = entry.context.launchOptions;
        this.finalizeRunning(entry);
        entry.window.destroy();
        this.openGameWindow(game, options.mode, options.saveId);
        this.notifyLibraryChanged(true);
    }

    /**
     * Replaces the booth game window. `clearData` is what an idle reset uses: the window is
     * destroyed first so the game cannot write a last save after the wipe, then the configured
     * data is removed and a fresh window opens against the same session.
     *
     * `nextGameId` is what a rotating booth shows after the reset. Returns the game actually
     * opened, or null when the window could not be replaced.
     */
    private replaceBoothWindow(options: { clearData: boolean; nextGameId?: string }): string | null {
        const booth = this.booth;
        if (!booth) {
            return null;
        }
        const currentEntry = this.running.get(booth.gameId);
        if (!currentEntry) {
            this.handleBoothWindowClosed();
            return null;
        }
        const next = options.nextGameId && options.nextGameId !== booth.gameId
            ? this.library.get(options.nextGameId)
            : null;
        if (options.nextGameId && options.nextGameId !== booth.gameId && !next) {
            this.appendGameLog(booth.gameId, `Booth queue named an uninstalled game: ${options.nextGameId}`);
        }
        const game = next ?? currentEntry.game;
        this.boothRestarting = true;
        try {
            this.clearBoothCrashTimer();
            this.clearBoothHangTimer();
            this.finalizeRunning(currentEntry);
            currentEntry.window.destroy();
            if (options.clearData) {
                // Both the game being left and the one being opened start clean: a visitor's
                // progress must not survive the reset, on either title.
                this.clearBoothData(booth, next ? [currentEntry.gameId, next.gameId] : [currentEntry.gameId]);
            }
            this.openGameWindow(game, "start", undefined, booth);
        } catch (error) {
            this.appendGameLog(booth.gameId, `Booth restart failed: ${describeError(error)}`);
            this.boothRestarting = false;
            this.exitBooth();
            return null;
        }
        this.boothRestarting = false;
        if (next) {
            this.libraryState.recordLaunch(next.gameId, new Date().toISOString());
        }
        this.notifyLibraryChanged(true);
        return game.gameId;
    }

    private resetBoothGame(nextGameId?: string): string | null {
        return this.replaceBoothWindow({ clearData: true, ...(nextGameId ? { nextGameId } : {}) });
    }

    private restartBoothWindow(): void {
        this.replaceBoothWindow({ clearData: false });
    }

    private clearBoothData(booth: BoothSession, gameIds: string[]): void {
        for (const gameId of gameIds) {
            if (booth.settings.clearSaves) {
                try {
                    this.saves.get(gameId).clearAll();
                } catch (error) {
                    this.appendGameLog(gameId, `Clearing saves failed: ${describeError(error)}`);
                }
            }
            if (booth.settings.clearProgress) {
                const game = this.library.get(gameId);
                if (game) {
                    this.progress.clear(game.installDir);
                }
            }
        }
    }

    /**
     * A dead renderer cannot draw the exit prompt. The game is reopened; when crash restarts are
     * turned off the prompt opens at once, so staff still need the password to take over.
     */
    private handleRenderProcessGone(entry: RunningGame, reason: string): void {
        if (this.quitting) {
            return;
        }
        const booth = this.booth;
        if (booth && booth.gameId === entry.gameId) {
            this.appendGameLog(entry.gameId, `Renderer stopped (${reason}); reopening the game`);
            this.clearBoothHangTimer();
            if (this.boothCrashTimer !== null) {
                return;
            }
            this.boothCrashTimer = setTimeout(() => {
                this.boothCrashTimer = null;
                if (this.booth !== booth || this.quitting) {
                    return;
                }
                this.restartBoothWindow();
                if (this.booth !== booth) {
                    return;
                }
                booth.onWindowRecreated();
                if (!booth.settings.restartOnCrash) {
                    booth.requestExit();
                }
            }, 1_500);
            return;
        }

        const options = entry.context.launchOptions;
        const game = entry.game;
        this.appendGameLog(game.gameId, `Renderer stopped (${reason})`);
        void this.showMessage({
            type: "warning",
            title: t("game.crashed.title"),
            message: t("game.crashed.title"),
            detail: t("game.crashed.detail"),
            buttons: [t("common.retry"), t("common.back")],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
        }, entry.window).then(({ response }) => {
            if (this.quitting || this.running.get(game.gameId) !== entry) {
                return;
            }
            if (response === 0) {
                this.finalizeRunning(entry);
                entry.window.destroy();
                this.openGameWindow(game, options.mode, options.saveId);
                this.notifyLibraryChanged(true);
                return;
            }
            this.closeGameWindow(game.gameId);
        }).catch(error => {
            this.appendGameLog(game.gameId, `Renderer recovery prompt failed: ${describeError(error)}`);
            this.closeGameWindow(game.gameId);
        });
    }

    private handleBoothWindowClosed(): void {
        const booth = this.booth;
        if (!booth) {
            return;
        }
        this.booth = null;
        booth.dispose();
        this.stopBoothPowerBlocker();
        this.clearBoothCrashTimer();
        this.clearBoothHangTimer();
        this.showLauncher();
        this.notifyLibraryChanged(true);
        for (const listener of this.boothEndListeners) listener();
    }

    private exitBooth(): void {
        const booth = this.booth;
        if (!booth) {
            return;
        }
        // Cleared before the window is destroyed, so its `close` event is no longer intercepted.
        this.booth = null;
        booth.dispose();
        this.stopBoothPowerBlocker();
        this.clearBoothCrashTimer();
        this.clearBoothHangTimer();
        const entry = this.running.get(booth.gameId);
        if (entry) {
            this.finalizeRunning(entry);
            entry.window.destroy();
        }
        this.showLauncher();
        this.notifyLibraryChanged(true);
        for (const listener of this.boothEndListeners) listener();
    }

    private showLauncher(): void {
        const window = this.launcherWindow;
        if (!window || window.isDestroyed()) {
            this.createLauncherWindow();
            return;
        }
        if (window.isMinimized()) {
            window.restore();
        }
        window.show();
        window.focus();
    }

    private focusBoothWindow(): void {
        const booth = this.booth;
        const entry = booth ? this.running.get(booth.gameId) : null;
        if (!entry || entry.window.isDestroyed()) {
            return;
        }
        if (entry.window.isMinimized()) {
            entry.window.restore();
        }
        entry.window.show();
        entry.window.focus();
    }

    private boothEntryForSender(senderId: number): RunningGame | null {
        const booth = this.booth;
        if (!booth) {
            return null;
        }
        const entry = this.running.get(booth.gameId);
        if (!entry || entry.webContentsId !== senderId || entry.window.isDestroyed()) {
            return null;
        }
        return entry;
    }

    private sendBoothOverlay(state: BoothOverlayState): void {
        const booth = this.booth;
        if (!booth) {
            return;
        }
        const entry = this.running.get(booth.gameId);
        if (entry && !entry.window.isDestroyed()) {
            entry.window.webContents.send(GAME_CHANNEL.boothOverlay, state);
        }
    }

    private setBoothAudioMuted(muted: boolean): void {
        const booth = this.booth;
        if (!booth) {
            return;
        }
        const entry = this.running.get(booth.gameId);
        if (entry && !entry.window.isDestroyed()) {
            entry.window.webContents.setAudioMuted(muted);
        }
    }

    private stopBoothPowerBlocker(): void {
        if (this.boothPowerBlockerId !== null) {
            powerSaveBlocker.stop(this.boothPowerBlockerId);
            this.boothPowerBlockerId = null;
        }
    }

    private clearBoothCrashTimer(): void {
        if (this.boothCrashTimer !== null) {
            clearTimeout(this.boothCrashTimer);
            this.boothCrashTimer = null;
        }
    }

    private clearBoothHangTimer(): void {
        if (this.boothHangTimer !== null) {
            clearTimeout(this.boothHangTimer);
            this.boothHangTimer = null;
        }
    }

    private appendGameLog(gameId: string, message: string): void {
        try {
            const file = path.join(this.paths.logsDir, `${gameStorageKey(gameId)}.log`);
            fs.appendFileSync(file, `${new Date().toISOString()} [booth] ${message}\n`, "utf-8");
        } catch {
            // Booth logging is best effort, like the game's own log.
        }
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
        this.saves.setRunning(entry.gameId, false);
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

    private showMessage(
        options: MessageBoxOptions,
        parent: BrowserWindow | null = this.launcherWindow,
    ): Promise<MessageBoxReturnValue> {
        return parent && !parent.isDestroyed()
            ? dialog.showMessageBox(parent, options)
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

/**
 * The game page is external input, so its overlay actions are rebuilt here instead of trusted.
 * Unknown fields are dropped and an unknown action is refused.
 */
function parseBoothAction(value: unknown): BoothAction | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;
    switch (record.action) {
        case "cancelIdle":
        case "restartNow":
        case "cancelExit":
            return { action: record.action };
        case "submitPin":
            return typeof record.pin === "string"
                ? { action: "submitPin", pin: record.pin }
                : null;
        default:
            return null;
    }
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function installationOf(game: InstalledGame) {
    return JSON.stringify([game.installDir, game.current.installId, game.current.installedAt, game.current.version]);
}
