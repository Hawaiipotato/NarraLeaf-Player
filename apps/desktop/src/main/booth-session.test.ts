import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BOOTH_SETTINGS, type BoothSettings } from "@narraleaf/player-launcher-protocol";
import type { BoothOverlayState } from "../shared/game-boot";
import { BoothSession } from "./booth-session";

function makeSession(overrides: Partial<BoothSettings> = {}) {
    const published: BoothOverlayState[] = [];
    const muted: boolean[] = [];
    const counters = { resets: 0, exits: 0, nextGameIds: [] as (string | undefined)[] };
    const session = new BoothSession({
        gameId: "@a/b",
        settings: {
            ...DEFAULT_BOOTH_SETTINGS,
            idleTimeoutSeconds: 60,
            warningSeconds: 10,
            ...overrides,
            audio: { ...DEFAULT_BOOTH_SETTINGS.audio, ...overrides.audio },
        },
        verifyPin: pin => pin === "1234",
        publish: state => published.push(state),
        setMuted: value => muted.push(value),
        resetGame: nextGameId => {
            counters.resets += 1;
            counters.nextGameIds.push(nextGameId);
            return nextGameId ?? null;
        },
        exit: () => {
            counters.exits += 1;
        },
    });
    return { session, published, muted, counters };
}

function lastOverlay(published: BoothOverlayState[]): BoothOverlayState | undefined {
    return published[published.length - 1];
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
});

afterEach(() => {
    vi.useRealTimers();
});

describe("BoothSession", () => {
    it("warns, resets once, then waits for the next player before timing again", () => {
        const { session, published, muted, counters } = makeSession();
        session.start();
        expect(muted).toEqual([false]);
        expect(lastOverlay(published)?.kind).toBe("none");

        vi.advanceTimersByTime(60_000);
        expect(lastOverlay(published)).toMatchObject({ kind: "idle", secondsLeft: 10 });

        vi.advanceTimersByTime(10_000);
        expect(counters.resets).toBe(1);
        expect(lastOverlay(published)?.kind).toBe("mutedHint");

        // Nobody touches the fresh title screen: the reset does not run again.
        vi.advanceTimersByTime(3_600_000);
        expect(counters.resets).toBe(1);
        expect(published.some(state => state.kind === "idle")).toBe(true);

        // The next player's first input arms the clock again.
        session.handleActivity();
        expect(muted[muted.length - 1]).toBe(false);
        expect(lastOverlay(published)?.kind).toBe("none");
        vi.advanceTimersByTime(60_000);
        expect(lastOverlay(published)).toMatchObject({ kind: "idle", secondsLeft: 10 });
    });

    it("lets the countdown be cancelled and restarted manually", () => {
        const { session, published, counters } = makeSession();
        session.start();
        vi.advanceTimersByTime(60_000);

        session.handleAction({ action: "cancelIdle" });
        expect(lastOverlay(published)?.kind).toBe("none");
        vi.advanceTimersByTime(59_000);
        expect(published.filter(state => state.kind === "idle")).toHaveLength(1);
        vi.advanceTimersByTime(1_000);
        expect(published.filter(state => state.kind === "idle")).toHaveLength(2);

        session.handleAction({ action: "restartNow" });
        expect(counters.resets).toBe(1);
        expect(session.currentOverlay().kind).toBe("mutedHint");

        // A manual restart suspends the clock just like a timeout reset.
        vi.advanceTimersByTime(3_600_000);
        expect(counters.resets).toBe(1);
    });

    it("keeps the game muted after a reset until the next input", () => {
        const { session, muted } = makeSession({
            audio: { muteUntilInput: false, muteAfterReset: true, alwaysMuted: false },
        });
        session.start();
        expect(muted[0]).toBe(false);
        vi.advanceTimersByTime(70_000);
        expect(muted[muted.length - 1]).toBe(true);
        session.handleActivity();
        expect(muted[muted.length - 1]).toBe(false);
    });

    it("clears an idle warning when the host reloads the game", () => {
        const { session, published, counters } = makeSession();
        session.start();
        vi.advanceTimersByTime(60_000);
        expect(lastOverlay(published)?.kind).toBe("idle");

        session.onWindowRecreated();
        expect(lastOverlay(published)?.kind).toBe("none");
        vi.advanceTimersByTime(59_000);
        expect(counters.resets).toBe(0);
        vi.advanceTimersByTime(1_000);
        expect(lastOverlay(published)?.kind).toBe("idle");
    });

    it("requires the password to leave and locks after repeated failures", () => {
        const { session, published, counters } = makeSession();
        session.start();
        session.requestExit();
        expect(lastOverlay(published)?.kind).toBe("exit");

        session.handleAction({ action: "submitPin", pin: "9999" });
        const rejected = lastOverlay(published);
        expect(rejected?.kind).toBe("exit");
        expect(rejected && "error" in rejected && rejected.error).toBeTruthy();
        expect(counters.exits).toBe(0);

        session.handleAction({ action: "cancelExit" });
        expect(lastOverlay(published)?.kind).toBe("none");

        session.requestExit();
        session.handleAction({ action: "submitPin", pin: "1234" });
        expect(counters.exits).toBe(1);
    });

    it("stays silent for the whole session in always-muted mode", () => {
        const { session, muted, published } = makeSession({
            audio: { muteUntilInput: false, muteAfterReset: false, alwaysMuted: true },
        });
        session.start();
        expect(muted).toEqual([true]);
        expect(lastOverlay(published)?.kind).toBe("none");
        session.handleActivity();
        expect(muted).toEqual([true]);
    });

    it("moves to the next game in the queue after an idle reset", () => {
        const { session, published, counters } = makeSession({
            queue: ["@a/b", "@c/d", "@e/f"],
        });
        session.start();
        vi.advanceTimersByTime(70_000);
        expect(counters.nextGameIds).toEqual(["@c/d"]);
        expect(session.gameId).toBe("@c/d");
        const cleaning = published.find(state => state.kind === "cleaning");
        expect(cleaning).toMatchObject({ description: expect.stringContaining("next") });

        // A second reset wraps back to the first game.
        session.handleActivity();
        vi.advanceTimersByTime(70_000);
        expect(session.gameId).toBe("@e/f");
    });

    it("keeps the started game when it is not in the queue", () => {
        const { session, counters } = makeSession({ queue: ["@c/d", "@e/f"] });
        session.start();
        vi.advanceTimersByTime(70_000);
        expect(counters.nextGameIds).toEqual([undefined]);
        expect(session.gameId).toBe("@a/b");
    });
});
