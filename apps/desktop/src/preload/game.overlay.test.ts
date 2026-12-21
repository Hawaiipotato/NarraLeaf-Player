// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BoothOverlayState } from "../shared/game-boot";

const mock = vi.hoisted(() => ({
    listeners: [] as Array<(event: unknown, state: BoothOverlayState) => void>,
}));

vi.mock("electron", () => ({
    contextBridge: {
        exposeInMainWorld: () => undefined,
    },
    ipcRenderer: {
        sendSync: () => ({ protocol: 1, capabilities: {}, launchOptions: {}, booth: true }),
        send: () => undefined,
        invoke: async () => ({ ok: true }),
        on: (_channel: string, listener: (event: unknown, state: BoothOverlayState) => void) => {
            mock.listeners.push(listener);
        },
    },
}));

let shadow: ShadowRoot | null = null;
let rectSpy: { mockRestore(): void };
let attachSpy: { mockRestore(): void };

beforeAll(async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
    rectSpy = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
        () => ({ length: 1 } as unknown as DOMRectList),
    );
    const attach = Element.prototype.attachShadow;
    attachSpy = vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init: ShadowRootInit) {
        const root = attach.call(this, init);
        shadow = root;
        return root;
    });
    await import("./game");
});

afterAll(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    rectSpy.mockRestore();
    attachSpy.mockRestore();
    document.body.replaceChildren();
});

describe("booth overlay focus containment", () => {
    it("makes the game inert, traps Tab in exit and idle dialogs, and restores focus", () => {
        const listener = mock.listeners.at(-1);
        expect(listener).toBeDefined();
        expect(shadow).not.toBeNull();

        const gameRoot = document.createElement("div");
        const gameButton = document.createElement("button");
        gameButton.type = "button";
        gameButton.textContent = "Game control";
        gameRoot.appendChild(gameButton);
        document.body.prepend(gameRoot);
        gameButton.focus();
        expect(document.activeElement).toBe(gameButton);

        listener!({}, {
            kind: "exit",
            title: "Exit booth",
            description: "Enter the password",
            placeholder: "Password",
            submitLabel: "Exit",
            cancelLabel: "Cancel",
            hint: "Keep the booth running",
            error: null,
        });
        vi.advanceTimersByTime(0);

        const host = document.getElementById("__nl_booth_overlay")!;
        const panel = shadow!.querySelector<HTMLElement>('[role="dialog"]')!;
        const input = shadow!.querySelector<HTMLInputElement>("input")!;
        const buttons = shadow!.querySelectorAll<HTMLButtonElement>("button");
        const cancel = buttons[0]!;
        const submit = buttons[1]!;
        expect(gameRoot.hasAttribute("inert")).toBe(true);
        expect(host.hasAttribute("inert")).toBe(false);
        expect(document.activeElement).toBe(host);
        expect(shadow!.activeElement).toBe(input);

        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, composed: true, cancelable: true }));
        expect(shadow!.activeElement).toBe(submit);
        submit.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, composed: true, cancelable: true }));
        expect(shadow!.activeElement).toBe(input);

        // The idle dialog focuses its panel and loops across its two action buttons.
        listener!({}, {
            kind: "idle",
            secondsLeft: 20,
            totalSeconds: 60,
            title: "Return to the game",
            description: "The booth is idle",
            unit: "s",
            cancelLabel: "Cancel",
            restartLabel: "Restart",
        });
        expect(gameRoot.hasAttribute("inert")).toBe(true);
        expect(shadow!.activeElement).toBe(panel);
        panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, composed: true, cancelable: true }));
        const idleButtons = shadow!.querySelectorAll<HTMLButtonElement>("button");
        const idleCancel = idleButtons[0]!;
        const restart = idleButtons[1]!;
        expect(shadow!.activeElement).toBe(idleCancel);
        restart.focus();
        restart.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, composed: true, cancelable: true }));
        expect(shadow!.activeElement).toBe(idleCancel);
        idleCancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, composed: true, cancelable: true }));
        expect(shadow!.activeElement).toBe(restart);

        listener!({}, { kind: "none" });
        expect(gameRoot.hasAttribute("inert")).toBe(false);
        expect(document.activeElement).toBe(gameButton);
    });
});
