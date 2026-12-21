// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryGame, LibraryLayout } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { TouchLayoutContext } from "../layout/touch";
import { LibraryPage } from "./LibraryPage";

const game: LibraryGame = {
    gameId: "@test/story",
    title: "A Small Story",
    author: "NarraLeaf",
    version: "1.0.0",
    hostApi: 1,
    accentColor: null,
    capabilities: { quickStart: true },
    installedAt: "2026-01-01T00:00:00.000Z",
    installDir: "/games/story",
    saveFilePath: "/saves/story.nlsave",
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
    groups: [{ id: "group-1", name: "", tiles: [{ gameId: game.gameId, size: "medium" }] }],
};

beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
        observe(): void {}
        disconnect(): void {}
    });
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe("touch library tile actions", () => {
    it("keeps the visible more-actions button on Android tiles", () => {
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
                    onLaunch={vi.fn()}
                    onMenu={vi.fn()}
                    onLayoutChange={vi.fn()}
                />
            </TouchLayoutContext.Provider>,
        );

        const menu = screen.getByRole("button", { name: t("launcher.tile.moreActions") });
        expect(menu.className).toContain("h-12");
        expect(menu.className).toContain("w-12");
    });
});
