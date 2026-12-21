// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ja } from "@narraleaf/player-launcher-i18n";
import type { LibraryGame } from "@narraleaf/player-launcher-protocol";
import { GameSheet } from "./GameSheet";
import type { MenuEntry } from "../ui/ContextMenu";

afterEach(() => {
    cleanup();
    delete (window as { launcher?: unknown }).launcher;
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

describe("GameSheet Japanese layout", () => {
    it("wraps the quick-start label within a two-line slot instead of truncating it", () => {
        Object.defineProperty(window, "launcher", {
            value: { setBackHandler: vi.fn() },
            configurable: true,
        });
        const launch: MenuEntry[] = [
            { kind: "item", label: ja.launcher.menu.start, hint: ja.launcher.menu.defaultHint, onSelect: vi.fn() },
            { kind: "item", label: ja.launcher.menu.quickStart, emphasis: true, hint: ja.launcher.menu.quickStartDetail, onSelect: vi.fn() },
            { kind: "item", label: ja.launcher.menu.continue, hint: ja.launcher.menu.continueNone, onSelect: vi.fn() },
        ];
        render(<GameSheet game={game} running={false} launch={launch} entries={[]} onClose={vi.fn()} />);

        const label = screen.getByText(ja.launcher.menu.quickStart);
        expect(label.className).toContain("line-clamp-2");
        expect(label.className).toContain("min-h-9");
        expect(label.className).toContain("leading-tight");
        expect(label.className).not.toContain("truncate");

        const hint = screen.getByText(ja.launcher.menu.continueNone);
        expect(hint.className).toContain("line-clamp-2");
        expect(hint.className).not.toContain("truncate");
    });

    it("keeps the full title and author available on a narrow touch header", () => {
        Object.defineProperty(window, "launcher", {
            value: { setBackHandler: vi.fn() },
            configurable: true,
        });
        render(<GameSheet
            game={{ ...game, title: "とても長いゲームタイトルです", author: "長い作者名", version: "1.0.0-beta.12" }}
            running
            launch={[]}
            entries={[]}
            onClose={vi.fn()}
        />);
        expect(screen.getByText("とても長いゲームタイトルです").className).toContain("break-words");
        expect(screen.getByText(/長い作者名/).className).toContain("break-words");
        expect(screen.getByText("Running", { selector: "[class*='border-success']" })).toBeTruthy();
    });
});
