// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { LibraryGame, LibraryLayout } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { TouchLayoutContext } from "../layout/touch";
import { LibraryPage } from "./LibraryPage";

class ResizeObserverStub implements ResizeObserver {
    constructor(_callback: ResizeObserverCallback) {}
    observe(_target: Element, _options?: ResizeObserverOptions): void {}
    unobserve(_target: Element): void {}
    disconnect(): void {}
}

beforeAll(() => {
    Object.defineProperty(globalThis, "ResizeObserver", {
        value: ResizeObserverStub,
        configurable: true,
        writable: true,
    });
});

afterAll(() => {
    delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
});

afterEach(cleanup);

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

const layout: LibraryLayout = {
    groups: [{ id: "main", name: "", tiles: [{ gameId: game.gameId, size: "medium" }] }],
};

describe("LibraryPage touch menu", () => {
    it("renders a visible tile action and forwards an anchored menu request", () => {
        const onLaunch = vi.fn();
        const onMenu = vi.fn();
        render(
            <TouchLayoutContext.Provider value>
                <LibraryPage
                    games={[game]}
                    layout={layout}
                    running={new Set()}
                    installing={false}
                    dragAndDrop={false}
                    liveTiles={false}
                    launchLabel={() => "Start"}
                    renamingGroupId={null}
                    onRenamingGroupChange={vi.fn()}
                    onImport={vi.fn()}
                    onOpenSettings={vi.fn()}
                    onLaunch={onLaunch}
                    onMenu={onMenu}
                    onLayoutChange={vi.fn()}
                />
            </TouchLayoutContext.Provider>,
        );

        const menu = screen.getByRole("button", { name: t("launcher.tile.moreActions") });
        expect(menu.className).toContain("h-12");
        expect(menu.className).toContain("w-12");

        fireEvent.click(menu);
        expect(onMenu).toHaveBeenCalledTimes(1);
        expect(onMenu.mock.calls[0]?.[0]).toBe(game);
        expect(onMenu.mock.calls[0]?.[2]).toBe(true);
        expect(onLaunch).not.toHaveBeenCalled();
    });
});
