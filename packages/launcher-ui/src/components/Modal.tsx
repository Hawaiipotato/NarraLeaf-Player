import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n";

export function Modal(props: {
    title: string;
    subtitle?: string;
    onClose: () => void;
    children: ReactNode;
    footer?: ReactNode;
    wide?: boolean;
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

    return createPortal(
        <div className="modal-scrim" onPointerDown={props.onClose}>
            <div
                className={props.wide ? "modal modal-wide" : "modal"}
                role="dialog"
                aria-modal="true"
                aria-label={props.title}
                onPointerDown={event => event.stopPropagation()}
            >
                <header className="modal-header">
                    <div>
                        <h2>{props.title}</h2>
                        {props.subtitle ? <p>{props.subtitle}</p> : null}
                    </div>
                    <button
                        type="button"
                        className="icon-button"
                        onClick={props.onClose}
                        aria-label={t("common.close")}
                    >
                        <CloseIcon />
                    </button>
                </header>
                <div className="modal-body">{props.children}</div>
                {props.footer ? <footer className="modal-footer">{props.footer}</footer> : null}
            </div>
        </div>,
        document.body,
    );
}

function CloseIcon() {
    return (
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path
                d="M4 4l8 8M12 4l-8 8"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
            />
        </svg>
    );
}
