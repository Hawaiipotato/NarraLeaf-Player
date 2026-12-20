import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "./cn";

/**
 * How long a hint waits before appearing. Studio keeps this in a global `ui.tooltipDelay` setting;
 * the Player has no tooltip settings, so it stays at Studio's default.
 */
export const TOOLTIP_DELAY_MS = 500;
const GAP = 6;
const EDGE = 8;

export type TooltipSide = "top" | "bottom" | "left" | "right";

type Tip = { text: string; rect: DOMRect; side: TooltipSide };

const SIDES: readonly TooltipSide[] = ["top", "bottom", "left", "right"];

function declaredSide(target: HTMLElement): TooltipSide {
    const value = target.dataset.tipSide as TooltipSide | undefined;
    return value && SIDES.includes(value) ? value : "top";
}

/** Keep a coordinate on screen, leaving `EDGE` at both ends where the bubble fits. */
function clamp(value: number, extent: number, available: number): number {
    const max = Math.max(EDGE, available - extent - EDGE);
    return Math.max(EDGE, Math.min(value, max));
}

/**
 * Hover hints for every element carrying `data-tip`, the convention Studio uses instead of the
 * native `title` bubble (which ignores the theme, waits a second, and covers what is being aimed at).
 *
 * One listener on the document resolves the target by hit testing, so a disabled control still gets
 * its hint. The bubble opens on the side named by `data-tip-side` (top, bottom, left or right), else
 * above, and flips to the opposite side when the named one has no room.
 *
 * The `warm` flag below is the Player's stand-in for Studio's `TooltipGroup`: hints in one row share
 * their delay, so after the first, moving along the row shows the next at once until the pointer
 * leaves for a moment. It lives in the host rather than in a wrapper attribute because the launcher
 * has only a few rows of hinted controls.
 */
export function TooltipHost() {
    const [tip, setTip] = useState<Tip | null>(null);
    const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
    const bubbleRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        let timer: number | undefined;
        let cooling: number | undefined;
        let warm = false;
        let pointerMode = false;
        let current: HTMLElement | null = null;

        const hide = (): void => {
            window.clearTimeout(timer);
            current = null;
            setTip(null);
        };

        const show = (target: HTMLElement): void => {
            const text = target.dataset.tip;
            if (!text || !target.isConnected) {
                return;
            }
            setTip({ text, rect: target.getBoundingClientRect(), side: declaredSide(target) });
            warm = true;
        };

        const onPointerMove = (event: PointerEvent): void => {
            pointerMode = true;
            const hit = document.elementFromPoint(event.clientX, event.clientY);
            const target = hit instanceof Element ? hit.closest<HTMLElement>("[data-tip]") : null;
            if (target === current) {
                return;
            }
            window.clearTimeout(timer);
            current = target;
            if (!target) {
                setTip(null);
                window.clearTimeout(cooling);
                cooling = window.setTimeout(() => {
                    warm = false;
                }, 300);
                return;
            }
            window.clearTimeout(cooling);
            if (warm) {
                show(target);
            } else {
                setTip(null);
                timer = window.setTimeout(() => show(target), TOOLTIP_DELAY_MS);
            }
        };

        const reset = (): void => {
            hide();
            warm = false;
        };

        const onPointerDown = (): void => {
            pointerMode = true;
            reset();
        };

        const onKeyDown = (): void => {
            pointerMode = false;
            reset();
        };

        const onFocusIn = (event: FocusEvent): void => {
            if (pointerMode) {
                return;
            }
            const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-tip]") : null;
            if (!target) {
                return;
            }
            window.clearTimeout(timer);
            window.clearTimeout(cooling);
            current = target;
            show(target);
        };

        const onFocusOut = (event: FocusEvent): void => {
            if (event.target instanceof Node && current?.contains(event.target)) {
                hide();
            }
        };

        document.addEventListener("pointermove", onPointerMove, true);
        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown, true);
        document.addEventListener("focusin", onFocusIn, true);
        document.addEventListener("focusout", onFocusOut, true);
        document.addEventListener("scroll", reset, true);
        document.addEventListener("pointerleave", reset);
        window.addEventListener("blur", reset);
        return () => {
            window.clearTimeout(timer);
            window.clearTimeout(cooling);
            document.removeEventListener("pointermove", onPointerMove, true);
            document.removeEventListener("pointerdown", onPointerDown, true);
            document.removeEventListener("keydown", onKeyDown, true);
            document.removeEventListener("focusin", onFocusIn, true);
            document.removeEventListener("focusout", onFocusOut, true);
            document.removeEventListener("scroll", reset, true);
            document.removeEventListener("pointerleave", reset);
            window.removeEventListener("blur", reset);
        };
    }, []);

    useLayoutEffect(() => {
        const bubble = bubbleRef.current;
        if (!tip || !bubble) {
            setPosition(null);
            return;
        }
        const size = bubble.getBoundingClientRect();
        if (tip.side === "left" || tip.side === "right") {
            const before = tip.rect.left - GAP - size.width;
            const after = tip.rect.right + GAP;
            const fitsBefore = before >= EDGE;
            const fitsAfter = after + size.width <= window.innerWidth - EDGE;
            const left = tip.side === "right"
                ? (fitsAfter || !fitsBefore ? after : before)
                : (fitsBefore || !fitsAfter ? before : after);
            const top = clamp(tip.rect.top + tip.rect.height / 2 - size.height / 2, size.height, window.innerHeight);
            setPosition({ left: clamp(left, size.width, window.innerWidth), top });
            return;
        }
        const centered = tip.rect.left + tip.rect.width / 2 - size.width / 2;
        const left = clamp(centered, size.width, window.innerWidth);
        const above = tip.rect.top - GAP - size.height;
        const below = tip.rect.bottom + GAP;
        const fitsAbove = above >= EDGE;
        const fitsBelow = below + size.height <= window.innerHeight - EDGE;
        const top = tip.side === "bottom"
            ? (fitsBelow || !fitsAbove ? below : above)
            : (fitsAbove || !fitsBelow ? above : below);
        setPosition({ left, top: clamp(top, size.height, window.innerHeight) });
    }, [tip]);

    if (!tip) {
        return null;
    }
    return createPortal(
        <div
            ref={bubbleRef}
            role="tooltip"
            className={cn(
                "pointer-events-none fixed z-[100] max-w-[240px] whitespace-pre-line rounded-md border border-edge bg-surface-overlay px-2 py-1 text-2xs text-fg shadow-lg",
                position ? "animate-fade-in" : "invisible",
            )}
            style={position ?? { left: 0, top: 0 }}
        >
            {tip.text}
        </div>,
        document.body,
    );
}
