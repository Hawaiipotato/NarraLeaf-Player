import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { cn } from "./cn";

export type MenuEntry =
    | { kind: "separator" }
    | { kind: "label"; text: string }
    | {
          kind: "item";
          label: string;
          icon?: ReactNode;
          hint?: string | undefined;
          disabled?: boolean;
          /** A value item: the tick column shows whether this value is the current one. */
          checked?: boolean;
          danger?: boolean;
          onSelect: () => void;
      };

const EDGE_GAP = 8;

/**
 * Pointer-anchored menu with Studio's `ContextMenu` look: a raised panel, `px-3 py-1.5 text-sm`
 * rows that are muted until hovered, one neutral fill for hover and keyboard focus alike.
 *
 * The panel measures itself before it paints and moves inward to stay inside the window.
 */
export function ContextMenu(props: { x: number; y: number; entries: MenuEntry[]; onClose: () => void }) {
    const panelRef = useRef<HTMLDivElement | null>(null);
    const [position, setPosition] = useState({ left: props.x, top: props.y, ready: false });
    const [focusIndex, setFocusIndex] = useState(-1);
    const focusRef = useRef(-1);
    focusRef.current = focusIndex;
    const { onClose, entries } = props;
    const hasIcons = entries.some(entry => entry.kind === "item" && (entry.icon || entry.checked !== undefined));

    useLayoutEffect(() => {
        const panel = panelRef.current;
        if (!panel) {
            return;
        }
        const rect = panel.getBoundingClientRect();
        const left = Math.max(EDGE_GAP, Math.min(props.x, window.innerWidth - rect.width - EDGE_GAP));
        const top = props.y + rect.height > window.innerHeight - EDGE_GAP
            ? Math.max(EDGE_GAP, props.y - rect.height)
            : props.y;
        setPosition({ left, top, ready: true });
    }, [props.x, props.y]);

    useEffect(() => {
        const selectable = entries
            .map((entry, index) => (entry.kind === "item" && !entry.disabled ? index : -1))
            .filter(index => index >= 0);
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.stopPropagation();
                onClose();
                return;
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setFocusIndex(current => {
                    const at = selectable.indexOf(current);
                    const step = event.key === "ArrowDown" ? 1 : -1;
                    const next = at < 0
                        ? (step > 0 ? 0 : selectable.length - 1)
                        : (at + step + selectable.length) % selectable.length;
                    return selectable[next] ?? -1;
                });
                return;
            }
            if (event.key === "Enter" || event.key === " ") {
                const entry = entries[focusRef.current];
                if (entry?.kind === "item" && !entry.disabled) {
                    event.preventDefault();
                    entry.onSelect();
                    onClose();
                }
            }
        };
        const onBlur = (): void => onClose();
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("blur", onBlur);
        window.addEventListener("resize", onBlur);
        return () => {
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("blur", onBlur);
            window.removeEventListener("resize", onBlur);
        };
    }, [entries, onClose]);

    return createPortal(
        <div
            className="fixed inset-0 z-[60]"
            onPointerDown={onClose}
            onContextMenu={event => {
                event.preventDefault();
                onClose();
            }}
        >
            <div
                ref={panelRef}
                role="menu"
                className={cn(
                    "fixed min-w-48 max-w-72 rounded-md border border-edge bg-surface-raised py-1 shadow-lg",
                    position.ready ? "animate-fade-in" : "invisible",
                )}
                style={{ left: position.left, top: position.top }}
                onPointerDown={event => event.stopPropagation()}
            >
                {entries.map((entry, index) => {
                    if (entry.kind === "separator") {
                        return <div key={`separator-${index}`} className="my-1 border-t border-edge" role="separator" />;
                    }
                    if (entry.kind === "label") {
                        return (
                            <div key={`label-${index}`} className="px-3 pb-1 pt-1.5 text-2xs text-fg-subtle">
                                {entry.text}
                            </div>
                        );
                    }
                    const focused = focusIndex === index;
                    return (
                        <div
                            key={`${entry.label}-${index}`}
                            role={entry.checked !== undefined ? "menuitemradio" : "menuitem"}
                            aria-checked={entry.checked}
                            aria-disabled={entry.disabled || undefined}
                            className={cn(
                                "flex cursor-default items-center gap-2 px-3 py-1.5 text-sm transition-colors duration-150",
                                entry.disabled
                                    ? "cursor-not-allowed text-fg-muted opacity-50"
                                    : focused
                                        ? cn("bg-fill", entry.danger ? "text-danger" : "text-fg")
                                        : entry.danger
                                            ? "text-danger hover:bg-fill"
                                            : "text-fg-muted hover:bg-fill hover:text-fg",
                            )}
                            onMouseEnter={() => setFocusIndex(entry.disabled ? -1 : index)}
                            onMouseLeave={() => setFocusIndex(-1)}
                            onClick={() => {
                                if (entry.disabled) {
                                    return;
                                }
                                entry.onSelect();
                                onClose();
                            }}
                        >
                            {hasIcons ? (
                                <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
                                    {entry.checked ? <Check className="h-3.5 w-3.5 text-primary" /> : entry.icon ?? null}
                                </span>
                            ) : null}
                            <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                            {entry.hint ? <span className="shrink-0 pl-4 text-xs text-fg-subtle">{entry.hint}</span> : null}
                        </div>
                    );
                })}
            </div>
        </div>,
        document.body,
    );
}
