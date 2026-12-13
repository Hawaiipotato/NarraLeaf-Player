import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { t } from "../i18n";
import { FullPage } from "../layout/MobileShell";
import { useTouchLayout } from "../layout/touch";
import { cn } from "./cn";

const SIZE_CLASS = {
    sm: "max-w-[500px]",
    md: "max-w-lg",
    lg: "max-w-2xl",
    xl: "max-w-4xl",
} as const;

/**
 * Dialog shell, the same layout, colours and motion as Studio's `Modal`.
 *
 * Escape closes it, and so does a press that both starts and ends on the backdrop: a drag that
 * began inside the panel and was released outside it is a text selection, not a dismissal.
 *
 * In the phone layout the same dialog is a full page: the back arrow replaces the footer's closing
 * button, and `actions` (icon buttons) sit in its app bar. The footer is not drawn there, so a
 * dialog keeps anything it needs on a phone out of the footer.
 */
export function Modal(props: {
    title: string;
    onClose: () => void;
    children: ReactNode;
    footer?: ReactNode;
    size?: keyof typeof SIZE_CLASS;
    bodyClassName?: string;
    /** App bar actions in the phone layout. */
    actions?: ReactNode;
}) {
    if (useTouchLayout()) {
        return (
            <FullPage title={props.title} onClose={props.onClose} actions={props.actions} bodyClassName={cn("px-4 py-4", props.bodyClassName)}>
                {props.children}
            </FullPage>
        );
    }
    return <DesktopModal {...props} />;
}

const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function DesktopModal(props: {
    title: string;
    onClose: () => void;
    children: ReactNode;
    footer?: ReactNode;
    size?: keyof typeof SIZE_CLASS;
    bodyClassName?: string;
}) {
    const panelRef = useRef<HTMLDivElement | null>(null);
    const pressStartedOnBackdrop = useRef(false);
    const previousRef = useRef<HTMLElement | null>(null);
    const { onClose } = props;

    // Capture the opener during the first render: a child with `autoFocus` has already taken the
    // focus by the time effects run, and that child disappears with the dialog.
    if (previousRef.current === null) {
        previousRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.stopPropagation();
                onClose();
                return;
            }
            if (event.key !== "Tab") {
                return;
            }
            // Keep Tab inside the dialog: the page behind it is inert, so a focus that walks out
            // of the panel would be lost. Wrap at both ends, including from the panel itself.
            const panel = panelRef.current;
            if (!panel) {
                return;
            }
            const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
                .filter(element => element.getClientRects().length > 0);
            if (focusable.length === 0) {
                event.preventDefault();
                panel.focus();
                return;
            }
            const first = focusable[0]!;
            const last = focusable[focusable.length - 1]!;
            const active = document.activeElement;
            const inside = active !== null && panel.contains(active);
            if (event.shiftKey ? !inside || active === first || active === panel : !inside || active === last) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [onClose]);

    useEffect(() => {
        panelRef.current?.focus();
        return () => {
            if (previousRef.current?.isConnected) {
                previousRef.current.focus();
            }
        };
    }, []);

    return createPortal(
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div
                className="fixed inset-0 animate-fade-in bg-black/60 backdrop-blur-sm"
                onPointerDown={() => {
                    pressStartedOnBackdrop.current = true;
                }}
                onClick={event => {
                    const closes = pressStartedOnBackdrop.current && event.target === event.currentTarget;
                    pressStartedOnBackdrop.current = false;
                    if (closes) {
                        onClose();
                    }
                }}
            />
            <div
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-label={props.title}
                tabIndex={-1}
                className={cn(
                    "relative flex max-h-[90vh] w-full animate-scale-in flex-col overflow-hidden rounded-lg border border-edge bg-surface-raised shadow-2xl outline-none",
                    SIZE_CLASS[props.size ?? "md"],
                )}
            >
                <div className="flex items-center justify-between gap-1 border-b border-edge px-6 py-4">
                    <h2 className="m-0 min-w-0 flex-1 truncate text-base font-semibold text-fg">{props.title}</h2>
                    <button
                        type="button"
                        onClick={onClose}
                        className="nl-focus-ring ml-auto cursor-default rounded-md p-1 transition-colors hover:bg-fill"
                        aria-label={t("common.close")}
                        data-tip={t("common.close")}
                    >
                        <X className="h-5 w-5 text-fg-muted" strokeWidth={2} />
                    </button>
                </div>
                <div className={cn("nl-scroll-lane min-h-0 flex-1 overflow-y-auto px-6 py-4 text-fg", props.bodyClassName)}>
                    {props.children}
                </div>
                {props.footer ? (
                    <div className="flex items-center justify-end gap-2 border-t border-edge bg-surface-overlay px-6 py-4">
                        {props.footer}
                    </div>
                ) : null}
            </div>
        </div>,
        document.body,
    );
}
