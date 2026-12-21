import { useEffect } from "react";
import { CheckCircle2, Info, X, XCircle } from "lucide-react";
import { t } from "../i18n";
import { cn } from "./cn";

export type ToastItem = {
    id: number;
    kind: "info" | "success" | "error";
    message: string;
    inspectSaves?: () => void;
};

const ACCENT = {
    info: "border-l-primary text-primary",
    success: "border-l-success text-success",
    error: "border-l-danger text-danger",
} as const;

const ICON = {
    info: Info,
    success: CheckCircle2,
    error: XCircle,
} as const;

/**
 * Corner notifications, the card Studio's notification stack draws: an opaque overlay surface with a
 * two-pixel left stripe and an icon in the type colour. Bottom right, clear of the library header
 * and its import action.
 *
 * In the phone layout they are snackbars along the bottom edge, lifted over the import button
 * when it is on screen. Only visible cards start a dismissal timer.
 */
export function Toasts(props: { items: ToastItem[]; onDismiss: (id: number) => void; placement?: "corner" | "bottom" | "aboveFab" }) {
    const placement = props.placement ?? "corner";
    const touch = placement !== "corner";
    return (
        <div
            className={cn(
                "pointer-events-none fixed z-[80] flex flex-col gap-2",
                placement === "corner"
                    ? "bottom-4 right-4 w-96 max-w-[calc(100vw-2rem)]"
                    : cn("inset-x-4 mx-auto max-w-xl", placement === "aboveFab" ? "bottom-[calc(6rem+var(--nl-inset-bottom))]" : "bottom-[calc(1rem+var(--nl-inset-bottom))]"),
            )}
            aria-live="polite"
        >
            {props.items.slice(0, placement === "corner" ? 5 : 1).map(item => (
                <Toast key={item.id} item={item} onDismiss={props.onDismiss} placement={placement} touch={touch} />
            ))}
        </div>
    );
}

function Toast({ item, onDismiss, placement, touch }: {
    item: ToastItem; onDismiss: (id: number) => void; placement: "corner" | "bottom" | "aboveFab"; touch: boolean;
}) {
    useEffect(() => {
        const timer = window.setTimeout(() => onDismiss(item.id), item.kind === "error" ? 7_000 : 4_500);
        return () => window.clearTimeout(timer);
    }, [item, onDismiss]);
    const Icon = ICON[item.kind];
    return (
        <div
            role={item.kind === "error" ? "alert" : "status"}
            className={cn(
                "pointer-events-auto flex w-full items-start gap-3 rounded-lg p-3",
                placement === "corner" ? "animate-toast-in" : "animate-snackbar-in shadow-lg",
                "border-y border-l-2 border-r border-edge bg-surface-overlay shadow-sm shadow-black/20",
                ACCENT[item.kind],
            )}
        >
            <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1 text-sm font-medium text-fg">
                <p className="nl-selectable-text m-0 max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
                    {item.message}
                </p>
                {item.inspectSaves && (
                    <button type="button" className="nl-focus-ring mt-2 block underline" onClick={() => {
                        onDismiss(item.id);
                        item.inspectSaves?.();
                    }}>{t("launcher.menu.saves")}</button>
                )}
            </div>
            <button
                type="button"
                className={cn(
                    "nl-focus-ring grid shrink-0 cursor-default place-items-center rounded-md text-fg-muted hover:bg-fill hover:text-fg",
                    touch ? "-my-2 -mr-2 h-12 w-12" : "-mr-1 -mt-1 h-6 w-6",
                )}
                onClick={() => onDismiss(item.id)}
                aria-label={t("common.close")}
                data-tip={t("common.close")}
            >
                <X className="h-3.5 w-3.5" />
            </button>
        </div>
    );
}
