import { useState } from "react";
import {
    ArrowDown,
    ArrowUp,
    KeyRound,
    Lock,
    Play,
    Presentation,
    Trash2,
    TriangleAlert,
} from "lucide-react";
import {
    BOOTH_LIMITS,
    type BoothSettings,
    type BoothSnapshot,
    type LauncherSnapshot,
} from "@narraleaf/player-launcher-protocol";
import { getLauncher } from "../api";
import { t, tn } from "../i18n";
import { Badge, Button, IconButton, Input, Select, Switch, TEXT } from "../ui/controls";
import { cn } from "../ui/cn";
import { Modal } from "../ui/Modal";
import { Section, SettingRow } from "./settings-layout";

/**
 * The operator's page for a showcase session.
 *
 * Booth mode lives in the sidebar rather than in Settings because these values are used during an
 * event: the exit password, the idle reset and the sound policy are operated, not configured once.
 * The page is only routed on hosts whose snapshot reports `features.boothMode`.
 *
 * The top card answers the two questions staff have at the machine at a glance: is the booth
 * running, and what will happen to a visitor who walks away. The settings below it are locked for
 * the length of a session because the host rejects changes then anyway.
 */
export function BoothPage(props: {
    snapshot: LauncherSnapshot;
    booth: BoothSnapshot;
    onUpdate: (patch: Partial<BoothSettings>) => Promise<void>;
    onPin: (pin: string | null) => Promise<boolean>;
    notify: (kind: "info" | "success" | "error", message: string) => void;
}) {
    const { snapshot, booth } = props;
    const settings = booth.settings;
    const games = snapshot.games;
    const [pinDialog, setPinDialog] = useState(false);
    const [removeDialog, setRemoveDialog] = useState(false);
    const [gameId, setGameId] = useState(() => games[0]?.gameId ?? "");
    const selectedGameId = games.some(game => game.gameId === gameId) ? gameId : games[0]?.gameId ?? "";
    const queueStartId = settings.queue.find(id => games.some(game => game.gameId === id)) ?? selectedGameId;
    const active = booth.active;
    const activeGame = games.find(game => game.gameId === booth.gameId) ?? null;
    const otherRunning = !active && snapshot.runningGameIds.length > 0;
    const locked = active;
    const chord = snapshot.platform === "macos" ? "Cmd+Shift+Option+Q" : "Ctrl+Shift+Alt+Q";
    const idleOptions = [...new Set([0, 30, 60, 180, 300, 600, 900, 1800, settings.idleTimeoutSeconds])]
        .sort((a, b) => a - b);
    const warningOptions = [...new Set([10, 20, 30, 60, settings.warningSeconds])]
        .sort((a, b) => a - b);
    const idleLabel = (seconds: number): string => {
        if (seconds === 0) {
            return t("settings.booth.idleOff");
        }
        return seconds < 60
            ? t("settings.booth.idleSeconds", { count: seconds })
            : t("settings.booth.idleMinutes", { count: Math.round(seconds / 60) });
    };
    const warningLabel = (seconds: number): string => t("settings.booth.warningSeconds", { count: seconds });

    const summaryParts: string[] = [];
    if (settings.idleTimeoutSeconds <= 0) {
        summaryParts.push(t("settings.booth.summaryNoReset"));
    } else {
        summaryParts.push(t("settings.booth.summaryIdle", { timeout: idleLabel(settings.idleTimeoutSeconds) }));
        summaryParts.push(t("settings.booth.summaryWarning", { warning: warningLabel(settings.warningSeconds) }));
    }
    if (settings.clearSaves) {
        summaryParts.push(t("settings.booth.summaryClearSaves"));
    }
    if (settings.clearProgress) {
        summaryParts.push(t("settings.booth.summaryClearProgress"));
    }
    if (settings.audio.alwaysMuted) {
        summaryParts.push(t("settings.booth.summaryAlwaysMuted"));
    } else if (settings.audio.muteUntilInput) {
        summaryParts.push(t("settings.booth.summaryMuted"));
    }
    const summary = summaryParts.join(t("settings.booth.summarySeparator"));
    const queue = settings.queue;
    const queueEntries = queue
        .map((gameId, index) => ({ gameId, index, game: games.find(entry => entry.gameId === gameId) ?? null }))
        .filter(entry => entry.game !== null);
    const queueAddable = games.filter(game => !queue.includes(game.gameId));

    const applyQueue = (next: string[]): void => {
        void props.onUpdate({ queue: next });
    };
    const moveQueueEntry = (index: number, delta: number): void => {
        const target = index + delta;
        if (target < 0 || target >= queue.length) {
            return;
        }
        const next = [...queue];
        const [entry] = next.splice(index, 1);
        if (entry) {
            next.splice(target, 0, entry);
        }
        applyQueue(next);
    };

    const startBooth = async (): Promise<void> => {
        if (!selectedGameId) {
            return;
        }
        try {
            const result = await getLauncher().startBooth(queueStartId);
            if (!result.ok) {
                props.notify("error", result.error.message);
            }
        } catch {
            props.notify("error", t("launcher.errors.launchFailed"));
        }
    };

    const toggle = (
        label: string,
        checked: boolean,
        apply: (next: boolean) => void,
        disabled = false,
    ) => (
        <Switch
            checked={checked}
            onChange={apply}
            disabled={locked || disabled}
            aria-label={label}
        />
    );

    return (
        <div className="nl-scroll-lane h-full overflow-y-auto">
            <div className="mx-auto max-w-3xl px-6 pb-10 pt-4">
                <div className="mb-4 border-b border-edge px-2 pb-2">
                    <h1 className={cn("m-0", TEXT.title)}>{t("settings.booth.title")}</h1>
                    <p className="m-0 mt-1 text-xs text-fg-subtle">{t("settings.booth.subtitle")}</p>
                </div>

                <div
                    className={cn(
                        "relative overflow-hidden rounded-md border px-5 py-4",
                        active ? "border-success/25 bg-success/[0.04]" : "border-edge bg-surface-raised",
                    )}
                >
                    <div className="relative flex flex-wrap items-start gap-4">
                        <div
                            className={cn(
                                "grid h-11 w-11 shrink-0 place-items-center rounded-lg border",
                                active
                                    ? "border-success/30 bg-success/10 text-success"
                                    : "border-primary/25 bg-primary/10 text-primary",
                            )}
                        >
                            <Presentation className="h-5 w-5" />
                        </div>

                        <div className="min-w-0 flex-1 basis-60">
                            <span className={TEXT.section}>
                                {active
                                    ? t("settings.booth.stateRunning")
                                    : t("settings.booth.stateReady")}
                            </span>
                            <p className="m-0 mt-1 text-xs leading-relaxed text-fg-muted">
                                {active
                                    ? activeGame
                                        ? t("settings.booth.runningGame", { title: activeGame.title })
                                        : t("settings.booth.stateRunning")
                                    : t("settings.booth.startHelp", { chord })}
                            </p>
                            <p className={cn("m-0 mt-2 leading-relaxed", TEXT.meta)}>{summary}</p>
                        </div>

                        <div className="flex w-56 max-w-full shrink-0 flex-col gap-2">
                            {active ? (
                                <div className="rounded-md border border-edge bg-fill-subtle px-3 py-2">
                                    <div className="flex items-center gap-2 text-2xs font-medium text-fg-muted">
                                        <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />
                                        {t("settings.booth.password")}
                                    </div>
                                    <div className="mt-1 text-2xs leading-relaxed text-fg-subtle">
                                        {t("settings.booth.exitHint", { chord })}
                                    </div>
                                </div>
                            ) : games.length === 0 ? (
                                <span className="text-right text-xs text-fg-subtle">{t("settings.booth.noGames")}</span>
                            ) : (
                                <>
                                    <Select
                                        value={queueStartId}
                                        aria-label={t("settings.booth.game")}
                                        disabled={otherRunning || queueEntries.length > 0}
                                        onChange={event => setGameId(event.target.value)}
                                    >
                                        {games.map(game => (
                                            <option key={game.gameId} value={game.gameId}>{game.title}</option>
                                        ))}
                                    </Select>
                                    <Button
                                        size="md"
                                        variant="primary"
                                        fullWidth
                                        disabled={!booth.pinConfigured || otherRunning}
                                        onClick={() => void startBooth()}
                                    >
                                        <Play className="h-4 w-4" />
                                        {t("settings.booth.startAction")}
                                    </Button>
                                </>
                            )}
                        </div>
                    </div>

                    {otherRunning ? (
                        <div className="relative mt-3 flex items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
                            <span>{t("booth.errors.gameRunning")}</span>
                        </div>
                    ) : null}

                    </div>

                {active ? (
                    <div className="mb-1 mt-4 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                        <span>{t("booth.errors.sessionRunning")}</span>
                    </div>
                ) : null}

                <Section className="pt-2" title={t("settings.booth.groupAccess")}>
                    <SettingRow
                        label={t("settings.booth.password")}
                        labelAddon={
                            <Badge tone={booth.pinConfigured ? "success" : "neutral"}>
                                {booth.pinConfigured
                                    ? t("settings.booth.passwordSet")
                                    : t("settings.booth.passwordUnset")}
                            </Badge>
                        }
                        description={t("settings.booth.passwordHelp")}
                    >
                        {booth.pinConfigured ? (
                            <div className="flex w-full items-center gap-2">
                                <Button
                                    size="md"
                                    variant="secondary"
                                    className="min-w-0 flex-1"
                                    disabled={locked}
                                    onClick={() => setPinDialog(true)}
                                >
                                    <KeyRound className="h-4 w-4" />
                                    {t("settings.booth.passwordChangeAction")}
                                </Button>
                                <Button
                                    size="md"
                                    variant="ghost"
                                    className="shrink-0 text-danger hover:bg-danger/10 hover:text-danger"
                                    disabled={locked}
                                    onClick={() => setRemoveDialog(true)}
                                >
                                    {t("settings.booth.passwordRemove")}
                                </Button>
                            </div>
                        ) : (
                            <Button
                                size="md"
                                variant="secondary"
                                fullWidth
                                disabled={locked}
                                onClick={() => setPinDialog(true)}
                            >
                                <KeyRound className="h-4 w-4" />
                                {t("settings.booth.passwordSetAction")}
                            </Button>
                        )}
                    </SettingRow>
                </Section>

                <Section title={t("settings.booth.idleReset")}>
                    <SettingRow
                        label={t("settings.booth.queue")}
                        labelAddon={queueEntries.length > 1 ? (
                            <Badge tone="neutral">{tn("settings.booth.queueLength", queueEntries.length)}</Badge>
                        ) : undefined}
                        description={t("settings.booth.queueHelp")}
                        below={
                            <div className="mt-2 flex flex-col gap-1">
                                {queueEntries.length === 0 ? (
                                    <p className="m-0 px-2 text-xs text-fg-subtle">{t("settings.booth.queueEmpty")}</p>
                                ) : queueEntries.map((entry, displayIndex) => (
                                    <div
                                        key={entry.gameId}
                                        className="flex items-center gap-2 rounded-md border border-edge-subtle bg-fill-subtle px-2 py-1.5"
                                    >
                                        <span className="min-w-0 flex-1 truncate text-sm text-fg">{entry.game!.title}</span>
                                        <IconButton
                                            size="sm"
                                            disabled={locked || displayIndex === 0}
                                            onClick={() => moveQueueEntry(entry.index, -1)}
                                            aria-label={t("settings.booth.queueMoveUp")}
                                            data-tip={t("settings.booth.queueMoveUp")}
                                        >
                                            <ArrowUp className="h-3.5 w-3.5" />
                                        </IconButton>
                                        <IconButton
                                            size="sm"
                                            disabled={locked || displayIndex === queueEntries.length - 1}
                                            onClick={() => moveQueueEntry(entry.index, 1)}
                                            aria-label={t("settings.booth.queueMoveDown")}
                                            data-tip={t("settings.booth.queueMoveDown")}
                                        >
                                            <ArrowDown className="h-3.5 w-3.5" />
                                        </IconButton>
                                        <IconButton
                                            size="sm"
                                            disabled={locked}
                                            onClick={() => applyQueue(queue.filter(id => id !== entry.gameId))}
                                            aria-label={t("settings.booth.queueRemove")}
                                            data-tip={t("settings.booth.queueRemove")}
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </IconButton>
                                    </div>
                                ))}
                            </div>
                        }
                    >
                        <Select
                            value=""
                            aria-label={t("settings.booth.queueAdd")}
                            disabled={locked || queueAddable.length === 0}
                            onChange={event => {
                                const gameId = event.target.value;
                                if (gameId) {
                                    applyQueue([...queue, gameId]);
                                }
                            }}
                        >
                            <option value="">{t("settings.booth.queueAdd")}</option>
                            {queueAddable.map(game => (
                                <option key={game.gameId} value={game.gameId}>{game.title}</option>
                            ))}
                        </Select>
                    </SettingRow>
                    <SettingRow
                        label={t("settings.booth.idleTimeout")}
                        description={t("settings.booth.idleResetHelp")}
                    >
                        <Select
                            value={String(settings.idleTimeoutSeconds)}
                            aria-label={t("settings.booth.idleTimeout")}
                            disabled={locked}
                            onChange={event => {
                                void props.onUpdate({ idleTimeoutSeconds: Number(event.target.value) });
                            }}
                        >
                            {idleOptions.map(seconds => (
                                <option key={seconds} value={seconds}>{idleLabel(seconds)}</option>
                            ))}
                        </Select>
                    </SettingRow>
                    <SettingRow
                        label={t("settings.booth.warning")}
                        description={t("settings.booth.warningHelp")}
                    >
                        <Select
                            value={String(settings.warningSeconds)}
                            aria-label={t("settings.booth.warning")}
                            disabled={locked}
                            onChange={event => {
                                void props.onUpdate({ warningSeconds: Number(event.target.value) });
                            }}
                        >
                            {warningOptions.map(seconds => (
                                <option key={seconds} value={seconds}>
                                    {warningLabel(seconds)}
                                </option>
                            ))}
                        </Select>
                    </SettingRow>
                    <SettingRow
                        label={t("settings.booth.clearSaves")}
                        description={t("settings.booth.clearSavesHelp")}
                    >
                        {toggle(
                            t("settings.booth.clearSaves"),
                            settings.clearSaves,
                            value => void props.onUpdate({ clearSaves: value }),
                        )}
                    </SettingRow>
                    <SettingRow
                        label={t("settings.booth.clearProgress")}
                        description={t("settings.booth.clearProgressHelp")}
                    >
                        {toggle(
                            t("settings.booth.clearProgress"),
                            settings.clearProgress,
                            value => void props.onUpdate({ clearProgress: value }),
                        )}
                    </SettingRow>
                </Section>

                <Section title={t("settings.booth.sound")}>
                    <SettingRow
                        label={t("settings.booth.muteUntilInput")}
                        description={t("settings.booth.muteUntilInputHelp")}
                    >
                        {toggle(
                            t("settings.booth.muteUntilInput"),
                            settings.audio.muteUntilInput,
                            value => void props.onUpdate({ audio: { ...settings.audio, muteUntilInput: value } }),
                            settings.audio.alwaysMuted,
                        )}
                    </SettingRow>
                    <SettingRow
                        label={t("settings.booth.muteAfterReset")}
                        description={t("settings.booth.muteAfterResetHelp")}
                    >
                        {toggle(
                            t("settings.booth.muteAfterReset"),
                            settings.audio.muteAfterReset,
                            value => void props.onUpdate({ audio: { ...settings.audio, muteAfterReset: value } }),
                            settings.audio.alwaysMuted,
                        )}
                    </SettingRow>
                    <SettingRow
                        label={t("settings.booth.alwaysMuted")}
                        description={t("settings.booth.alwaysMutedHelp")}
                    >
                        {toggle(
                            t("settings.booth.alwaysMuted"),
                            settings.audio.alwaysMuted,
                            value => void props.onUpdate({ audio: { ...settings.audio, alwaysMuted: value } }),
                        )}
                    </SettingRow>
                </Section>

                <Section title={t("settings.booth.groupSystem")}>
                    <SettingRow
                        label={t("settings.booth.keepScreenAwake")}
                        description={t("settings.booth.keepScreenAwakeHelp")}
                    >
                        {toggle(
                            t("settings.booth.keepScreenAwake"),
                            settings.keepScreenAwake,
                            value => void props.onUpdate({ keepScreenAwake: value }),
                        )}
                    </SettingRow>
                    <SettingRow
                        label={t("settings.booth.restartOnCrash")}
                        description={t("settings.booth.restartOnCrashHelp")}
                    >
                        {toggle(
                            t("settings.booth.restartOnCrash"),
                            settings.restartOnCrash,
                            value => void props.onUpdate({ restartOnCrash: value }),
                        )}
                    </SettingRow>
                </Section>
            </div>

            {pinDialog ? (
                <BoothPinDialog
                    notify={props.notify}
                    onClose={() => setPinDialog(false)}
                    onSave={pin => props.onPin(pin)}
                />
            ) : null}

            {removeDialog ? (
                <BoothRemoveDialog
                    notify={props.notify}
                    onClose={() => setRemoveDialog(false)}
                    onRemove={() => props.onPin(null)}
                />
            ) : null}
        </div>
    );
}

/** Removing the exit password is destructive to the booth's guard, so it asks first. */
function BoothRemoveDialog(props: {
    onClose: () => void;
    onRemove: () => Promise<boolean>;
    notify: (kind: "info" | "success" | "error", message: string) => void;
}) {
    const [busy, setBusy] = useState(false);

    const remove = async (): Promise<void> => {
        setBusy(true);
        const removed = await props.onRemove();
        setBusy(false);
        if (removed) {
            props.notify("success", t("settings.booth.passwordRemoved"));
            props.onClose();
        }
    };

    return (
        <Modal
            title={t("settings.booth.passwordRemoveDialogTitle")}
            onClose={props.onClose}
            size="sm"
            footer={
                <>
                    <Button disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button>
                    <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                        {t("settings.booth.passwordRemove")}
                    </Button>
                </>
            }
        >
            <p className="m-0 text-sm text-fg-muted">{t("settings.booth.passwordRemoveDialogHelp")}</p>
        </Modal>
    );
}

function BoothPinDialog(props: {    onClose: () => void;
    onSave: (pin: string) => Promise<boolean>;
    notify: (kind: "info" | "success" | "error", message: string) => void;
}) {
    const [pin, setPin] = useState("");
    const [confirmation, setConfirmation] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const { min, max } = BOOTH_LIMITS.pinLength;

    const submit = async (): Promise<void> => {
        if (pin.length < min || pin.length > max) {
            setError(t("booth.errors.pinInvalid", { min, max }));
            return;
        }
        if (pin !== confirmation) {
            setError(t("settings.booth.passwordMismatch"));
            return;
        }
        setBusy(true);
        const saved = await props.onSave(pin);
        setBusy(false);
        if (saved) {
            props.notify("success", t("settings.booth.passwordSaved"));
            props.onClose();
        }
    };

    return (
        <Modal
            title={t("settings.booth.passwordDialogTitle")}
            onClose={props.onClose}
            size="sm"
            footer={
                <>
                    <Button onClick={props.onClose}>{t("common.cancel")}</Button>
                    <Button variant="primary" disabled={busy} onClick={() => void submit()}>
                        {t("common.confirm")}
                    </Button>
                </>
            }
        >
            <form
                className="flex flex-col gap-3"
                onSubmit={event => {
                    event.preventDefault();
                    void submit();
                }}
            >
                <p className="m-0 text-sm text-fg-muted">{t("settings.booth.passwordDialogHelp")}</p>
                <label className="flex flex-col gap-1">
                    <span className={TEXT.label}>{t("settings.booth.passwordField")}</span>
                    <Input
                        type="password"
                        autoFocus
                        autoComplete="new-password"
                        maxLength={max}
                        value={pin}
                        onChange={event => {
                            setPin(event.target.value);
                            setError(null);
                        }}
                    />
                </label>
                <label className="flex flex-col gap-1">
                    <span className={TEXT.label}>{t("settings.booth.passwordConfirm")}</span>
                    <Input
                        type="password"
                        autoComplete="new-password"
                        maxLength={max}
                        value={confirmation}
                        onChange={event => {
                            setConfirmation(event.target.value);
                            setError(null);
                        }}
                    />
                </label>
                {error ? <p className="m-0 text-sm text-danger">{error}</p> : null}
            </form>
        </Modal>
    );
}