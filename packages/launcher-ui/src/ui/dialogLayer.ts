import { useLayoutEffect, useRef, type RefObject } from "react";

type DialogLayer = {
    /** The portal's direct child of `<body>`; every other body child becomes inert while this is on top. */
    root: HTMLElement;
    /** The dialog panel that owns initial focus and the Tab loop. */
    panel: HTMLElement;
    close: () => void;
};

const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const layers: DialogLayer[] = [];
const originalInert = new Map<HTMLElement, boolean>();
let observer: MutationObserver | null = null;
let listening = false;

function setInert(element: HTMLElement, inert: boolean): void {
    element.toggleAttribute("inert", inert);
}

function restoreInert(element: HTMLElement): void {
    const original = originalInert.get(element);
    if (original === undefined) {
        return;
    }
    originalInert.delete(element);
    setInert(element, original);
}

function ignoredBodyChild(element: HTMLElement): boolean {
    return element.matches("script, style, link, meta, template, noscript");
}

/** Keep every direct body child except the top dialog out of focus and the accessibility tree. */
function syncInert(): void {
    if (typeof document === "undefined") {
        return;
    }
    const top = layers[layers.length - 1]?.root ?? null;
    for (const child of Array.from(document.body.children)) {
        if (!(child instanceof HTMLElement) || ignoredBodyChild(child)) {
            continue;
        }
        if (top === null) {
            restoreInert(child);
            continue;
        }
        if (child === top) {
            restoreInert(child);
            continue;
        }
        if (!originalInert.has(child)) {
            originalInert.set(child, child.hasAttribute("inert"));
        }
        setInert(child, true);
    }
    if (top === null) {
        for (const [element, inert] of originalInert) {
            if (element.isConnected) {
                setInert(element, inert);
            }
        }
        originalInert.clear();
    }
}

function focusableIn(panel: HTMLElement): HTMLElement[] {
    return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
        .filter(element => !element.hasAttribute("inert") && element.getClientRects().length > 0);
}

/**
 * One capture-phase listener owns Escape and Tab for every open dialog. Individual dialogs never
 * attach their own window key handlers, so an event can never close both a sheet and the page below
 * it or move focus into an inert background.
 */
function onKeyDown(event: KeyboardEvent): void {
    const top = layers[layers.length - 1];
    if (!top) {
        return;
    }
    if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!event.repeat) {
            top.close();
        }
        return;
    }
    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) {
        return;
    }
    const focusable = focusableIn(top.panel);
    if (focusable.length === 0) {
        event.preventDefault();
        top.panel.focus({ preventScroll: true });
        return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const active = document.activeElement;
    const inside = top.panel.contains(active);
    if (event.shiftKey) {
        if (!inside || active === top.panel || active === first) {
            event.preventDefault();
            last.focus({ preventScroll: true });
        }
        return;
    }
    if (!inside || active === top.panel || active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
    }
}

function startGlobalHandlers(): void {
    if (typeof window === "undefined" || typeof document === "undefined") {
        return;
    }
    if (!listening) {
        window.addEventListener("keydown", onKeyDown, true);
        listening = true;
    }
    if (!observer && typeof MutationObserver !== "undefined") {
        observer = new MutationObserver(() => {
            if (layers.length > 0) {
                syncInert();
            }
        });
        observer.observe(document.body, { childList: true });
    }
}

function stopGlobalHandlers(): void {
    if (typeof window !== "undefined" && listening) {
        window.removeEventListener("keydown", onKeyDown, true);
        listening = false;
    }
    observer?.disconnect();
    observer = null;
}

function registerLayer(layer: DialogLayer): void {
    layers.push(layer);
    startGlobalHandlers();
    syncInert();
    layer.panel.focus({ preventScroll: true });
}

function unregisterLayer(layer: DialogLayer): void {
    const index = layers.indexOf(layer);
    if (index >= 0) {
        layers.splice(index, 1);
    }
    syncInert();
    if (layers.length === 0) {
        stopGlobalHandlers();
    }
}

/**
 * Registers a portal dialog on the shared layer stack. The hook captures the opener before mount,
 * focuses the dialog panel, makes every lower body child inert, traps Tab at the top boundary, and
 * restores focus after the layer is removed.
 */
export function useDialogLayer(
    layerRef: RefObject<HTMLElement | null>,
    panelRef: RefObject<HTMLElement | null>,
    onClose: () => void,
): void {
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    const previousFocusRef = useRef<HTMLElement | null | undefined>(undefined);
    if (previousFocusRef.current === undefined && typeof document !== "undefined") {
        const active = document.activeElement;
        previousFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }

    useLayoutEffect(() => {
        const root = layerRef.current;
        const panel = panelRef.current;
        if (!root || !panel) {
            return;
        }
        const layer: DialogLayer = { root, panel, close: () => closeRef.current() };
        registerLayer(layer);
        return () => {
            unregisterLayer(layer);
            const previous = previousFocusRef.current;
            if (previous?.isConnected) {
                previous.focus({ preventScroll: true });
            }
        };
    }, [layerRef, panelRef]);
}
