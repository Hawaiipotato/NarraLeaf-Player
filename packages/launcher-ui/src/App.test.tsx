// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LAUNCHER_SETTINGS, type LauncherApi, type LauncherSnapshot } from "@narraleaf/player-launcher-protocol";
import { App } from "./App";

const snapshot: LauncherSnapshot = {
    appVersion: "1.0.0-test",
    platform: "android",
    dataDir: "/data",
    savesDir: "/saves",
    saveLocation: { path: "/saves", defaultPath: "/saves", custom: false, available: true, changeable: true },
    gamesDir: "/games",
    portable: false,
    settings: DEFAULT_LAUNCHER_SETTINGS,
    games: [],
    layout: { groups: [] },
    runningGameIds: [],
    notices: [{ kind: "warning", message: "Damaged settings were preserved at /data/launcher-settings.json.corrupt-test" }],
    features: { revealInFileManager: false, dragAndDrop: false },
};

beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
        observe(): void {}
        disconnect(): void {}
    });
});

afterEach(() => {
    cleanup();
    delete (window as { launcher?: unknown }).launcher;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("launcher recovery notices", () => {
    it("shows a recovered settings notice only once across snapshot refreshes", async () => {
        let libraryChanged = (): void => {};
        const getSnapshot = vi.fn().mockResolvedValue(snapshot);
        const api = {
            getSnapshot,
            onLibraryChanged: vi.fn((listener: () => void) => {
                libraryChanged = listener;
                return vi.fn();
            }),
            onGameStateChanged: vi.fn(() => vi.fn()),
            onToast: vi.fn(() => vi.fn()),
        } as unknown as LauncherApi;
        Object.defineProperty(window, "launcher", { value: api, configurable: true });

        render(<App />);
        const notice = await screen.findByText(snapshot.notices![0]!.message);
        expect(notice).toBeTruthy();

        libraryChanged();
        await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(2));
        expect(screen.getAllByText(snapshot.notices![0]!.message)).toHaveLength(1);
    });
});
