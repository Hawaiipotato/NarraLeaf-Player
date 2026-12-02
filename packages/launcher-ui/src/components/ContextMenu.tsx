import { useEffect } from "react";
import { createPortal } from "react-dom";

export type MenuEntry =
    | { kind: "separator" }
    | { kind: "label"; text: string }
    | {
          kind: "item";
          label: string;
          hint?: string | undefined;
          disabled?: boolean;
          checked?: boolean;
          onSelect: () => void;
      };

export function ContextMenu(props: {
    x: number;
    y: number;
    entries: MenuEntry[];
    onClose: () => void;
}) {
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                props.onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [props.onClose]);

    const left = Math.min(props.x, window.innerWidth - 292);
    const top = Math.min(props.y, window.innerHeight - 468);

    return createPortal(
        <div className="menu-scrim" onPointerDown={props.onClose} onContextMenu={event => event.preventDefault()}>
            <div
                className="context-menu"
                role="menu"
                style={{ left: Math.max(8, left), top: Math.max(8, top) }}
                onPointerDown={event => event.stopPropagation()}
            >
                {props.entries.map((entry, index) => {
                    if (entry.kind === "separator") {
                        return <div key={`separator-${index}`} className="menu-separator" role="separator" />;
                    }
                    if (entry.kind === "label") {
                        return <div key={`label-${index}`} className="menu-label">{entry.text}</div>;
                    }
                    return (
                        <button
                            key={`${entry.label}-${index}`}
                            type="button"
                            role="menuitem"
                            className="menu-item"
                            disabled={entry.disabled}
                            onClick={() => {
                                entry.onSelect();
                                props.onClose();
                            }}
                        >
                            <span className="menu-check" aria-hidden="true">{entry.checked ? "✓" : ""}</span>
                            <span className="menu-text">{entry.label}</span>
                            {entry.hint ? <span className="menu-hint">{entry.hint}</span> : null}
                        </button>
                    );
                })}
            </div>
        </div>,
        document.body,
    );
}
