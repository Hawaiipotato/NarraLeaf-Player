// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LibraryGame, TileSize } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { TouchLayoutContext } from "../layout/touch";
import { Tile } from "./Tile";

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

function renderTile(options: { touch: boolean; size: TileSize; saveHealth?: "ok" | "corrupt" }) {
    const onLaunch = vi.fn();
    const onMenu = vi.fn();
    render(
        <TouchLayoutContext.Provider value={options.touch}>
            <Tile
                game={{ ...game, ...(options.saveHealth ? { saveHealth: options.saveHealth } : {}) }}
                size={options.size}
                running={false}
                launchLabel="Start"
                review={undefined}
                liveTiles={false}
                draggable={false}
                dragging={false}
                dropSide={null}
                onLaunch={onLaunch}
                onMenu={onMenu}
            />
        </TouchLayoutContext.Provider>,
    );
    return { onLaunch, onMenu };
}

describe("Tile menu access", () => {
    it("shows a visible 48px more-actions button on touch layouts and opens the sheet without launching", () => {
        const { onLaunch, onMenu } = renderTile({ touch: true, size: "medium" });
        const menu = screen.getByRole("button", { name: t("launcher.tile.moreActions") });

        expect(menu.className).toContain("h-12");
        expect(menu.className).toContain("w-12");
        expect(menu.className).toContain("opacity-100");

        fireEvent.click(menu);
        expect(onMenu).toHaveBeenCalledTimes(1);
        expect(onMenu.mock.calls[0]?.[1]).toBe(true);
        expect(onLaunch).not.toHaveBeenCalled();
    });

    it("also gives touch small tiles a visible menu target", () => {
        renderTile({ touch: true, size: "small" });
        const menu = screen.getByRole("button", { name: t("launcher.tile.moreActions") });
        expect(menu.className).toContain("h-12");
        expect(menu.className).toContain("w-12");
    });

    it("keeps the desktop hover-revealed 24px menu button", () => {
        const { onMenu } = renderTile({ touch: false, size: "medium" });
        const menu = screen.getByRole("button", { name: t("launcher.tile.moreActions") });

        expect(menu.className).toContain("h-6");
        expect(menu.className).toContain("w-6");
        expect(menu.className).toContain("opacity-0");
        expect(menu.className).toContain("group-hover:opacity-100");

        fireEvent.click(menu);
        expect(onMenu).toHaveBeenCalledTimes(1);
        expect(onMenu.mock.calls[0]?.[1]).toBe(true);
    });

    it("keeps desktop small tiles free of the corner button", () => {
        renderTile({ touch: false, size: "small" });
        expect(screen.queryByRole("button", { name: t("launcher.tile.moreActions") })).toBeNull();
    });

    it("shows a corrupt save as needing recovery", () => {
        renderTile({ touch: true, size: "medium", saveHealth: "corrupt" });
        expect(screen.getByRole("status").textContent).toBe(t("launcher.tile.saveCorrupt"));
    });

    it("exposes the small-tile running state to assistive technology", () => {
        render(
            <TouchLayoutContext.Provider value>
                <Tile
                    game={game}
                    size="small"
                    running
                    launchLabel="Start"
                    review={undefined}
                    liveTiles={false}
                    draggable={false}
                    dragging={false}
                    dropSide={null}
                    onLaunch={vi.fn()}
                    onMenu={vi.fn()}
                />
            </TouchLayoutContext.Provider>,
        );
        expect(screen.getByRole("status").textContent).toBe(t("launcher.tile.running"));
    });
});
