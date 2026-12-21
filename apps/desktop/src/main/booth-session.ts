import type { BoothSettings } from "@narraleaf/player-launcher-protocol";
import type { BoothAction, BoothOverlayState } from "../shared/game-boot";
import { BoothClock } from "./booth-clock";
import { t } from "./i18n";

/**
 * One booth session: the idle clock, the overlay it drives, the audio policy and the exit prompt.
 *
 * The session never touches Electron directly. The host gives it four effects: publish an overlay,
 * mute or unmute the current game window, restart the game (with or without clearing data), and
 * leave booth mode once the password is accepted. That keeps the timing rules testable and leaves
 * window ownership in `AppController`.
 */

const TICK_INTERVAL_MS = 250;
/** Wrong passwords allowed before a short lock. */
const MAX_PIN_FAILURES = 5;
const PIN_LOCK_MS = 30_000;

export type BoothSessionOptions = {
    gameId: string;
    settings: BoothSettings;
    verifyPin(pin: string): boolean;
    /** Sends a state to the game page. States sent before its preload is ready are replayed on ready. */
    publish(state: BoothOverlayState): void;
    setMuted(muted: boolean): void;
    /**
     * Destroys the game window, clears the configured data, then opens a fresh window. A rotating
     * booth passes the game the session should show next; the host returns the id it actually
     * opened, or null when that game could not start.
     */
    resetGame(nextGameId?: string): string | null;
    /** Leaves booth mode after the exit password is accepted. */
    exit(): void;
    log?(message: string): void;
};

export class BoothSession {
    private currentGameId: string;
    readonly settings: BoothSettings;
    private readonly clock: BoothClock;
    private readonly options: BoothSessionOptions;
    private timer: NodeJS.Timeout | null = null;
    private overlay: BoothOverlayState = { kind: "none" };
    private muted = false;
    /** Sound is off and the next input turns it on. */
    private awaitingInputForAudio = false;
    private exitOpen = false;
    private pinError: string | null = null;
    private pinFailures = 0;
    private pinLockedUntil = 0;
    private resetting = false;
    private disposed = false;
    private lastCountdown: number | null = null;

    constructor(options: BoothSessionOptions) {
        this.options = options;
        this.currentGameId = options.gameId;
        this.settings = options.settings;
        this.clock = new BoothClock({
            idleTimeoutSeconds: options.settings.idleTimeoutSeconds,
            warningSeconds: options.settings.warningSeconds,
        });
    }

    /** The game the session is showing now; a rotating booth changes it on every idle reset. */
    get gameId(): string {
        return this.currentGameId;
    }

    start(): void {
        this.applyAudio(false);
        this.showIdleOrMutedOverlay();
        this.timer = setInterval(() => this.tick(), TICK_INTERVAL_MS);
    }

    /** The state a freshly loaded game page should draw. */
    currentOverlay(): BoothOverlayState {
        return this.overlay;
    }

    /** The game page reported input. */
    handleActivity(): void {
        // Typing the exit password is not the player starting a session: the idle clock stays
        // paused until the prompt closes and real input resumes.
        if (this.disposed || this.exitOpen || this.resetting) {
            return;
        }
        this.clock.noteActivity();
        if (!this.awaitingInputForAudio) {
            return;
        }
        this.awaitingInputForAudio = false;
        this.muted = false;
        this.options.setMuted(false);
        if (this.overlay.kind === "mutedHint") {
            this.setOverlay({ kind: "none" });
        }
    }

    handleAction(action: BoothAction): void {
        if (this.disposed) {
            return;
        }
        switch (action.action) {
            case "cancelIdle":
                if (this.clock.cancelWarning()) {
                    this.lastCountdown = null;
                    this.showIdleOrMutedOverlay();
                }
                return;
            case "restartNow":
                if (this.clock.state === "warning" || this.clock.state === "armed") {
                    this.performReset();
                }
                return;
            case "submitPin":
                this.submitPin(action.pin);
                return;
            case "cancelExit":
                this.cancelExit();
                return;
        }
    }

    /** Opens the exit prompt, from the chord, a close request or the app's quit path. */
    requestExit(): void {
        if (this.disposed || this.resetting) {
            return;
        }
        if (this.exitOpen) {
            this.publishOverlay();
            return;
        }
        this.exitOpen = true;
        this.pinError = null;
        this.clock.pause();
        this.setOverlay(this.exitOverlay());
    }

    /** The host reopened the game window under this session. */
    onWindowRecreated(): void {
        this.clock.resetIdleTimer();
        this.lastCountdown = null;
        this.options.setMuted(this.muted);
        if (this.exitOpen) {
            this.publishOverlay();
            return;
        }
        // An idle warning described the window that just went away; the fresh one starts clean.
        this.showIdleOrMutedOverlay();
    }

    dispose(): void {
        this.disposed = true;
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    private tick(): void {
        if (this.disposed) {
            return;
        }
        const event = this.clock.tick();
        if (event === null) {
            return;
        }
        switch (event.kind) {
            case "warning":
            case "countdown":
                this.lastCountdown = event.secondsLeft;
                this.setOverlay(this.idleOverlay(event.secondsLeft));
                return;
            case "reset":
                this.performReset();
                return;
        }
    }

    /**
     * Clears data and reloads the game from its start. The clock then stays suspended until the
     * next input: a fresh title screen waiting for a player must not be wiped a second time.
     */
    private performReset(): void {
        if (this.resetting || this.disposed) {
            return;
        }
        this.resetting = true;
        this.exitOpen = false;
        this.lastCountdown = null;
        const nextGameId = this.nextGameId();
        this.setOverlay({
            kind: "cleaning",
            title: t("booth.cleaning.title"),
            description: t(nextGameId !== this.currentGameId
                ? "booth.cleaning.descriptionNext"
                : this.clearsData()
                    ? "booth.cleaning.descriptionClear"
                    : "booth.cleaning.descriptionRestart"),
        });
        try {
            const opened = this.options.resetGame(nextGameId ?? undefined);
            if (opened !== null) {
                this.currentGameId = opened;
            }
        } catch (error) {
            this.options.log?.(`Idle reset failed: ${describe(error)}`);
        } finally {
            this.resetting = false;
        }
        this.clock.suspend();
        this.applyAudio(true);
        this.showIdleOrMutedOverlay();
    }

    /**
     * The game after the current one in the queue. An empty queue, a single entry, or a current
     * game that is not in the queue keeps the session on the game it already shows.
     */
    private nextGameId(): string | null {
        const queue = this.settings.queue;
        if (queue.length < 2) {
            return null;
        }
        const index = queue.indexOf(this.currentGameId);
        return index === -1 ? null : queue[(index + 1) % queue.length] ?? null;
    }

    private submitPin(pin: string): void {
        if (!this.exitOpen || this.disposed) {
            return;
        }
        const now = Date.now();
        if (now < this.pinLockedUntil) {
            this.pinError = t("booth.exit.locked");
            this.setOverlay(this.exitOverlay());
            return;
        }
        if (this.options.verifyPin(pin)) {
            this.exitOpen = false;
            this.dispose();
            this.setOverlay({ kind: "none" });
            this.options.exit();
            return;
        }
        this.pinFailures += 1;
        if (this.pinFailures >= MAX_PIN_FAILURES) {
            this.pinFailures = 0;
            this.pinLockedUntil = now + PIN_LOCK_MS;
        }
        this.pinError = t("booth.exit.wrong");
        this.options.log?.("Booth exit password was rejected");
        this.setOverlay(this.exitOverlay());
    }

    private cancelExit(): void {
        if (!this.exitOpen) {
            return;
        }
        this.exitOpen = false;
        this.pinError = null;
        this.clock.resume();
        if (this.clock.state === "warning" && this.lastCountdown !== null) {
            this.setOverlay(this.idleOverlay(this.lastCountdown));
            return;
        }
        this.showIdleOrMutedOverlay();
    }

    /**
     * Applies the audio policy for a session start or a reset. `afterReset` distinguishes the
     * "mute after reset" option from "start muted".
     */
    private applyAudio(afterReset: boolean): void {
        const audio = this.settings.audio;
        if (audio.alwaysMuted) {
            this.muted = true;
            this.awaitingInputForAudio = false;
        } else if (audio.muteUntilInput || (afterReset && audio.muteAfterReset)) {
            this.muted = true;
            this.awaitingInputForAudio = true;
        } else {
            this.muted = false;
            this.awaitingInputForAudio = false;
        }
        this.options.setMuted(this.muted);
    }

    private showIdleOrMutedOverlay(): void {
        this.setOverlay(
            this.awaitingInputForAudio
                ? { kind: "mutedHint", text: t("booth.muted") }
                : { kind: "none" },
        );
    }

    private setOverlay(state: BoothOverlayState): void {
        this.overlay = state;
        this.publishOverlay();
    }

    private publishOverlay(): void {
        this.options.publish(this.overlay);
    }

    private idleOverlay(secondsLeft: number): BoothOverlayState {
        return {
            kind: "idle",
            secondsLeft,
            totalSeconds: this.settings.warningSeconds,
            title: t("booth.idle.title"),
            description: t(this.clearsData()
                ? "booth.idle.descriptionClear"
                : "booth.idle.descriptionRestart"),
            unit: t("booth.idle.unit"),
            cancelLabel: t("booth.idle.cancel"),
            restartLabel: t("booth.idle.restartNow"),
        };
    }

    private clearsData(): boolean {
        return this.settings.clearSaves || this.settings.clearProgress;
    }

    private exitOverlay(): BoothOverlayState {
        return {
            kind: "exit",
            title: t("booth.exit.title"),
            description: t("booth.exit.description"),
            placeholder: t("booth.exit.placeholder"),
            submitLabel: t("booth.exit.submit"),
            cancelLabel: t("booth.exit.cancel"),
            hint: t("booth.exit.hint", { chord: exitChord() }),
            error: this.pinError,
        };
    }
}

function exitChord(): string {
    return process.platform === "darwin" ? "Cmd+Shift+Option+Q" : "Ctrl+Shift+Alt+Q";
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
