import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft } from "lucide-react";
import { t } from "../i18n";
import { useBackLayer } from "../ui/backStack";
import { cn } from "../ui/cn";

/**
 * The phone layout's frame pieces. The library is the root screen under an app bar; settings, save
 * data and game info are full pages pushed over it, each with a back arrow that does what the
 * system Back gesture does.
 */

/** A 56px top app bar: an optional leading control, a title, and trailing actions. */
export function AppBar(props: { leading?: ReactNode; title?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string }) {
    return (
        <header className={cn("flex h-14 min-h-14 shrink-0 items-center gap-1 px-1", props.className)}>
            {props.leading ?? <span className="w-3" />}
            {props.children ?? (
                <h1 className="m-0 min-w-0 flex-1 truncate px-1 text-lg font-medium text-fg">{props.title}</h1>
            )}
            {props.actions ? <div className="flex shrink-0 items-center">{props.actions}</div> : null}
        </header>
    );
}

/** A 48px round icon button for app bars: the touch target Material asks for. */
export function AppBarButton({ className, type, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { "aria-label": string }) {
    return (
        <button
            type={type ?? "button"}
            className={cn(
                "nl-focus-ring grid h-12 w-12 shrink-0 cursor-default place-items-center rounded-full text-fg-muted transition-colors",
                "active:bg-fill-strong disabled:opacity-50",
                className,
            )}
            {...props}
        />
    );
}

export function BackButton(props: { onClick: () => void }) {
    return (
        <AppBarButton onClick={props.onClick} aria-label={t("common.back")}>
            <ArrowLeft className="h-5 w-5 text-fg" />
        </AppBarButton>
    );
}

/** The elements Tab may stop on inside a page, the same set the desktop dialog traps. */
const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A screen pushed over the library. Back (the arrow, the system gesture, or Escape with a keyboard)
 * closes it. Tab stays inside: the library behind the page is not inert, so a focus that walked out
 * would land on a control the page covers.
 */
export function FullPage(props: {
    title: string;
    onClose: () => void;
    actions?: ReactNode;
    children: ReactNode;
    bodyClassName?: string;
}) {
    const panelRef = useRef<HTMLDivElement | null>(null);
    const { onClose } = props;
    useBackLayer(true, onClose);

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
            const panel = panelRef.current;
            if (!panel) {
                return;
            }
            // A menu sheet portals in above the page as a second dialog; while it is up, it owns Tab.
            const dialogs = document.querySelectorAll('[role="dialog"]');
            if (dialogs[dialogs.length - 1] !== panel) {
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
    }, []);

    return createPortal(
        <div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={props.title}
            tabIndex={-1}
            className="fixed inset-0 z-50 flex animate-page-in flex-col bg-surface pt-[var(--nl-inset-top)] text-fg outline-none"
        >
            <AppBar leading={<BackButton onClick={onClose} />} title={props.title} actions={props.actions} className="border-b border-edge-subtle" />
            <div className="nl-scroll-lane min-h-0 flex-1 overflow-y-auto">
                <div className={props.bodyClassName}>{props.children}</div>
                {/* Scrolls clear of the gesture bar the page is drawn under. */}
                <div className="h-[var(--nl-inset-bottom)]" aria-hidden />
            </div>
        </div>,
        document.body,
    );
}
