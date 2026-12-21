import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writePlayerPackage } from "@narraleaf/player-format/node";

const electronMock = vi.hoisted(() => {
    let nextWebContentsId = 1;
    class BrowserWindowMock {
        static instances: BrowserWindowMock[] = [];
        readonly webContents = {
            id: nextWebContentsId++,
            on: (): void => undefined,
            once: (): void => undefined,
            setWindowOpenHandler: (): void => undefined,
            send: (): void => undefined,
            toggleDevTools: (): void => undefined,
            reloadIgnoringCache: (): void => undefined,
        };
        constructor(readonly options: unknown) {
            BrowserWindowMock.instances.push(this);
        }
        setMenu = (): void => undefined;
        setMenuBarVisibility = (): void => undefined;
        setFullScreen = (): void => undefined;
        setKiosk = (): void => undefined;
        isDestroyed = (): boolean => false;
        isMinimized = (): boolean => false;
        show = (): void => undefined;
        focus = (): void => undefined;
        restore = (): void => undefined;
        on = (): void => undefined;
        once = (): void => undefined;
        loadURL = async (): Promise<void> => undefined;
        destroy = (): void => undefined;
    }
    return {
        app: {
            getPath: vi.fn(),
            setPath: vi.fn(),
        },
        BrowserWindow: BrowserWindowMock,
        dialog: {
            showErrorBox: vi.fn(),
            showMessageBox: vi.fn(),
            showOpenDialog: vi.fn(),
            showSaveDialog: vi.fn(),
        },
        nativeTheme: {
            themeSource: "system",
            on: vi.fn(),
        },
        powerSaveBlocker: {
            start: vi.fn(() => 1),
            stop: vi.fn(),
        },
        shell: {
            openPath: vi.fn(async () => ""),
            openExternal: vi.fn(async () => undefined),
            showItemInFolder: vi.fn(),
        },
    };
});

vi.mock("electron", () => electronMock);

const gameServerMock = vi.hoisted(() => {
    class GameContentServerMock {
        port = 18345;
        start = vi.fn(async (): Promise<void> => undefined);
        mount = vi.fn();
        unmount = vi.fn();
        isMounted = vi.fn(() => false);
        urlFor = vi.fn(() => "http://mewbaka.game.game.localhost:18345/index.html");
        originFor = vi.fn(() => "http://mewbaka.game.game.localhost:18345");
        close = vi.fn(async (): Promise<void> => undefined);
    }
    return { GameContentServer: GameContentServerMock };
});

vi.mock("./game-server", () => ({ GameContentServer: gameServerMock.GameContentServer }));

import { AppController } from "./app-controller";
import { DEFAULT_PLAYER_CLI_OPTIONS } from "./cli-options";
import { configurePlayerCli, configurePlayerElectronPaths } from "./paths";

const gameId = "@mewbaka/game";

let root: string;

beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "nl-app-version-"));
    electronMock.BrowserWindow.instances = [];
    electronMock.app.getPath.mockReset();
    electronMock.app.setPath.mockReset();
    electronMock.dialog.showMessageBox.mockReset();
    electronMock.dialog.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
    electronMock.app.getPath.mockImplementation((name: string) => {
        switch (name) {
            case "userData":
                return path.join(root, "user-data");
            case "exe":
                return path.join(root, "NarraLeaf Player");
            case "appData":
                return path.join(root, "app-data");
            case "home":
                return root;
            default:
                throw new Error(`Unexpected Electron path: ${name}`);
        }
    });
});

afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
});

describe("version activation with shared saves", () => {
    it("refreshes the save store and keeps snapshot, reads and launches working after switching", async () => {
        const dataDir = path.join(root, "player-data");
        configurePlayerCli({ ...DEFAULT_PLAYER_CLI_OPTIONS, dataDir });
        configurePlayerElectronPaths();
        const controller = new AppController("0.1.0-test");
        await controller.start();
        try {
            const firstPackage = await buildPackage("1.0.0");
            const secondPackage = await buildPackage("2.0.0");
            const prompts = { confirmReplace: async () => true, confirmPublisher: async () => true };
            expect(await controller.library.installFile(firstPackage, prompts)).toMatchObject({ ok: true });
            expect(await controller.library.installFile(secondPackage, prompts)).toMatchObject({ ok: true });

            const beforeStore = controller.saves.get(gameId);
            beforeStore.write({
                id: "slot-1",
                savedGame: { chapter: 1 },
                capture: null,
                metadata: null,
                compatibility: undefined,
                playtimeSeconds: undefined,
            });
            expect(controller.snapshot().games.find(game => game.gameId === gameId)).toMatchObject({
                version: "2.0.0",
                saveCount: 1,
            });
            const versions = controller.listGameVersions(gameId);
            expect(versions.ok).toBe(true);
            const oldVersion = versions.ok ? versions.value.find(version => !version.active) : undefined;
            expect(oldVersion).toBeDefined();

            const closeSpy = vi.spyOn(controller.saves, "close");
            expect(controller.activateGameVersion(gameId, oldVersion!.installId)).toEqual({
                ok: true,
                value: { version: "1.0.0" },
            });
            expect(closeSpy).toHaveBeenCalledWith(gameId);

            const snapshot = controller.snapshot();
            const game = snapshot.games.find(entry => entry.gameId === gameId);
            expect(game).toMatchObject({ version: "1.0.0", saveCount: 1, latestSaveId: "slot-1" });
            expect(game?.installDir).toContain(oldVersion!.installId);
            const afterStore = controller.saves.get(gameId);
            expect(afterStore).not.toBe(beforeStore);
            expect(afterStore.read("slot-1")?.savedGame).toEqual({ chapter: 1 });
            expect(controller.listSaves(gameId)).toMatchObject({
                ok: true,
                value: [{ id: "slot-1" }],
            });
            expect(await controller.launchGame({ gameId, mode: "continue" })).toEqual({ ok: true, value: null });
            expect(controller.snapshot().runningGameIds).toContain(gameId);
            expect(electronMock.BrowserWindow.instances).toHaveLength(1);
        } finally {
            controller.quit();
        }
    });
});

describe("settings recovery", () => {
    it("recovers the save directory and warns with the preserved corrupt copy", async () => {
        const dataDir = path.join(root, "player-data");
        configurePlayerCli({ ...DEFAULT_PLAYER_CLI_OPTIONS, dataDir });
        configurePlayerElectronPaths();
        const customSaves = path.join(root, "custom-saves");
        await mkdir(customSaves, { recursive: true });
        const settingsFile = path.join(dataDir, "launcher-settings.json");
        const original = `{"defaultLaunchMode":"quickStart","savesDirectory":${JSON.stringify(customSaves)},"booth":`;
        await writeFile(settingsFile, original);

        const controller = new AppController("0.1.0-test");
        try {
            await controller.start();
            expect(controller.saves.directory).toBe(customSaves);
            expect(electronMock.dialog.showMessageBox).toHaveBeenCalledTimes(1);
            const options = electronMock.dialog.showMessageBox.mock.calls[0]?.[0] as { type?: string; detail?: string };
            expect(options).toMatchObject({ type: "warning", title: "Launcher settings recovered" });
            expect(options.detail).toContain(customSaves);
            const backups = (await readdir(dataDir)).filter(name => name.includes("launcher-settings.json.corrupt-"));
            expect(backups).toHaveLength(1);
            expect(await readFile(path.join(dataDir, backups[0]!), "utf-8")).toBe(original);
        } finally {
            controller.quit();
        }
    });
});

async function buildPackage(version: string): Promise<string> {
    const source = path.join(root, `source-${version}`);
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "manifest.json"), JSON.stringify({
        schemaVersion: 1,
        gameId,
        title: "Versioned Game",
        author: "Mewbaka",
        version,
        hostApi: 1,
        capabilities: { quickStart: true },
        entry: "index.html",
    }));
    for (const [name, contents] of Object.entries({
        "index.html": `<!doctype html><p>${version}</p>`,
        "pack.json": "{}",
        "renderer.js": "// renderer",
        "renderer.css": "/* renderer */",
        "player.js": "// fixture",
    })) {
        await writeFile(path.join(source, name), contents);
    }
    const packagePath = `${source}.nlgame`;
    await writePlayerPackage({
        sourceDir: source,
        packagePath,
        createdAt: "2026-01-01T00:00:00.000Z",
    });
    return packagePath;
}
