import { contextBridge, ipcRenderer } from "electron";
import type { PlayerHostResponse } from "@narraleaf/player-protocol";
import type {
    BoothAction,
    BoothOverlayState,
    GameBootConfig,
    GameHostRequestPayload,
} from "../shared/game-boot";

/**
 * Injects Host API v1 into the game page before any of its scripts run.
 *
 * `sendSync` is deliberate: `player.js` reads `launchOptions` synchronously at startup. The answer
 * is keyed by which window sent it, so the page cannot claim to be another game.
 *
 * The channel names and global are repeated here rather than imported. The preload runs sandboxed,
 * where a `require` of another module is unavailable and a shared import would make the bundler
 * emit a chunk file this environment cannot load. They must match `GAME_CHANNEL` and
 * `PLAYER_HOST_GLOBAL`.
 *
 * In a booth session the same preload also draws the overlay the host asks for (idle countdown,
 * exit password, muted hint) and reports input. The overlay lives in a closed shadow root, so the
 * game's styles cannot reach it and its buttons cannot be mistaken for game controls.
 */
const CHANNEL = {
    boot: "game:boot",
    hostRequest: "game:hostRequest",
    boothReady: "game:boothReady",
    boothOverlay: "game:boothOverlay",
    boothActivity: "game:boothActivity",
    boothAction: "game:boothAction",
} as const;
const HOST_GLOBAL = "__NL_PLAYER_HOST__";

const boot = ipcRenderer.sendSync(CHANNEL.boot) as GameBootConfig | null;

if (boot) {
    const bridge = {
        protocol: boot.protocol,
        capabilities: boot.capabilities,
        launchOptions: boot.launchOptions,
        request: async <T = unknown>(method: string, params?: unknown): Promise<PlayerHostResponse<T>> => {
            const payload: GameHostRequestPayload = { method, ...(params !== undefined ? { params } : {}) };
            try {
                return await ipcRenderer.invoke(CHANNEL.hostRequest, payload) as PlayerHostResponse<T>;
            } catch (error) {
                return {
                    ok: false,
                    error: {
                        code: "internal",
                        message: error instanceof Error ? error.message : "Host request failed",
                    },
                };
            }
        },
    };
    contextBridge.exposeInMainWorld(HOST_GLOBAL, bridge);
}

type OverlayParts = {
    host: HTMLDivElement;
    shadow: ShadowRoot;
    backdrop: HTMLDivElement;
    panel: HTMLDivElement;
    hint: HTMLDivElement;
};

const OVERLAY_FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

let parts: OverlayParts | null = null;
let state: BoothOverlayState = { kind: "none" };
let renderedKind: BoothOverlayState["kind"] | null = null;
let countdownNumber: HTMLSpanElement | null = null;
let countdownBar: HTMLDivElement | null = null;
let pinInput: HTMLInputElement | null = null;
let lastActivitySent = 0;
const overlayInert = new Map<HTMLElement, boolean>();
let overlayObserver: MutationObserver | null = null;
let overlayPreviousFocus: HTMLElement | null = null;

function setupBoothOverlay(): void {
    const report = (): void => {
        const now = Date.now();
        if (now - lastActivitySent < 500) {
            return;
        }
        lastActivitySent = now;
        ipcRenderer.send(CHANNEL.boothActivity);
    };
    window.addEventListener("pointerdown", report, { capture: true, passive: true });
    window.addEventListener("pointermove", report, { capture: true, passive: true });
    window.addEventListener("keydown", report, { capture: true });
    window.addEventListener("wheel", report, { capture: true, passive: true });
    window.addEventListener("touchstart", report, { capture: true, passive: true });
    document.addEventListener("keydown", trapOverlayFocus, true);

    ipcRenderer.on(CHANNEL.boothOverlay, (_event, next: BoothOverlayState) => {
        state = next;
        applyOverlay();
    });
    if (document.readyState === "loading") {
        window.addEventListener("DOMContentLoaded", () => {
            ensureOverlay();
            ipcRenderer.send(CHANNEL.boothReady);
        }, { once: true });
    } else {
        ensureOverlay();
        ipcRenderer.send(CHANNEL.boothReady);
    }
    // A full page rewrite (the game navigating within its own origin) can detach the host.
    window.setInterval(() => {
        if (parts && !parts.host.isConnected) {
            document.body?.appendChild(parts.host);
        }
    }, 1_000);
}

function overlayIsModal(): boolean {
    return state.kind === "idle" || state.kind === "exit" || state.kind === "cleaning";
}

function syncOverlayInert(): void {
    if (!parts) {
        return;
    }
    if (overlayIsModal()) {
        for (const child of Array.from(document.body.children)) {
            if (!(child instanceof HTMLElement) || child === parts.host) {
                continue;
            }
            if (!overlayInert.has(child)) {
                overlayInert.set(child, child.hasAttribute("inert"));
            }
            child.setAttribute("inert", "");
        }
        if (!overlayObserver && typeof MutationObserver !== "undefined") {
            overlayObserver = new MutationObserver(() => {
                if (overlayIsModal()) {
                    syncOverlayInert();
                }
            });
            overlayObserver.observe(document.body, { childList: true });
        }
        return;
    }
    overlayObserver?.disconnect();
    overlayObserver = null;
    for (const [element, wasInert] of overlayInert) {
        if (element.isConnected) {
            element.toggleAttribute("inert", wasInert);
        }
    }
    overlayInert.clear();
}

function trapOverlayFocus(event: KeyboardEvent): void {
    if (event.key !== "Tab" || !parts || !overlayIsModal()) {
        return;
    }
    const { panel, shadow } = parts;
    const focusable = Array.from(panel.querySelectorAll<HTMLElement>(OVERLAY_FOCUSABLE_SELECTOR))
        .filter(element => !element.hasAttribute("inert") && element.getClientRects().length > 0);
    if (focusable.length === 0) {
        event.preventDefault();
        panel.focus({ preventScroll: true });
        return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const active = shadow.activeElement;
    const inside = active !== null && panel.contains(active);
    if (event.shiftKey) {
        if (!inside || active === panel || active === first) {
            event.preventDefault();
            last.focus({ preventScroll: true });
        }
        return;
    }
    if (!inside || active === panel || active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
    }
}

function ensureOverlay(): void {
    if (parts || !document.body) {
        applyOverlay();
        return;
    }
    const host = document.createElement("div");
    host.id = "__nl_booth_overlay";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = OVERLAY_CSS;
    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";
    const panel = document.createElement("div");
    panel.className = "panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.tabIndex = -1;
    backdrop.appendChild(panel);
    const hint = document.createElement("div");
    hint.className = "toast";
    shadow.append(style, backdrop, hint);
    // The overlay is in the game's DOM; keep its clicks and keys away from the game's handlers.
    for (const type of ["pointerdown", "pointerup", "click", "keydown", "keyup", "keypress", "wheel", "contextmenu"]) {
        host.addEventListener(type, event => event.stopPropagation());
    }
    document.body.appendChild(host);
    parts = { host, shadow, backdrop, panel, hint };
    applyOverlay();
}

function applyOverlay(): void {
    if (!parts) {
        return;
    }
    // The countdown ticks once a second. Only its number and bar change, so the buttons are left
    // alone; rebuilding the panel would make a click land on a button that no longer exists.
    if (state.kind === "idle" && renderedKind === "idle" && countdownNumber) {
        countdownNumber.textContent = String(state.secondsLeft);
        updateCountdownBar(state.secondsLeft, state.totalSeconds);
        return;
    }
    const { backdrop, panel, hint } = parts;
    const wasModal = renderedKind === "idle" || renderedKind === "exit" || renderedKind === "cleaning";
    const modal = overlayIsModal();
    if (modal && !wasModal) {
        const active = document.activeElement;
        overlayPreviousFocus = active instanceof HTMLElement && active !== document.body && active !== parts.host
            ? active
            : null;
    }
    pinInput = null;
    renderedKind = state.kind;
    countdownNumber = null;
    countdownBar = null;
    panel.replaceChildren();
    syncOverlayInert();
    backdrop.style.display = modal ? "flex" : "none";
    hint.style.display = state.kind === "mutedHint" ? "flex" : "none";
    if (modal) {
        // A game holding the pointer would keep the cursor hidden and the buttons unreachable.
        try {
            if (document.pointerLockElement) {
                document.exitPointerLock();
            }
        } catch {
            // Not every page exposes the API; the overlay still draws.
        }
        panel.focus({ preventScroll: true });
    } else if (wasModal) {
        const previous = overlayPreviousFocus;
        overlayPreviousFocus = null;
        if (previous?.isConnected) {
            previous.focus({ preventScroll: true });
        }
    }

    switch (state.kind) {
        case "none":
            return;
        case "mutedHint":
            hint.replaceChildren(
                svgIcon("volume", "toast-icon"),
                element("span", "toast-text", state.text),
            );
            return;
        case "cleaning": {
            const track = element("div", "track load-track");
            track.append(element("div", "bar indeterminate"));
            panel.append(
                overlayHead("cleaning", state.title, state.description),
                track,
            );
            return;
        }
        case "idle": {
            const countdown = element("div", "countdown");
            const number = element("span", "number", String(state.secondsLeft));
            number.setAttribute("aria-live", "polite");
            countdownNumber = number;
            countdown.append(
                number,
                element("span", "unit", state.unit),
            );
            const track = element("div", "track count-track");
            const bar = element("div", "bar");
            countdownBar = bar;
            updateCountdownBar(state.secondsLeft, state.totalSeconds);
            track.append(bar);
            panel.append(
                overlayHead("idle", state.title, state.description),
                countdown,
                track,
                actions([
                    [state.cancelLabel, false, () => send({ action: "cancelIdle" })],
                    [state.restartLabel, true, () => send({ action: "restartNow" })],
                ]),
            );
            return;
        }
        case "exit": {
            const input = document.createElement("input");
            input.type = "password";
            input.autocomplete = "off";
            input.spellcheck = false;
            input.maxLength = 64;
            input.placeholder = state.placeholder;
            input.setAttribute("aria-label", state.placeholder);
            input.addEventListener("keydown", event => {
                if (event.key === "Escape") {
                    event.preventDefault();
                    send({ action: "cancelExit" });
                }
            });
            pinInput = input;
            const form = document.createElement("form");
            form.append(input);
            form.addEventListener("submit", event => {
                event.preventDefault();
                submitPin();
            });
            // The shortcut hint and the actions belong together: one footer line, hint left,
            // buttons right. A narrow window lets the buttons wrap under the hint.
            const footer = element("div", "footer");
            footer.append(
                hintLine(state.hint),
                actions([
                    [state.cancelLabel, false, () => send({ action: "cancelExit" })],
                    [state.submitLabel, true, submitPin],
                ]),
            );
            panel.append(
                overlayHead("exit", state.title, state.description),
                form,
                ...(state.error ? [errorLine(state.error)] : []),
                footer,
            );
            // Wait for the panel to be laid out before taking focus from the game.
            window.setTimeout(() => pinInput?.focus(), 0);
            return;
        }
    }
}

function updateCountdownBar(secondsLeft: number, totalSeconds: number): void {
    if (!countdownBar) {
        return;
    }
    const total = totalSeconds > 0 ? totalSeconds : 1;
    const ratio = Math.min(1, Math.max(0, secondsLeft / total));
    countdownBar.style.width = `${ratio * 100}%`;
}

function overlayHead(tone: "exit" | "idle" | "cleaning", title: string, description: string): HTMLDivElement {
    const row = element("div", "head");
    const badge = element("div", `badge ${tone}`);
    if (tone === "cleaning") {
        badge.append(element("span", "spinner"));
    } else {
        badge.append(svgIcon(tone === "exit" ? "lock" : "timer", "glyph"));
    }
    const text = element("div", "head-text");
    text.append(heading(title), paragraph(description));
    row.append(badge, text);
    return row;
}

function errorLine(text: string): HTMLParagraphElement {
    const line = element("p", "error");
    line.setAttribute("role", "alert");
    line.append(svgIcon("alert", "error-icon"), element("span", "error-text", text));
    return line;
}

function hintLine(text: string): HTMLDivElement {
    const line = element("div", "hint");
    line.append(svgIcon("keyboard", "hint-icon"), element("span", "hint-text", text));
    return line;
}

/** Static glyphs only; nothing here is user text, so assigning the markup is safe. */
const ICON_SVG = {
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    timer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15" y1="14" y2="11"/><circle cx="12" cy="14" r="8"/></svg>',
    keyboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="M6 8h.01"/><path d="M10 8h.01"/><path d="M14 8h.01"/><path d="M18 8h.01"/><path d="M8 12h.01"/><path d="M12 12h.01"/><path d="M16 12h.01"/><path d="M7 16h10"/></svg>',
    volume: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
} as const;

function svgIcon(name: keyof typeof ICON_SVG, className: string): HTMLSpanElement {
    const holder = document.createElement("span");
    holder.className = className;
    holder.setAttribute("aria-hidden", "true");
    holder.innerHTML = ICON_SVG[name];
    return holder;
}

function submitPin(): void {
    send({ action: "submitPin", pin: pinInput?.value ?? "" });
}

function send(action: BoothAction): void {
    try {
        // The main process answers this channel with `ipcMain.handle`, so it must be an invoke.
        // A bare send would be delivered to no listener and every overlay button would do nothing.
        void ipcRenderer.invoke(CHANNEL.boothAction, action).catch(() => undefined);
    } catch {
        // The window is already closing; there is nothing left to do.
    }
}

function heading(text: string): HTMLHeadingElement {
    return element("h1", "title", text);
}

function paragraph(text: string): HTMLParagraphElement {
    return element("p", "description", text);
}

function element<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className: string,
    text?: string,
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
}

function actions(entries: Array<[label: string, primary: boolean, onSelect: () => void]>): HTMLDivElement {
    const row = element("div", "actions");
    for (const [label, primary, onSelect] of entries) {
        const button = element("button", primary ? "primary" : "secondary", label);
        button.type = "button";
        button.addEventListener("click", event => {
            event.preventDefault();
            onSelect();
        });
        row.append(button);
    }
    return row;
}

const OVERLAY_CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.backdrop {
    position: fixed; inset: 0; z-index: 1;
    display: none; align-items: center; justify-content: center;
    padding: 24px; background: rgba(5, 6, 10, 0.66);
    backdrop-filter: blur(8px) saturate(0.9); -webkit-backdrop-filter: blur(8px) saturate(0.9);
    pointer-events: auto;
    animation: nl-fade-in 180ms ease-out;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "Hiragino Sans", sans-serif;
}
.panel {
    width: min(460px, calc(100vw - 48px));
    padding: 26px; border-radius: 8px; outline: none;
    border: 1px solid rgba(255, 255, 255, 0.10);
    background: #22242a;
    color: #eef1f5;
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.60), inset 0 1px 0 rgba(255, 255, 255, 0.05);
    animation: nl-panel-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.head { display: flex; align-items: flex-start; gap: 14px; }
.badge {
    display: grid; place-items: center; flex: none;
    width: 42px; height: 42px; border-radius: 6px;
    border: 1px solid rgba(64, 168, 196, 0.30);
    background: rgba(64, 168, 196, 0.10); color: #40a8c4;
}
.badge.idle { border-color: rgba(204, 170, 92, 0.30); background: rgba(204, 170, 92, 0.10); color: #ccaa5c; }
.badge .glyph { display: flex; }
.badge svg { width: 20px; height: 20px; }
.head-text { min-width: 0; flex: 1; }
.title { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.35; }
.description { margin: 6px 0 0; font-size: 12px; line-height: 1.6; color: #9aa3ae; }
.countdown { display: flex; align-items: baseline; gap: 8px; margin: 20px 0 10px; }
.number { font-size: 48px; font-weight: 600; line-height: 1; color: #ccaa5c; font-variant-numeric: tabular-nums; }
.unit { font-size: 12px; color: #9aa3ae; }
.track { height: 5px; border-radius: 6px; background: rgba(255, 255, 255, 0.10); overflow: hidden; }
.count-track { margin: 0; }
.load-track { margin-top: 20px; }
.bar {
    height: 100%; width: 100%; border-radius: inherit;
    background: #ccaa5c;
    transition: width 1s linear;
}
.bar.indeterminate { width: 40%; animation: nl-slide 1.2s ease-in-out infinite; }
.spinner {
    display: block; width: 18px; height: 18px; border-radius: 50%;
    border: 2px solid rgba(255, 255, 255, 0.20); border-top-color: currentColor;
    animation: nl-spin 800ms linear infinite;
}
.actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 24px; }
.footer { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; margin-top: 24px; }
.footer .actions { margin-top: 0; margin-left: auto; }
.footer .hint { margin: 0; }
button {
    cursor: default; border: 0; border-radius: 6px;
    min-height: 36px; padding: 0 18px;
    font: inherit; font-size: 14px; font-weight: 500;
    transition: background-color 150ms ease, filter 150ms ease, transform 120ms ease;
}
button:active { transform: translateY(1px); }
button:focus-visible { outline: 2px solid #40a8c4; outline-offset: 1px; }
button.secondary { background: rgba(255, 255, 255, 0.05); color: #eef1f5; }
button.secondary:hover { background: rgba(255, 255, 255, 0.10); }
button.primary { background: #40a8c4; color: #0f1115; }
button.primary:hover { filter: brightness(1.08); }
input {
    display: block; width: 100%; margin-top: 18px; min-height: 36px;
    padding: 4px 12px; border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.20);
    background: rgba(255, 255, 255, 0.05); color: #eef1f5;
    font: inherit; font-size: 14px; letter-spacing: 0.08em; outline: none;
    transition: border-color 150ms ease;
}
input:focus { border-color: #40a8c4; }
input::placeholder { color: #9aa3ae; opacity: 1; letter-spacing: normal; }
.error {
    display: flex; align-items: center; gap: 7px;
    margin: 12px 0 0; padding: 8px 11px; border-radius: 6px;
    border: 1px solid rgba(218, 105, 88, 0.40); background: rgba(218, 105, 88, 0.10);
    font-size: 12px; color: #f09586;
}
.error-icon { display: inline-flex; flex: none; }
.error-icon svg { width: 15px; height: 15px; }
.hint { display: flex; align-items: center; gap: 7px; margin: 16px 0 0; font-size: 11px; color: #8993a1; }
.hint-icon { display: inline-flex; flex: none; }
.hint-icon svg { width: 14px; height: 14px; }
.hint-text { min-width: 0; }
.toast {
    position: fixed; left: 50%; bottom: 32px; transform: translateX(-50%);
    display: none; align-items: center; gap: 8px;
    padding: 10px 16px; border-radius: 8px;
    background: #22242a; border: 1px solid rgba(255, 255, 255, 0.10);
    color: #eef1f5; font-size: 12px; line-height: 1.4; white-space: nowrap;
    pointer-events: none;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
    animation: nl-toast-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "Hiragino Sans", sans-serif;
}
.toast-icon { display: inline-flex; color: #9aa3ae; }
.toast-icon svg { width: 15px; height: 15px; }
@keyframes nl-fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes nl-panel-in {
    from { opacity: 0; transform: translateY(8px) scale(0.985); }
    to { opacity: 1; transform: none; }
}
@keyframes nl-toast-in {
    from { opacity: 0; transform: translate(-50%, 8px); }
    to { opacity: 1; transform: translate(-50%, 0); }
}
@keyframes nl-spin { to { transform: rotate(360deg); } }
@keyframes nl-slide {
    from { transform: translateX(-100%); }
    to { transform: translateX(300%); }
}
@media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition: none !important; }
}
`;

// Run after all overlay state and styles have been initialized.
if (boot?.booth) {
    setupBoothOverlay();
}
