// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LauncherApi, LibraryGame } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { SaveManager } from "./SaveManager";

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
    saveCount: 1,
    latestSaveAt: "2026-01-01T00:00:00.000Z",
    latestSaveId: "slot-1",
    latestLine: null,
    latestSpeaker: null,
    signer: null,
    iconUrls: {},
};

const slot = {
    id: "slot-1",
    updatedAt: "2026-01-01T00:00:00.000Z",
    playtimeSeconds: null,
    line: null,
    speaker: null,
    autoSaveIndex: null,
};

function install(exportSave: ReturnType<typeof vi.fn>) {
    const api = {
        listSaves: vi.fn().mockResolvedValue({ ok: true, value: [slot] }),
        readSavePreview: vi.fn().mockResolvedValue({ ok: true, value: null }),
        exportSave,
    } as unknown as LauncherApi;
    Object.defineProperty(window, "launcher", { value: api, configurable: true });
}

describe("SaveManager export durability", () => {
    it("warns when a mobile provider cannot confirm the export reached storage", async () => {
        install(vi.fn().mockResolvedValue({ ok: true, value: { path: "export.nlsave", durability: "limited" } }));
        const notify = vi.fn();
        render(<SaveManager game={game} running={false} canReveal={false} mode="switch" launchFailure={undefined} onReview={vi.fn()} onContinue={vi.fn()} notify={notify} onClose={vi.fn()} onChanged={vi.fn()} />);
        const button = await screen.findByRole("button", { name: t("saves.exportSaves") });
        fireEvent.click(button);
        await waitFor(() => expect(notify).toHaveBeenCalledWith("info", t("saves.limitedDurability")));
    });

    it("keeps the normal success message for confirmed and legacy hosts", async () => {
        for (const value of [{ path: "export.nlsave", durability: "confirmed" }, { path: "export.nlsave" }]) {
            cleanup();
            install(vi.fn().mockResolvedValue({ ok: true, value }));
            const notify = vi.fn();
            render(<SaveManager game={game} running={false} canReveal={false} mode="switch" launchFailure={undefined} onReview={vi.fn()} onContinue={vi.fn()} notify={notify} onClose={vi.fn()} onChanged={vi.fn()} />);
            const button = await screen.findByRole("button", { name: t("saves.exportSaves") });
            fireEvent.click(button);
            await waitFor(() => expect(notify).toHaveBeenCalledWith("success", t("saves.exported")));
        }
    });
});
