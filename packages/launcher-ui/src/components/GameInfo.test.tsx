// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LauncherApi, LibraryGame } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { TouchLayoutContext } from "../layout/touch";
import { GameInfo } from "./GameInfo";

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

function installLauncher(overrides: Partial<LauncherApi>) {
    Object.defineProperty(window, "launcher", {
        value: overrides as LauncherApi,
        configurable: true,
    });
}

function renderInfo(notify: (kind: "info" | "success" | "error", message: string) => void) {
    render(
        <GameInfo
            game={game}
            running={false}
            canReveal
            notify={notify}
            onClose={vi.fn()}
            onChanged={vi.fn()}
        />,
    );
}

describe("GameInfo layout", () => {
    it("uses one column on touch hosts even when Android WebView reports a wide viewport", () => {
        installLauncher({});
        render(
            <TouchLayoutContext.Provider value>
                <GameInfo
                    game={game}
                    running={false}
                    canReveal
                    notify={vi.fn()}
                    onClose={vi.fn()}
                    onChanged={vi.fn()}
                />
            </TouchLayoutContext.Provider>,
        );

        const grid = screen.getByText(t("info.fields.installedAt")).closest("div.grid");
        expect(grid?.className).toContain("grid-cols-1");
        expect([...grid!.children].some(child => child.classList.contains("col-span-1"))).toBe(true);
        expect([...grid!.children].some(child => child.classList.contains("col-span-2"))).toBe(false);
    });
});

describe("GameInfo reveal feedback", () => {
    it("reports a failed game-folder reveal", async () => {
        const notify = vi.fn();
        installLauncher({
            revealGameFolder: vi.fn().mockResolvedValue({
                ok: false,
                error: { code: "io_error", message: "Game folder unavailable" },
            }),
        });
        renderInfo(notify);

        fireEvent.click(screen.getByRole("button", { name: t("info.openFolder") }));
        await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "Game folder unavailable"));
    });

    it("reports a failed save reveal and catches unexpected errors", async () => {
        const notify = vi.fn();
        const revealSave = vi.fn()
            .mockResolvedValueOnce({ ok: false, error: { code: "io_error", message: "Save file unavailable" } })
            .mockRejectedValueOnce(new Error("host unavailable"));
        installLauncher({ revealSave });
        renderInfo(notify);

        const reveal = screen.getByRole("button", { name: t("info.reveal") });
        fireEvent.click(reveal);
        await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "Save file unavailable"));

        fireEvent.click(reveal);
        await waitFor(() => expect(notify).toHaveBeenLastCalledWith("error", t("errors.requestFailed")));
    });
});
