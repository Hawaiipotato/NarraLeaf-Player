import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Check, ChevronRight } from "lucide-react";
import { t } from "../i18n";
import { useBackLayer } from "./backStack";
import { cn } from "./cn";
import type { MenuEntry } from "./ContextMenu";

/** How far the sheet has to be pulled down before letting go closes it. */
const DISMISS_DISTANCE = 80;

/**
 * A panel that slides up from the bottom edge, the phone layout's menu and picker.
 *
 * The scrim, Back, Escape and pulling the handle down all close it. On a wide screen (a tablet) it
 * keeps a phone's width, centred.
 */
export function BottomSheet(props: { label: string; onClose: () => void; children: ReactNode }) {
    const { onClose } = props;
    const [pull, setPull] = useState(0);
    const drag = useRef<{ pointerId: number; startY: number } | null>(null);
    useBackLayer(true, onClose);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [onClose]);

    const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
        drag.current = { pointerId: event.pointerId, startY: event.clientY };
        event.currentTarget.setPointerCapture(event.pointerId);
    };
    const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
        if (drag.current?.pointerId === event.pointerId) {
            setPull(Math.max(0, event.clientY - drag.current.startY));
        }
    };
    const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
        if (drag.current?.pointerId !== event.pointerId) {
            return;
        }
        drag.current = null;
        if (pull > DISMISS_DISTANCE) {
            onClose();
        } else {
            setPull(0);
        }
    };

    return createPortal(
        <div className="fixed inset-0 z-[60]">
            <div className="absolute inset-0 animate-fade-in bg-black/50" onClick={onClose} />
            <div
                role="dialog"
                aria-modal="true"
                aria-label={props.label}
                className={cn(
                    "absolute inset-x-0 bottom-0 mx-auto flex max-h-[85vh] max-w-xl animate-sheet-in flex-col overflow-hidden",
                    "rounded-t-lg border-t border-edge bg-surface-raised pb-[var(--nl-inset-bottom)] text-fg shadow-2xl",
                    drag.current === null && "transition-transform duration-200",
                )}
                style={pull > 0 ? { transform: `translateY(${pull}px)` } : undefined}
            >
                <div
                    className="flex shrink-0 touch-none justify-center pb-1 pt-2.5"
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={onPointerUp}
                >
                    <span className="h-1 w-9 rounded-full bg-fill-strong" aria-hidden />
                </div>
                <div className="nl-scroll-lane min-h-0 flex-1 overflow-y-auto pb-2">{props.children}</div>
            </div>
        </div>,
        document.body,
    );
}

/**
 * The entries of a pointer menu (`MenuEntry[]`) drawn as a sheet. A submenu opens in place as the
 * next page, with a back row; Back returns to the parent page before it closes the sheet. Choosing
 * an item runs it and closes the sheet.
 */
export function MenuSheet(props: {
    label: string;
    entries: MenuEntry[];
    onClose: () => void;
    /** Drawn above the entries on the first page: the game's header, a row of actions. */
    header?: ReactNode;
}) {
    const [path, setPath] = useState<number[]>([]);
    useBackLayer(path.length > 0, () => setPath(current => current.slice(0, -1)));

    let entries = props.entries;
    let title: string | null = null;
    for (const index of path) {
        const entry = entries[index];
        if (entry?.kind !== "submenu") {
            break;
        }
        title = entry.label;
        entries = entry.entries;
    }

    return (
        <BottomSheet label={props.label} onClose={props.onClose}>
            {title === null ? props.header : (
                <button
                    type="button"
                    className="nl-focus-ring flex h-12 w-full cursor-default items-center gap-3 px-2 text-left active:bg-fill"
                    onClick={() => setPath(current => current.slice(0, -1))}
                >
                    <span className="grid h-10 w-10 place-items-center">
                        <ArrowLeft className="h-5 w-5 text-fg" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-base font-medium text-fg">{title}</span>
                    <span className="sr-only">{t("common.back")}</span>
                </button>
            )}
            <MenuRows
                entries={entries}
                onOpen={index => setPath(current => [...current, index])}
                onDone={props.onClose}
            />
        </BottomSheet>
    );
}

function MenuRows(props: { entries: MenuEntry[]; onOpen: (index: number) => void; onDone: () => void }) {
    const hasIcons = props.entries.some(entry => (entry.kind === "item" || entry.kind === "submenu") && entry.icon);
    return (
        <div role="menu">
            {props.entries.map((entry, index) => {
                if (entry.kind === "separator") {
                    return <div key={`separator-${index}`} className="my-1 border-t border-edge" role="separator" />;
                }
                if (entry.kind === "label") {
                    return <div key={`label-${index}`} className="px-4 pb-1 pt-3 text-xs text-fg-subtle">{entry.text}</div>;
                }
                const checked = entry.kind === "item" ? entry.checked : undefined;
                const danger = entry.kind === "item" && entry.danger;
                return (
                    <button
                        key={`${entry.label}-${index}`}
                        type="button"
                        role={checked !== undefined ? "menuitemradio" : "menuitem"}
                        aria-checked={checked}
                        disabled={entry.disabled}
                        className={cn(
                            "nl-focus-ring flex min-h-12 w-full cursor-default items-center gap-4 px-4 py-2 text-left text-base transition-colors",
                            "active:bg-fill disabled:opacity-40",
                            danger ? "text-danger" : "text-fg",
                        )}
                        onClick={() => {
                            if (entry.kind === "submenu") {
                                props.onOpen(index);
                                return;
                            }
                            entry.onSelect();
                            props.onDone();
                        }}
                    >
                        {hasIcons ? (
                            <span className={cn("flex h-5 w-5 shrink-0 items-center justify-center [&_svg]:h-5 [&_svg]:w-5", danger ? "text-danger" : "text-fg-muted")} aria-hidden>
                                {entry.icon ?? null}
                            </span>
                        ) : null}
                        <span className="min-w-0 flex-1">
                            <span className="block truncate">{entry.label}</span>
                            {entry.hint && checked === undefined && entry.kind === "submenu" ? (
                                <span className="block truncate text-sm text-fg-muted">{entry.hint}</span>
                            ) : null}
                        </span>
                        {entry.hint && (entry.kind === "item") ? (
                            <span className="max-w-[45%] shrink-0 truncate text-sm text-fg-subtle">{entry.hint}</span>
                        ) : null}
                        {checked !== undefined ? <Radio checked={checked} /> : null}
                        {entry.kind === "submenu" ? <ChevronRight className="h-5 w-5 shrink-0 text-fg-subtle" aria-hidden /> : null}
                    </button>
                );
            })}
        </div>
    );
}

function Radio(props: { checked: boolean }) {
    return (
        <span
            className={cn(
                "grid h-5 w-5 shrink-0 place-items-center rounded-full border-2",
                props.checked ? "border-primary bg-primary text-on-primary" : "border-edge-strong",
            )}
            aria-hidden
        >
            {props.checked ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
        </span>
    );
}
