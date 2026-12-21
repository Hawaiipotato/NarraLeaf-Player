// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LauncherApi, LauncherSnapshot, LibraryGame } from "@narraleaf/player-launcher-protocol";
import { t } from "./i18n";
import { App } from "./App";

afterEach(() => {
    cleanup();
    delete (window as { launcher?: unknown }).launcher;
    vi.restoreAllMocks();
});

const game: LibraryGame = {
    gameId: "game-1",
    title: "A Small Story",
    author: "NarraLeaf",
    version: "1.0.0",
    hostApi: 1,
    accentColor: null,
    capabilities: { quickStart: true },
    installedAt: "2026-01-01T00:00:00.000Z",
    installDir: "/games/a-small-story",
    saveFilePath: "/saves/a-small-story.nlsave",
    lastPlayedAt: null,
    launchCount: 0,
    launchModeOverride: null,
    effectiveLaunchMode: "start",
    saveCount: 0,
    latestSaveAt: null,
    latestSaveId: null,
    latestLine: null,
    latestSpeaker: null,
    signer: null,
    iconUrls: {},
};

function snapshot(): LauncherSnapshot {
    return {
        appVersion: "1.0.0",
        platform: "macos",
        dataDir: "/data",
        savesDir: "/data/saves",
        saveLocation: {
            path: "/data/saves",
            defaultPath: "/data/saves",
            custom: false,
            available: true,
            changeable: true,
        },
        gamesDir: "/data/games",
        portable: false,
        settings: { defaultLaunchMode: "start", theme: "system", liveTiles: false },
        games: [game],
        layout: { groups: [{ id: "main", name: "", tiles: [{ gameId: game.gameId, size: "medium" }] }] },
        runningGameIds: [],
        features: { revealInFileManager: true, dragAndDrop: true, boothMode: false },
    };
}

function installLauncher(overrides: {
    getSnapshot: ReturnType<typeof vi.fn>;
    onLibraryChanged?: (listener: () => void) => () => void;
}) {
    const noop = () => () => undefined;
    const api = {
        getSnapshot: overrides.getSnapshot,
        onLibraryChanged: overrides.onLibraryChanged ?? noop,
        onGameStateChanged: noop,
        onToast: noop,
    } as unknown as LauncherApi;
    Object.defineProperty(window, "launcher", { value: api, configurable: true });
    return api;
}

describe("App load failure feedback", () => {
    it("keeps the existing library when refresh fails and retries non-destructively", async () => {
        let libraryChanged: (() => void) | undefined;
        const getSnapshot = vi.fn()
            .mockResolvedValueOnce(snapshot())
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce(snapshot());
        installLauncher({
            getSnapshot,
            onLibraryChanged: listener => {
                libraryChanged = listener;
                return () => undefined;
            },
        });

        render(<App />);
        expect(await screen.findByText("A Small Story")).toBeTruthy();
        await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(1));

        await act(async () => {
            libraryChanged?.();
            await Promise.resolve();
        });
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain(t("launcher.errors.loadLibrary"));
        expect(screen.getByText("A Small Story")).toBeTruthy();

        fireEvent.click(within(alert).getByRole("button", { name: t("common.retry") }));
        await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
        expect(screen.getByText("A Small Story")).toBeTruthy();
    });

    it("offers back and retry on the initial load failure page", async () => {
        const closeSpy = vi.spyOn(window, "close").mockImplementation(() => undefined);
        const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
        const getSnapshot = vi.fn()
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce(snapshot());
        installLauncher({ getSnapshot });

        render(<App />);
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toBe(t("launcher.errors.loadLibrary"));
        const back = screen.getByRole("button", { name: t("common.back") });
        const retry = screen.getByRole("button", { name: t("common.retry") });

        fireEvent.click(back);
        expect(closeSpy.mock.calls.length + backSpy.mock.calls.length).toBe(1);

        fireEvent.click(retry);
        expect(await screen.findByText("A Small Story")).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(getSnapshot).toHaveBeenCalledTimes(2);
    });
});

describe("launcher recovery notices", () => {
    it("shows a recovered settings notice only once across snapshot refreshes", async () => {
        const noticeSnapshot: LauncherSnapshot = {
            ...snapshot(),
            platform: "android",
            games: [],
            layout: { groups: [] },
            notices: [{ kind: "warning", message: "Damaged settings were preserved at /data/launcher-settings.json.corrupt-test" }],
            features: { revealInFileManager: false, dragAndDrop: false },
        };
        let libraryChanged: (() => void) | undefined;
        const getSnapshot = vi.fn().mockResolvedValue(noticeSnapshot);
        installLauncher({
            getSnapshot,
            onLibraryChanged: listener => {
                libraryChanged = listener;
                return () => undefined;
            },
        });

        render(<App />);
        const notice = await screen.findByText(noticeSnapshot.notices![0]!.message);
        expect(notice).toBeTruthy();

        libraryChanged?.();
        await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(2));
        expect(screen.getAllByText(noticeSnapshot.notices![0]!.message)).toHaveLength(1);
    });
});
