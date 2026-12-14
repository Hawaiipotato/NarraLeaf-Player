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
 * when it is on screen, newest at the bottom, within reach of the thumb that dismisses them.
 */
export function Toasts(props: { items: ToastItem[]; onDismiss: (id: number) => void; placement?: "corner" | "bottom" | "aboveFab" }) {
    const placement = props.placement ?? "corner";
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
            {props.items.map(item => {
                const Icon = ICON[item.kind];
                return (
                    <div
                        key={item.id}
                        role={item.kind === "error" ? "alert" : "status"}
                        className={cn(
                            "pointer-events-auto flex w-full items-start gap-3 rounded-lg p-3",
                            placement === "corner" ? "animate-toast-in" : "animate-snackbar-in shadow-lg",
                            "border-y border-l-2 border-r border-edge bg-surface-overlay shadow-sm shadow-black/20",
                            ACCENT[item.kind],
                        )}
                    >
                        <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                        <p className="nl-selectable-text m-0 min-w-0 flex-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-sm font-medium text-fg">
                            {item.message}
                            {item.inspectSaves && (
                                <button type="button" className="nl-focus-ring mt-2 block underline" onClick={() => {
                                    props.onDismiss(item.id);
                                    item.inspectSaves?.();
                                }}>{t("launcher.menu.saves")}</button>
                            )}
                        </p>
                        <button
                            type="button"
                            className="nl-focus-ring -mr-1 -mt-1 grid h-6 w-6 shrink-0 cursor-default place-items-center rounded-md text-fg-muted hover:bg-fill hover:text-fg"
                            onClick={() => props.onDismiss(item.id)}
                            aria-label={t("common.close")}
                            data-tip={t("common.close")}
                        >
                            <X className="h-3.5 w-3.5" />
                        </button>
                    </div>
                );
            })}
        </div>
    );
}
