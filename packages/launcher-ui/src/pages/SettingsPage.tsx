import { useState, type ReactNode } from "react";
import { FolderInput, FolderOpen, RotateCcw } from "lucide-react";
import type {
    LauncherSettings,
    LauncherSnapshot,
    Result,
    SaveLocationChange,
} from "@narraleaf/player-launcher-protocol";
import { saveError } from "../saveStatus";
import { getLauncher } from "../api";
import { t, tn } from "../i18n";
import { Button, InfoField, Select, Switch, TEXT } from "../ui/controls";
import { cn } from "../ui/cn";
import { MenuSheet } from "../ui/BottomSheet";
import type { MenuEntry } from "../ui/ContextMenu";
import { useTouchLayout } from "../layout/touch";
import { Section, SettingRow } from "./settings-layout";

/**
 * Launcher settings, drawn the way Studio's settings window draws a category: a page title over a
 * hairline, section names at the `section` level, and one row per setting with its name and a
 * one-line expectation on the left and a fixed-width control on the right.
 *
 * The phone layout draws Android's settings list instead (`TouchSettings`). Booth mode is a page
 * of its own (`BoothPage`), not a section here.
 */
export function SettingsPage(props: {
    snapshot: LauncherSnapshot;
    onUpdate: (patch: Partial<LauncherSettings>) => Promise<void>;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onChanged: () => void;
}) {
    const { snapshot } = props;
    const settings = snapshot.settings;

    if (useTouchLayout()) {
        return <TouchSettings {...props} />;
    }

    return (
        <div className="nl-scroll-lane h-full overflow-y-auto">
            <div className="mx-auto max-w-3xl px-6 pb-10 pt-4">
                <div className="mb-2 border-b border-edge px-2 pb-2">
                    <h1 className={cn("m-0", TEXT.title)}>{t("settings.title")}</h1>
                </div>

                <Section title={t("settings.general")} first>
                    <SettingRow
                        label={t("settings.defaultLaunchMode")}
                        description={t("settings.defaultLaunchModeHelp")}
                    >
                        <Select
                            value={settings.defaultLaunchMode}
                            aria-label={t("settings.defaultLaunchMode")}
                            onChange={event => {
                                void props.onUpdate({ defaultLaunchMode: event.target.value === "quickStart" ? "quickStart" : "start" });
                            }}
                        >
                            <option value="start">{t("launcher.menu.startMode")}</option>
                            <option value="quickStart">{t("launcher.menu.quickStartMode")}</option>
                        </Select>
                    </SettingRow>
                </Section>

                <Section title={t("settings.appearance")}>
                    <SettingRow label={t("settings.themeLabel")}>
                        <Select
                            value={settings.theme}
                            aria-label={t("settings.themeLabel")}
                            onChange={event => {
                                const theme = event.target.value;
                                if (theme === "system" || theme === "light" || theme === "dark") {
                                    void props.onUpdate({ theme });
                                }
                            }}
                        >
                            <option value="system">{t("settings.theme.system")}</option>
                            <option value="light">{t("settings.theme.light")}</option>
                            <option value="dark">{t("settings.theme.dark")}</option>
                        </Select>
                    </SettingRow>
                    <SettingRow label={t("settings.liveTiles")} description={t("settings.liveTilesHelp")}>
                        <Select
                            value={settings.liveTiles ? "on" : "off"}
                            aria-label={t("settings.liveTiles")}
                            onChange={event => {
                                void props.onUpdate({ liveTiles: event.target.value === "on" });
                            }}
                        >
                            <option value="on">{t("settings.on")}</option>
                            <option value="off">{t("settings.off")}</option>
                        </Select>
                    </SettingRow>
                </Section>

                <Section title={t("settings.data")}>
                    <SettingRow
                        label={t("settings.dataLocation")}
                        description={t("settings.dataLocationHelp")}
                        hint={snapshot.portable ? t("settings.portableNote") : undefined}
                        below={<code className="nl-selectable-text mt-2 line-clamp-2 break-words font-mono text-xs text-fg-muted" data-tip={snapshot.dataDir}>{snapshot.dataDir}</code>}
                    >
                        {snapshot.features.revealInFileManager ? (
                            <Button
                                size="md"
                                variant="secondary"
                                fullWidth
                                onClick={async () => {
                                    const result = await getLauncher().revealDataFolder();
                                    if (!result.ok) {
                                        props.notify("error", result.error.message);
                                    }
                                }}
                            >
                                <FolderOpen className="h-4 w-4" />
                                {t("settings.openFolder")}
                            </Button>
                        ) : null}
                    </SettingRow>
                    <SaveNoticeHistory snapshot={snapshot} />
                    {snapshot.saveLocation.changeable ? (
                        <SaveLocationRow snapshot={snapshot} notify={props.notify} onChanged={props.onChanged} />
                    ) : null}
                </Section>

                <Section title={t("settings.about")}>
                    <div className="grid grid-cols-2 gap-4 px-2 py-2">
                        <InfoField label={t("settings.version")}>{snapshot.appVersion}</InfoField>
                        <InfoField label={t("settings.platform")}>{platformName(snapshot.platform)}</InfoField>
                    </div>
                </Section>
            </div>
        </div>
    );
}

/**
 * Where saves live. Moving them is a host flow (folder picker, conflict question, the move itself),
 * so the page only starts it and reports the outcome. Busy while a move runs, since a second click
 * would race the first.
 */
function SaveLocationRow(props: {
    snapshot: LauncherSnapshot;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onChanged: () => void;
}) {
    const location = props.snapshot.saveLocation;
    const [diagnostics, setDiagnostics] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);
    const running = props.snapshot.runningGameIds.length > 0;

    const run = async (action: () => Promise<Result<SaveLocationChange | null>>): Promise<void> => {
        setBusy(true);
        setDiagnostics([]);
        try {
            const result = await action();
            if (!result.ok) {
                const notice = saveError(result.error);
                const mode = result.error.recovery?.locationReview;
                setDiagnostics([notice.message, ...notice.details,
                    ...(mode === "both" || mode === "settings" ? [t("saves.locationReview.settings")] : []),
                    ...(mode === "both" || mode === "linked" ? [t("saves.locationReview.linked")] : []),
                    ...(mode === "current" ? [t("saves.locationReview.guide")] : [])]);
                props.notify("error", notice.message);
            } else if (result.value) {
                props.notify(
                    "success",
                    result.value.moved > 0
                        ? tn("settings.saveLocationMoved", result.value.moved)
                        : t("settings.saveLocationChanged"),
                );
                if (result.value.conflicts > 0) {
                    props.notify("info", tn("settings.saveLocationConflicts", result.value.conflicts));
                }
            }
        } catch {
            props.notify("error", t("errors.saveLocationMoveFailed"));
        } finally {
            setBusy(false);
            props.onChanged();
        }
    };

    return (
        <SettingRow
            label={t("settings.saveLocation")}
            description={t("settings.saveLocationHelp")}
            note={[
                ...(location.available ? [] : [t("settings.saveLocationUnavailable")]),
                // Says why the buttons below are disabled.
                ...(running ? [t("errors.saveLocationGameRunning")] : []),
            ]}
            below={<>
                <code className="nl-selectable-text mt-2 block break-words font-mono text-xs text-fg-muted">{location.path}</code>
                {diagnostics.length > 0 && <div role="alert" className="nl-selectable-text mt-2 whitespace-pre-wrap break-words text-sm text-danger">
                    {diagnostics.join("\n")}
                </div>}
            </>}
        >
            <Button
                size="md"
                variant="secondary"
                fullWidth
                disabled={busy || running}
                onClick={() => void run(() => getLauncher().chooseSaveLocation())}
            >
                <FolderInput className="h-4 w-4" />
                {t("settings.saveLocationChange")}
            </Button>
            <Button
                size="md"
                variant="secondary"
                fullWidth
                disabled={!location.available}
                onClick={async () => {
                    const result = await getLauncher().revealSaveLocation();
                    if (!result.ok) {
                        props.notify("error", result.error.message);
                    }
                }}
            >
                <FolderOpen className="h-4 w-4" />
                {t("settings.openFolder")}
            </Button>
            {location.custom ? (
                <Button
                    size="md"
                    variant="ghost"
                    fullWidth
                    disabled={busy || running}
                    onClick={() => void run(() => getLauncher().resetSaveLocation())}
                    data-tip={location.defaultPath}
                >
                    <RotateCcw className="h-4 w-4" />
                    {t("settings.saveLocationReset")}
                </Button>
            ) : null}
        </SettingRow>
    );
}

/**
 * Settings as a phone lists them: a coloured section name, then whole rows to tap. A choice shows its
 * value under its name and opens a sheet of options; an on/off setting is a switch at the row's end.
 */
function TouchSettings(props: {
    snapshot: LauncherSnapshot;
    onUpdate: (patch: Partial<LauncherSettings>) => Promise<void>;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onChanged: () => void;
}) {
    const { snapshot } = props;
    const settings = snapshot.settings;
    const [picker, setPicker] = useState<"launch" | "theme" | null>(null);
    const launchModeLabel = settings.defaultLaunchMode === "quickStart"
        ? t("launcher.menu.quickStartMode")
        : t("launcher.menu.startMode");

    const pickers = {
        launch: {
            title: t("settings.defaultLaunchMode"),
            description: t("settings.defaultLaunchModeHelp"),
            entries: (["start", "quickStart"] as const).map((mode): MenuEntry => ({
                kind: "item",
                label: mode === "start" ? t("launcher.menu.startMode") : t("launcher.menu.quickStartMode"),
                checked: settings.defaultLaunchMode === mode,
                onSelect: () => void props.onUpdate({ defaultLaunchMode: mode }),
            })),
        },
        theme: {
            title: t("settings.themeLabel"),
            description: undefined,
            entries: (["system", "light", "dark"] as const).map((theme): MenuEntry => ({
                kind: "item",
                label: t(`settings.theme.${theme}`),
                checked: settings.theme === theme,
                onSelect: () => void props.onUpdate({ theme }),
            })),
        },
    };
    const open = picker ? pickers[picker] : null;

    return (
        <div className="pb-8">
            <TouchSection title={t("settings.general")}>
                <TouchRow label={t("settings.defaultLaunchMode")} value={launchModeLabel} onClick={() => setPicker("launch")} />
            </TouchSection>

            <TouchSection title={t("settings.appearance")}>
                <TouchRow label={t("settings.themeLabel")} value={t(`settings.theme.${settings.theme}`)} onClick={() => setPicker("theme")} />
                <TouchRow
                    label={t("settings.liveTiles")}
                    value={t("settings.liveTilesHelp")}
                    onClick={() => void props.onUpdate({ liveTiles: !settings.liveTiles })}
                    trailing={
                        <Switch
                            checked={settings.liveTiles}
                            aria-label={t("settings.liveTiles")}
                            onChange={liveTiles => void props.onUpdate({ liveTiles })}
                        />
                    }
                />
            </TouchSection>

            <TouchSection title={t("settings.data")}>
                <div className="px-4 py-3">
                    <div className="text-base text-fg">{t("settings.dataLocation")}</div>
                    <div className="mt-0.5 text-sm text-fg-muted">{t("settings.dataLocationHelp")}</div>
                    {snapshot.portable ? <div className="mt-0.5 text-sm text-fg-muted">{t("settings.portableNote")}</div> : null}
                    <code className="nl-selectable-text mt-2 line-clamp-2 break-words font-mono text-xs text-fg-subtle" data-tip={snapshot.dataDir}>{snapshot.dataDir}</code>
                    {snapshot.features.revealInFileManager ? (
                        <Button
                            className="mt-3"
                            onClick={async () => {
                                const result = await getLauncher().revealDataFolder();
                                if (!result.ok) {
                                    props.notify("error", result.error.message);
                                }
                            }}
                        >
                            <FolderOpen className="h-4 w-4" />
                            {t("settings.openFolder")}
                        </Button>
                    ) : null}
                </div>
                <SaveNoticeHistory snapshot={snapshot} />
                {snapshot.saveLocation.changeable ? (
                    <div className="px-2">
                        <SaveLocationRow snapshot={snapshot} notify={props.notify} onChanged={props.onChanged} />
                    </div>
                ) : null}
            </TouchSection>

            <TouchSection title={t("settings.about")}>
                <TouchRow label={t("settings.version")} value={snapshot.appVersion} />
                <TouchRow label={t("settings.platform")} value={platformName(snapshot.platform)} />
            </TouchSection>

            {open ? (
                <MenuSheet
                    label={open.title}
                    header={
                        <div className="px-4 pb-2 pt-1">
                            <div className="text-base font-medium text-fg">{open.title}</div>
                            {open.description ? <div className="mt-0.5 text-sm text-fg-muted">{open.description}</div> : null}
                        </div>
                    }
                    entries={open.entries}
                    onClose={() => setPicker(null)}
                />
            ) : null}
        </div>
    );
}

function TouchSection(props: { title: string; children: ReactNode }) {
    return (
        <section className="border-b border-edge-subtle py-2 last:border-b-0">
            <h2 className={cn("m-0 px-4 pb-1 pt-3", TEXT.section)}>{props.title}</h2>
            {props.children}
        </section>
    );
}

/** A settings row: its name over its value. Tappable when it has `onClick`. */
function TouchRow(props: { label: string; value?: string; onClick?: () => void; trailing?: ReactNode }) {
    const content = (
        <>
            <span className="min-w-0 flex-1">
                <span className="block text-base text-fg">{props.label}</span>
                {props.value ? <span className="mt-0.5 block text-sm text-fg-muted">{props.value}</span> : null}
            </span>
            {props.trailing}
        </>
    );
    if (!props.onClick) {
        return <div className="flex min-h-14 items-center gap-4 px-4 py-3">{content}</div>;
    }
    return (
        // A row holding a switch is a div with a click handler: a button may not contain another.
        <div
            role={props.trailing ? undefined : "button"}
            tabIndex={props.trailing ? undefined : 0}
            className={cn(
                "flex min-h-14 cursor-default items-center gap-4 px-4 py-3 transition-colors active:bg-fill",
                // A row holding a switch is not itself focusable: the switch is.
                !props.trailing && "nl-focus-ring",
            )}
            onClick={event => {
                if (event.target instanceof Element && event.target.closest("[role=switch]")) {
                    return;
                }
                props.onClick?.();
            }}
            onKeyDown={event => {
                if (!props.trailing && (event.key === "Enter" || event.key === " ")) {
                    event.preventDefault();
                    props.onClick?.();
                }
            }}
        >
            {content}
        </div>
    );
}

function platformName(platform: LauncherSnapshot["platform"]): string {
    switch (platform) {
        case "windows":
            return "Windows";
        case "macos":
            return "macOS";
        case "android":
            return "Android";
        case "ios":
            return "iOS";
        default:
            return "Linux";
    }
}

export function SaveNoticeHistory({ snapshot }: { snapshot: Pick<LauncherSnapshot, "saveRecoveryNotices"> }) {
    const notices = snapshot.saveRecoveryNotices;
    if (!notices?.length) return null;
    return (
        <details className="px-2 py-3 text-sm">
            <summary className="nl-focus-ring cursor-pointer">{t("saves.recovery.history")}</summary>
            <ol className="nl-selectable-text list-decimal space-y-2 whitespace-pre-wrap break-words pl-5 pt-2">
                {notices.map((item, index) => (
                    <li key={index} className={item.kind === "error" ? "text-danger" : undefined}>{item.message}</li>
                ))}
            </ol>
        </details>
    );
}
