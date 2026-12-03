import { CheckCircle2, Info, X, XCircle } from "lucide-react";
import { t } from "../i18n";
import { cn } from "./cn";

export type ToastItem = {
    id: number;
    kind: "info" | "success" | "error";
    message: string;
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
 * two-pixel left stripe and an icon in the type colour. Under the title strip, top right.
 */
export function Toasts(props: { items: ToastItem[]; onDismiss: (id: number) => void }) {
    return (
        <div
            className="pointer-events-none fixed right-4 top-[calc(var(--nl-titlebar-height)+1rem)] z-[80] flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2"
            aria-live="polite"
        >
            {props.items.map(item => {
                const Icon = ICON[item.kind];
                return (
                    <div
                        key={item.id}
                        role={item.kind === "error" ? "alert" : "status"}
                        className={cn(
                            "pointer-events-auto flex w-full animate-toast-in items-start gap-3 rounded-lg p-3",
                            "border-y border-l-2 border-r border-edge bg-surface-overlay shadow-sm shadow-black/20",
                            ACCENT[item.kind],
                        )}
                    >
                        <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                        <p className="nl-selectable-text m-0 min-w-0 flex-1 break-words text-sm font-medium text-fg">
                            {item.message}
                        </p>
                        <button
                            type="button"
                            className="-mr-1 -mt-1 grid h-6 w-6 shrink-0 cursor-default place-items-center rounded-md text-fg-muted hover:bg-fill hover:text-fg"
                            onClick={() => props.onDismiss(item.id)}
                            aria-label={t("common.close")}
                        >
                            <X className="h-3.5 w-3.5" />
                        </button>
                    </div>
                );
            })}
        </div>
    );
}
