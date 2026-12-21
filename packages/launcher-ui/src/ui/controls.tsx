/**
 * The launcher's control primitives, ported from NarraLeaf Studio's `lib/components/elements`.
 *
 * Keep the class strings in step with Studio: the point of this file is that a button, a field or a
 * badge in the launcher is the same object a Studio user already knows. Studio's rules apply here
 * too (docs/design-system.md there): one height scale, `rounded-md` for controls, hover is
 * `bg-fill`, focus on a native control is a border colour, disabled is `opacity-50`.
 */
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode, Ref, SelectHTMLAttributes, InputHTMLAttributes } from "react";
import { ChevronDown } from "lucide-react";
import { useTouchLayout } from "../layout/touch";
import { cn } from "./cn";

export type ControlSize = "sm" | "md" | "lg";

export const CONTROL_SIZE_CLASS: Record<ControlSize, string> = {
    sm: "min-h-7 px-2 py-1 text-xs",
    md: "min-h-9 px-3 py-1 text-sm",
    lg: "min-h-10 px-4 py-1 text-base",
};

export const CONTROL_SQUARE_CLASS: Record<ControlSize, string> = {
    sm: "h-7 w-7",
    md: "h-9 w-9",
    lg: "h-10 w-10",
};

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

const BUTTON_VARIANT_CLASS: Record<ButtonVariant, string> = {
    primary: "bg-primary text-on-primary hover:brightness-110",
    secondary: "bg-fill text-fg-muted hover:bg-fill-strong hover:text-fg",
    ghost: "text-fg-muted hover:bg-fill hover:text-fg",
    danger: "bg-danger-solid text-on-danger hover:brightness-110",
};

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: ButtonVariant;
    size?: ControlSize;
    fullWidth?: boolean;
    ref?: Ref<HTMLButtonElement>;
};

export function Button({ variant = "secondary", size = "md", fullWidth, className, type, ...props }: ButtonProps) {
    return (
        <button
            type={type ?? "button"}
            className={cn(
                "nl-focus-ring inline-flex cursor-default items-center justify-center gap-2 rounded-md font-medium",
                "transition-all duration-150 ease-out focus:outline-none",
                "disabled:cursor-not-allowed disabled:opacity-50",
                BUTTON_VARIANT_CLASS[variant],
                CONTROL_SIZE_CLASS[size],
                fullWidth && "w-full",
                className,
            )}
            {...props}
        />
    );
}

/** Square icon-only button on the same scale as `Button`. Always carries `aria-label` and usually `data-tip`. */
export function IconButton({
    variant = "ghost",
    size = "md",
    className,
    type,
    ...props
}: Omit<ButtonProps, "fullWidth"> & { "aria-label": string }) {
    const touch = useTouchLayout();
    return (
        <button
            type={type ?? "button"}
            className={cn(
                "nl-focus-ring grid shrink-0 cursor-default place-items-center rounded-md",
                "transition-all duration-150 ease-out focus:outline-none",
                "disabled:cursor-not-allowed disabled:opacity-50",
                BUTTON_VARIANT_CLASS[variant],
                CONTROL_SQUARE_CLASS[size],
                touch && "h-12 w-12",
                className,
            )}
            {...props}
        />
    );
}

/** Footer buttons of a dialog: Studio's `dialogFooterButtonClass`. */
export function dialogFooterButtonClass(options: { variant: "secondary" | "primary" | "danger"; disabled?: boolean }): string {
    const base = "inline-flex min-h-9 cursor-default items-center justify-center gap-2 rounded-md px-4 py-1 text-sm transition-colors";
    if (options.disabled) {
        return `${base} cursor-not-allowed bg-fill-strong text-fg-subtle`;
    }
    if (options.variant === "primary") {
        return `${base} bg-primary font-medium text-on-primary hover:brightness-110`;
    }
    if (options.variant === "danger") {
        return `${base} bg-danger-solid font-medium text-on-danger hover:brightness-110`;
    }
    return `${base} bg-fill-subtle text-fg-muted hover:bg-fill`;
}

const FIELD_CLASS = cn(
    "w-full rounded-md border border-edge-strong bg-fill-subtle text-fg placeholder-fg-subtle",
    "transition-all duration-150 ease-out focus:border-primary focus:outline-none",
    "disabled:cursor-not-allowed disabled:opacity-50",
);

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & {
    size?: ControlSize;
    leftIcon?: ReactNode;
    /** A trailing action (clear, reveal). Rendered as a button when `onRightIconClick` is given. */
    rightIcon?: ReactNode | undefined;
    rightIconLabel?: string | undefined;
    onRightIconClick?: (() => void) | undefined;
    ref?: Ref<HTMLInputElement>;
};

export function Input({ size = "md", leftIcon, rightIcon, rightIconLabel, onRightIconClick, className, ...props }: InputProps) {
    return (
        <div className="relative w-full">
            {leftIcon ? (
                <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle">{leftIcon}</span>
            ) : null}
            <input
                className={cn(
                    FIELD_CLASS,
                    CONTROL_SIZE_CLASS[size],
                    "cursor-text",
                    leftIcon && "pl-9",
                    rightIcon && "pr-9",
                    className,
                )}
                {...props}
            />
            {rightIcon ? (
                onRightIconClick ? (
                    <button
                        type="button"
                        className="nl-focus-ring absolute right-1.5 top-1/2 grid h-6 w-6 -translate-y-1/2 cursor-default place-items-center rounded-md text-fg-subtle hover:bg-fill hover:text-fg"
                        onClick={onRightIconClick}
                        aria-label={rightIconLabel}
                        data-tip={rightIconLabel}
                    >
                        {rightIcon}
                    </button>
                ) : (
                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-fg-subtle">{rightIcon}</span>
                )
            ) : null}
        </div>
    );
}

/**
 * A native `<select>` dressed as Studio's select trigger. The OS draws the option list, which
 * follows `color-scheme` and so the theme; the trigger is what has to match Studio.
 */
export function Select({
    size = "md",
    className,
    children,
    ...props
}: Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> & { size?: ControlSize }) {
    return (
        <div className={cn("relative w-full", className)}>
            <select
                className={cn(
                    FIELD_CLASS,
                    CONTROL_SIZE_CLASS[size],
                    "cursor-default appearance-none pr-8 hover:bg-fill",
                )}
                {...props}
            >
                {children}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-muted" aria-hidden />
        </div>
    );
}

export type BadgeTone = "neutral" | "primary" | "danger" | "success" | "warning";

const BADGE_TONE_CLASS: Record<BadgeTone, string> = {
    neutral: "border-edge bg-fill-subtle text-fg-muted",
    primary: "border-primary/30 bg-primary/10 text-primary",
    danger: "border-danger/40 bg-danger/10 text-danger",
    success: "border-success/30 bg-success/10 text-success",
    warning: "border-warning/30 bg-warning/10 text-warning",
};

export function Badge({ tone = "neutral", className, ...props }: HTMLAttributes<HTMLSpanElement> & { tone?: BadgeTone }) {
    return (
        <span
            className={cn(
                "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-2xs font-medium leading-none",
                BADGE_TONE_CLASS[tone],
                className,
            )}
            {...props}
        />
    );
}

/**
 * Text levels at the `page` density (Studio's `textLevels.ts`): the launcher is a page surface, like
 * Studio's settings window and dialogs.
 */
export const TEXT = {
    title: "text-base font-semibold text-fg",
    section: "text-sm font-semibold text-fg",
    item: "text-sm text-fg",
    label: "text-xs text-fg-muted",
    meta: "text-xs text-fg-subtle",
} as const;

/** Read-only key and value: no box, no colon (Studio's `InfoField`). */
export function InfoField({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
    return (
        <div className={cn("min-w-0", className)}>
            <div className={cn("mb-1", TEXT.label)}>{label}</div>
            <div className={cn("min-w-0 break-words", TEXT.item)}>{children}</div>
        </div>
    );
}

const SWITCH_SIZE_CLASS: Record<ControlSize, { track: string; thumb: string; offset: string }> = {
    sm: { track: "h-5 w-9", thumb: "h-3 w-3", offset: "translate-x-4" },
    md: { track: "h-6 w-11", thumb: "h-4 w-4", offset: "translate-x-5" },
    lg: { track: "h-7 w-12", thumb: "h-5 w-5", offset: "translate-x-5" },
};

/**
 * An on/off switch, the same object as Studio's `Switch`: the track is filled at 70% of the accent
 * when on, and a disabled switch still shows which way it is set (a faded accent track with a solid
 * knob, or an empty track with a faint knob) instead of fading both states to the same shape.
 */
export function Switch(props: {
    checked: boolean;
    onChange: (checked: boolean) => void;
    "aria-label"?: string;
    disabled?: boolean;
    size?: ControlSize;
}) {
    const size = SWITCH_SIZE_CLASS[props.size ?? "md"];
    return (
        <button
            type="button"
            role="switch"
            aria-checked={props.checked}
            aria-label={props["aria-label"]}
            disabled={props.disabled}
            onClick={() => props.onChange(!props.checked)}
            className={cn(
                "nl-focus-ring relative inline-flex shrink-0 cursor-default appearance-none items-center rounded-full border p-0 transition-colors duration-200",
                "disabled:cursor-not-allowed",
                props.disabled
                    ? props.checked
                        ? "border-transparent bg-primary/45"
                        : "border-edge bg-transparent"
                    : props.checked
                        ? "border-transparent bg-primary/70"
                        : "border-edge-strong bg-fill hover:bg-fill-strong",
                size.track,
            )}
        >
            <span
                className={cn(
                    "pointer-events-none absolute left-1 top-1/2 block -translate-y-1/2 rounded-full shadow-sm transition-transform duration-200",
                    props.disabled ? (props.checked ? "bg-fg/70" : "bg-fg/25") : "bg-fg",
                    size.thumb,
                    props.checked ? size.offset : "translate-x-0",
                )}
                aria-hidden
            />
        </button>
    );
}
