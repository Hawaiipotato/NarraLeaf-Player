import type { ReactNode } from "react";
import { TEXT } from "../ui/controls";
import { cn } from "../ui/cn";

/**
 * The page furniture the launcher's settings-like pages share: a section name at the `section`
 * level and one row per setting, its name and a one-line expectation on the left and a fixed-width
 * control column on the right. `SettingsPage` and `BoothPage` both draw this way.
 */
export function Section(props: { title: string; first?: boolean; className?: string; children: ReactNode }) {
    return (
        <section className={props.className}>
            <h2 className={cn("m-0 px-2 pb-1", props.first ? "pt-2" : "pt-5", TEXT.section)}>
                {props.title}
            </h2>
            {props.children}
        </section>
    );
}

/** One setting: Studio's settings row, with its `w-56` control column. */
export function SettingRow(props: {
    label: string;
    /** A badge or state marker shown beside the label. */
    labelAddon?: ReactNode;
    description?: string;
    /** Neutral context under the description; not a warning. */
    hint?: string | undefined;
    /** Warnings under the description, one per line. */
    note?: string | readonly string[] | undefined;
    below?: ReactNode;
    children: ReactNode;
}) {
    return (
        <div className="rounded-md px-2 py-2 transition duration-200 hover:bg-fill-subtle">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 grow basis-64 flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2 text-sm text-fg">
                        {props.label}
                        {props.labelAddon}
                    </span>
                    {props.description ? <span className="text-xs text-fg-subtle">{props.description}</span> : null}
                    {props.hint ? <span className="text-xs text-fg-muted">{props.hint}</span> : null}
                    {(typeof props.note === "string" ? [props.note] : props.note ?? []).map(line => (
                        <span key={line} className="text-xs text-warning">{line}</span>
                    ))}
                </div>
                <div className="ml-auto flex w-56 max-w-full flex-col items-end gap-1">{props.children}</div>
            </div>
            {props.below}
        </div>
    );
}
