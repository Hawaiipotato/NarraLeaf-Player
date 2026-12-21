import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight } from "lucide-react";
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
          /** Drawn as the leading action where a menu has room to single one out (the phone sheet). */
          emphasis?: boolean;
          /** What the item does, for a menu that writes it under the label when `hint` is unset. */
          detail?: string;
          onSelect: () => void;
      }
    | {
          kind: "submenu";
          label: string;
          icon?: ReactNode;
          /** The current value, shown muted at the row's end. */
          hint?: string | undefined;
          disabled?: boolean;
          entries: MenuEntry[];
      };

const EDGE_GAP = 8;
/** The panel's `py-1` plus its border, so a submenu's first row lines up with its parent row. */
const PANEL_INSET = 5;

type Anchor =
    | { kind: "point"; x: number; y: number }
    | { kind: "row"; rect: DOMRect };

/**
 * Pointer-anchored menu with Studio's `ContextMenu` look: a raised panel, `px-3 py-1.5 text-sm`
 * rows that are muted until hovered, one neutral fill for hover and keyboard focus alike.
 *
 * A `submenu` entry opens a second panel beside its row on hover, click, `→` or `Enter`; `←` and
 * `Esc` close it again. Each panel measures itself before it paints and moves inward to stay inside
 * the window, flipping a submenu to the left when the right side has no room.
 */
export function ContextMenu(props: { x: number; y: number; entries: MenuEntry[]; onClose: () => void }) {
    const { onClose } = props;
    const previousFocusRef = useRef<HTMLElement | null | undefined>(undefined);
    const restoreOnUnmount = useRef(false);
    if (previousFocusRef.current === undefined && typeof document !== "undefined") {
        const active = document.activeElement;
        previousFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }

    useEffect(() => {
        const onBlur = (): void => onClose();
        window.addEventListener("blur", onBlur);
        window.addEventListener("resize", onBlur);
        return () => {
            window.removeEventListener("blur", onBlur);
            window.removeEventListener("resize", onBlur);
        };
    }, [onClose]);

    useEffect(() => () => {
        if (!restoreOnUnmount.current) {
            return;
        }
        const previous = previousFocusRef.current;
        if (previous?.isConnected) {
            previous.focus({ preventScroll: true });
        }
    }, []);

    const dismiss = (): void => {
        restoreOnUnmount.current = true;
        onClose();
    };

    return createPortal(
        <div
            className="fixed inset-0 z-[60]"
            onPointerDown={onClose}
            onContextMenu={event => {
                event.preventDefault();
                onClose();
            }}
        >
            <MenuPanel
                anchor={{ kind: "point", x: props.x, y: props.y }}
                entries={props.entries}
                active
                onCloseAll={onClose}
                onCloseSelf={dismiss}
                onDismiss={dismiss}
            />
        </div>,
        document.body,
    );
}

function MenuPanel(props: {
    anchor: Anchor;
    entries: MenuEntry[];
    /** Whether this panel receives the keyboard; false while one of its submenus is open. */
    active: boolean;
    onCloseAll: () => void;
    onCloseSelf: () => void;
    onDismiss: () => void;
    /** Set when the submenu was opened from the keyboard, so its first row starts focused. */
    focusFirst?: boolean;
}) {
    const panelId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
    const rowId = (index: number): string => `${panelId}-item-${index}`;
    const panelRef = useRef<HTMLDivElement | null>(null);
    const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
    const [position, setPosition] = useState({ left: 0, top: 0, ready: false });
    const { entries, onCloseAll, onCloseSelf, active } = props;
    const selectable = entries
        .map((entry, index) => ((entry.kind === "item" || entry.kind === "submenu") && !entry.disabled ? index : -1))
        .filter(index => index >= 0);
    const [focusIndex, setFocusIndex] = useState(props.focusFirst ? selectable[0] ?? -1 : -1);
    const [open, setOpen] = useState<{ index: number; keyboard: boolean } | null>(null);
    const focusRef = useRef(focusIndex);
    focusRef.current = focusIndex;
    const hasIcons = entries.some(entry =>
        (entry.kind === "item" && (entry.icon || entry.checked !== undefined)) || (entry.kind === "submenu" && entry.icon));

    useLayoutEffect(() => {
        const panel = panelRef.current;
        if (!panel) {
            return;
        }
        const rect = panel.getBoundingClientRect();
        const anchor = props.anchor;
        let left: number;
        let top: number;
        if (anchor.kind === "point") {
            left = Math.min(anchor.x, window.innerWidth - rect.width - EDGE_GAP);
            top = anchor.y + rect.height > window.innerHeight - EDGE_GAP ? anchor.y - rect.height : anchor.y;
        } else {
            const roomRight = window.innerWidth - anchor.rect.right - EDGE_GAP;
            left = rect.width <= roomRight ? anchor.rect.right - 4 : anchor.rect.left - rect.width + 4;
            top = Math.min(anchor.rect.top - PANEL_INSET, window.innerHeight - rect.height - EDGE_GAP);
        }
        setPosition({ left: Math.max(EDGE_GAP, left), top: Math.max(EDGE_GAP, top), ready: true });
        // The anchor is captured when the panel opens; a re-render must not move an open panel.
    }, []);

    useEffect(() => {
        if (!active || open !== null) {
            return;
        }
        panelRef.current?.focus({ preventScroll: true });
    }, [active, open]);

    const openSubmenu = (index: number, keyboard: boolean): void => {
        const entry = entries[index];
        if (entry?.kind !== "submenu" || entry.disabled) {
            return;
        }
        setOpen({ index, keyboard });
    };

    // Only the innermost open panel listens, so `↓` moves within the submenu, not behind it.
    const listening = active && open === null;
    useEffect(() => {
        if (!listening) {
            return;
        }
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape" || (event.key === "ArrowLeft" && props.anchor.kind === "row")) {
                event.preventDefault();
                event.stopPropagation();
                onCloseSelf();
                return;
            }
            if (event.key === "Tab") {
                event.preventDefault();
                event.stopPropagation();
                props.onDismiss();
                return;
            }
            if (selectable.length === 0) {
                return;
            }
            if (event.key === "Home" || event.key === "End") {
                event.preventDefault();
                event.stopPropagation();
                setFocusIndex(event.key === "Home" ? selectable[0]! : selectable[selectable.length - 1]!);
                return;
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                event.stopPropagation();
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
            const entry = entries[focusRef.current];
            if (entry?.kind === "submenu" && (event.key === "ArrowRight" || event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                openSubmenu(focusRef.current, true);
                return;
            }
            if ((event.key === "Enter" || event.key === " ") && entry?.kind === "item" && !entry.disabled) {
                event.preventDefault();
                entry.onSelect();
                onCloseAll();
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
        // `selectable` is derived from `entries` on every render.
    }, [listening, entries, onCloseAll, onCloseSelf, props.onDismiss]);

    const openEntry = open ? entries[open.index] : undefined;
    const openRow = open ? rowRefs.current[open.index] : null;

    return (
        <>
            <div
                ref={panelRef}
                role="menu"
                tabIndex={-1}
                aria-activedescendant={active && open === null && focusIndex >= 0 && selectable.includes(focusIndex)
                    ? rowId(focusIndex)
                    : undefined}
                className={cn(
                    "fixed min-w-48 max-w-72 rounded-md border border-edge bg-surface-raised py-1 shadow-lg outline-none",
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
                    const isSubmenu = entry.kind === "submenu";
                    const expanded = isSubmenu && open?.index === index;
                    const focused = focusIndex === index || expanded;
                    const danger = entry.kind === "item" && entry.danger;
                    const checked = entry.kind === "item" ? entry.checked : undefined;
                    // A disabled row writes why under its label. On an enabled row `detail`
                    // describes the action (the phone sheet shows it there instead), which is
                    // not what the desktop menu's single trailing line is for.
                    const detail = entry.kind === "item" && entry.disabled ? entry.detail : undefined;
                    return (
                        <div
                            key={`${entry.label}-${index}`}
                            id={rowId(index)}
                            ref={element => {
                                rowRefs.current[index] = element;
                            }}
                            role={checked !== undefined ? "menuitemradio" : "menuitem"}
                            aria-checked={checked}
                            aria-haspopup={isSubmenu ? "menu" : undefined}
                            aria-expanded={isSubmenu ? expanded : undefined}
                            aria-disabled={entry.disabled || undefined}
                            className={cn(
                                "flex cursor-default items-center gap-2 px-3 py-1.5 text-sm transition-colors duration-150",
                                entry.disabled
                                    ? "cursor-not-allowed text-fg-muted opacity-50"
                                    : focused
                                        ? cn("bg-fill", danger ? "text-danger" : "text-fg")
                                        : danger
                                            ? "text-danger hover:bg-fill"
                                            : "text-fg-muted hover:bg-fill hover:text-fg",
                            )}
                            onMouseEnter={() => {
                                setFocusIndex(entry.disabled ? -1 : index);
                                if (isSubmenu) {
                                    openSubmenu(index, false);
                                } else {
                                    setOpen(null);
                                }
                            }}
                            onMouseLeave={() => {
                                if (!isSubmenu) {
                                    setFocusIndex(-1);
                                }
                            }}
                            onClick={() => {
                                if (entry.disabled) {
                                    return;
                                }
                                if (entry.kind === "submenu") {
                                    openSubmenu(index, false);
                                    return;
                                }
                                entry.onSelect();
                                onCloseAll();
                            }}
                        >
                            {hasIcons ? (
                                <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
                                    {checked ? <Check className="h-3.5 w-3.5 text-primary" /> : entry.icon ?? null}
                                </span>
                            ) : null}
                            <span className="min-w-0 flex-1">
                                <span className="block truncate">{entry.label}</span>
                                {detail ? <span className="mt-0.5 block truncate text-2xs text-fg-subtle">{detail}</span> : null}
                            </span>
                            {entry.hint ? <span className="shrink-0 pl-4 text-xs text-fg-subtle">{entry.hint}</span> : null}
                            {isSubmenu ? <ChevronRight className="-mr-1 h-3.5 w-3.5 shrink-0 text-fg-subtle" aria-hidden /> : null}
                        </div>
                    );
                })}
            </div>
            {open && openEntry?.kind === "submenu" && openRow ? (
                <MenuPanel
                    key={open.index}
                    anchor={{ kind: "row", rect: openRow.getBoundingClientRect() }}
                    entries={openEntry.entries}
                    active={active}
                    focusFirst={open.keyboard}
                    onCloseAll={onCloseAll}
                    onDismiss={props.onDismiss}
                    onCloseSelf={() => {
                        setFocusIndex(open.index);
                        setOpen(null);
                    }}
                />
            ) : null}
        </>
    );
}
