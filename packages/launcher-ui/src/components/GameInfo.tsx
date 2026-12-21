import { useEffect, useState, type ReactNode } from "react";
import { Copy, FolderOpen, ShieldCheck, ShieldQuestion } from "lucide-react";
import type { GameVersion, LibraryGame, Result } from "@narraleaf/player-launcher-protocol";
import { getLauncher } from "../api";
import { t, tn } from "../i18n";
import { formatDate, formatRelative } from "../format";
import { useTouchLayout } from "../layout/touch";
import { Modal } from "../ui/Modal";
import { Badge, Button, IconButton, InfoField, TEXT, dialogFooterButtonClass } from "../ui/controls";
import { cn } from "../ui/cn";
import { GameArt } from "./GameArt";

export function GameInfo(props: {
    game: LibraryGame;
    running: boolean;
    /** False on hosts without a file manager to reveal folders in. */
    canReveal: boolean;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onClose: () => void;
    onChanged: () => void;
}) {
    const api = getLauncher();
    const touch = useTouchLayout();
    const { game } = props;

    const copy = async (text: string): Promise<void> => {
        try {
            await navigator.clipboard.writeText(text);
            props.notify("success", t("common.copied"));
        } catch {
            props.notify("error", t("common.copyFailed"));
        }
    };

    const reveal = async (action: () => Promise<Result<null>>): Promise<void> => {
        try {
            const result = await action();
            if (!result.ok) {
                props.notify("error", result.error.message);
            }
        } catch {
            props.notify("error", t("errors.requestFailed"));
        }
    };

    return (
        <Modal
            title={t("info.title")}
            size="lg"
            onClose={props.onClose}
            footer={
                <>
                    {props.canReveal ? (
                        <button
                            type="button"
                            className={cn(dialogFooterButtonClass({ variant: "secondary" }), "mr-auto nl-focus-ring")}
                            onClick={() => void reveal(() => api.revealGameFolder(game.gameId))}
                        >
                            <FolderOpen className="h-4 w-4" />
                            {t("info.openFolder")}
                        </button>
                    ) : null}
                    <button type="button" className={cn(dialogFooterButtonClass({ variant: "primary" }), "nl-focus-ring")} onClick={props.onClose}>
                        {t("common.done")}
                    </button>
                </>
            }
        >
            <div className="mb-5 flex items-center gap-4">
                <span className="relative block aspect-video w-36 shrink-0 overflow-hidden rounded-md border border-edge-subtle">
                    <GameArt game={game} variant="cover" className="absolute inset-0 [&_span]:text-3xl" />
                </span>
                <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-start gap-2">
                        <span className={cn("min-w-0 break-words", TEXT.title)}>{game.title}</span>
                        {props.running ? <Badge tone="success">{t("info.running")}</Badge> : null}
                    </div>
                    <div className={cn("mt-1 break-words", TEXT.meta)}>{game.author} · {game.version}</div>
                </div>
            </div>

            <div className={cn("grid gap-x-6 gap-y-4", touch ? "grid-cols-1" : "grid-cols-2")}>
                <InfoField label={t("info.fields.installedAt")}>{formatDate(game.installedAt)}</InfoField>
                <InfoField label={t("info.fields.lastPlayed")}>{formatRelative(game.lastPlayedAt)}</InfoField>
                <InfoField label={t("info.fields.launchCount")}>{tn("info.launches", game.launchCount)}</InfoField>
                <InfoField label={t("info.fields.status")}>{props.running ? t("info.running") : t("info.notRunning")}</InfoField>
                <PathField
                    touch={touch}
                    label={t("info.fields.gameId")}
                    value={game.gameId}
                    action={
                        <IconButton size="sm" onClick={() => void copy(game.gameId)} aria-label={t("common.copy")} data-tip={t("common.copy")}>
                            <Copy className="h-3.5 w-3.5" />
                        </IconButton>
                    }
                />
                <SignatureField touch={touch} game={game} onCopy={text => void copy(text)} />
                <PathField touch={touch} label={t("info.fields.installDir")} value={game.installDir} />
                <PathField
                    touch={touch}
                    label={t("info.fields.saveFile")}
                    value={game.saveFilePath}
                    action={props.canReveal ? (
                        <IconButton
                            size="sm"
                            onClick={() => void reveal(() => api.revealSave(game.gameId))}
                            aria-label={t("info.reveal")}
                            data-tip={t("info.reveal")}
                        >
                            <FolderOpen className="h-3.5 w-3.5" />
                        </IconButton>
                    ) : undefined}
                />
            </div>

            <VersionsSection game={game} running={props.running} notify={props.notify} onChanged={props.onChanged} />
        </Modal>
    );
}

/**
 * Earlier builds kept on disk. Switching is a host flow (it rewrites the live pointer), so this
 * only asks and reports; a running game cannot switch under itself.
 */
function VersionsSection(props: {
    game: LibraryGame;
    running: boolean;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onChanged: () => void;
}) {
    const api = getLauncher();
    const touch = useTouchLayout();
    const [versions, setVersions] = useState<GameVersion[] | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const supported = typeof api.listGameVersions === "function";

    const load = async (): Promise<void> => {
        if (!supported) {
            return;
        }
        try {
            const result = await api.listGameVersions!(props.game.gameId);
            setVersions(result.ok ? result.value : []);
        } catch {
            setVersions([]);
        }
    };

    useEffect(() => {
        void load();
        // Reloaded when the dialog reopens for another game.
    }, [props.game.gameId]);

    if (!supported || versions === null || versions.length <= 1) {
        return null;
    }

    const activate = async (version: GameVersion): Promise<void> => {
        if (!api.activateGameVersion) {
            return;
        }
        setBusy(version.installId);
        try {
            const result = await api.activateGameVersion(props.game.gameId, version.installId);
            if (result.ok) {
                props.notify("success", t("info.versionSwitched", { version: result.value.version }));
                props.onChanged();
                await load();
            } else {
                props.notify("error", result.error.message);
            }
        } catch {
            props.notify("error", t("errors.requestFailed"));
        } finally {
            setBusy(null);
        }
    };

    return (
        <div className="mt-5 border-t border-edge pt-4">
            <div className={cn("mb-1", TEXT.label)}>{t("info.versions")}</div>
            <div className={cn("mb-2", TEXT.meta)}>{t("info.versionsHelp")}</div>
            <div className="flex flex-col gap-1">
                {versions.map(version => (
                    <div
                        key={version.installId}
                        className="flex items-center gap-2 rounded-md border border-edge-subtle bg-fill-subtle px-2 py-1.5"
                    >
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{version.version}</span>
                        <span className={cn("shrink-0", TEXT.meta)}>{formatDate(version.installedAt)}</span>
                        {version.active ? (
                            <Badge tone="success">{t("info.versionActive")}</Badge>
                        ) : (
                            <Button
                                size={touch ? "lg" : "sm"}
                                variant="secondary"
                                className={touch ? "min-h-12" : undefined}
                                disabled={props.running || busy !== null}
                                onClick={() => void activate(version)}
                            >
                                {t("info.versionSwitch")}
                            </Button>
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
}

/**
 * Who signed the installed package. The fingerprint is the thing to compare with what the
 * publisher lists, so it is shown in full and copyable; an unsigned package says plainly that its
 * origin cannot be checked rather than looking like an error.
 */
function SignatureField(props: { touch: boolean; game: LibraryGame; onCopy: (text: string) => void }) {
    const signer = props.game.signer;
    if (!signer) {
        return (
            <div className={cn("min-w-0", props.touch ? "col-span-1" : "col-span-2")}>
                <div className={cn("mb-1", TEXT.label)}>{t("info.fields.signature")}</div>
                <div className={cn("flex items-center gap-1.5", TEXT.item)}>
                    <ShieldQuestion className="h-4 w-4 shrink-0 text-fg-subtle" />
                    {t("info.unsigned")}
                </div>
                <div className={cn("mt-1", TEXT.meta)}>{t("info.unsignedHelp")}</div>
            </div>
        );
    }
    return (
        <div className={cn("min-w-0", props.touch ? "col-span-1" : "col-span-2")}>
            <div className={cn("mb-1 flex items-center gap-1.5", TEXT.label)}>
                {t("info.fields.signature")}
                <span className="inline-flex items-center gap-1 text-success">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {t("info.signed")}
                </span>
            </div>
            <div className="flex items-start gap-2">
                <code className="nl-selectable-text min-w-0 flex-1 rounded-md bg-fill-subtle px-2 py-1.5 font-mono text-xs tracking-wide text-fg-muted">
                    {signer.fingerprint}
                </code>
                <IconButton
                    size="sm"
                    onClick={() => props.onCopy(signer.fingerprint)}
                    aria-label={t("common.copy")}
                    data-tip={t("common.copy")}
                >
                    <Copy className="h-3.5 w-3.5" />
                </IconButton>
            </div>
            <div className={cn("mt-1", TEXT.meta)}>{t("info.fingerprintHelp")}</div>
        </div>
    );
}

/** A full-width value that is a path or an identifier: monospace, selectable, with one action beside it. */
function PathField(props: { touch: boolean; label: string; value: string; action?: ReactNode }) {
    return (
        <div className={cn("min-w-0", props.touch ? "col-span-1" : "col-span-2")}>
            <div className={cn("mb-1", TEXT.label)}>{props.label}</div>
            <div className="flex items-start gap-2">
                {/* Padding lives on the wrapper: a clamped box paints the next line into its own
                    bottom padding, so the clamp has to sit in a tight box. */}
                <div className="min-w-0 flex-1 rounded-md bg-fill-subtle px-2 py-1.5">
                    <code
                        className="nl-selectable-text line-clamp-2 break-words font-mono text-xs text-fg-muted"
                        data-tip={props.value}
                    >
                        {props.value}
                    </code>
                </div>
                {props.action}
            </div>
        </div>
    );
}
