import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "./cn";

const DELAY_MS = 500;
const GAP = 6;
const EDGE = 8;

type Tip = { text: string; rect: DOMRect; side: "top" | "bottom" };

/**
 * Hover hints for every element carrying `data-tip`, the convention Studio uses instead of the
 * native `title` bubble (which ignores the theme, waits a second, and covers what is being aimed at).
 *
 * One listener on the document resolves the target by hit testing, so a disabled control still gets
 * its hint. The bubble prefers the side named by `data-tip-side`, else above, and flips when there
 * is no room. Hints in one row share their delay: after the first, moving along the row shows the
 * next at once until the pointer leaves for a moment.
 */
export function TooltipHost() {
    const [tip, setTip] = useState<Tip | null>(null);
    const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
    const bubbleRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        let timer: number | undefined;
        let cooling: number | undefined;
        let warm = false;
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
            const side = target.dataset.tipSide === "bottom" ? "bottom" : "top";
            setTip({ text, rect: target.getBoundingClientRect(), side });
            warm = true;
        };

        const onPointerMove = (event: PointerEvent): void => {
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
                timer = window.setTimeout(() => show(target), DELAY_MS);
            }
        };

        const reset = (): void => {
            hide();
            warm = false;
        };

        document.addEventListener("pointermove", onPointerMove, true);
        document.addEventListener("pointerdown", reset, true);
        document.addEventListener("keydown", reset, true);
        document.addEventListener("scroll", reset, true);
        document.addEventListener("pointerleave", reset);
        window.addEventListener("blur", reset);
        return () => {
            window.clearTimeout(timer);
            window.clearTimeout(cooling);
            document.removeEventListener("pointermove", onPointerMove, true);
            document.removeEventListener("pointerdown", reset, true);
            document.removeEventListener("keydown", reset, true);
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
        const centered = tip.rect.left + tip.rect.width / 2 - size.width / 2;
        const left = Math.max(EDGE, Math.min(centered, window.innerWidth - size.width - EDGE));
        const above = tip.rect.top - GAP - size.height;
        const below = tip.rect.bottom + GAP;
        const fitsAbove = above >= EDGE;
        const fitsBelow = below + size.height <= window.innerHeight - EDGE;
        const top = tip.side === "bottom"
            ? (fitsBelow || !fitsAbove ? below : above)
            : (fitsAbove || !fitsBelow ? above : below);
        setPosition({ left, top });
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
