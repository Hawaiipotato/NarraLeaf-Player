import { useCallback, useEffect, useRef, useState } from "react";
import { Download, FolderOpen, Loader2, RefreshCw, Trash2, Upload } from "lucide-react";
import type { LibraryGame, SaveListResult, SaveSlotSummary } from "@narraleaf/player-launcher-protocol";
import {
    canContinue, exportNotice, importNotice, needsReview, saveActions, saveError, statusLines, unknownOutcome,
    type importMode, type SaveNotice,
} from "../saveStatus";
import { publicationLines, publicationNeedsReview, readRecovery } from "../saveRecovery";
import { getLauncher } from "../api";
import { t, tn } from "../i18n";
import { formatDate, formatPlaytime, saveSlotTitle } from "../format";
import { Modal } from "../ui/Modal";
import { Badge, Button, IconButton, dialogFooterButtonClass } from "../ui/controls";
import { cn } from "../ui/cn";
import { LocationReview } from "./LocationReview";
import { GameArt } from "./GameArt";
import { AppBarButton } from "../layout/MobileShell";
import { useTouchLayout } from "../layout/touch";

export function SaveManager(props: {
    game: LibraryGame;
    running: boolean;
    /** False on hosts without a file manager to reveal the save file in. */
    canReveal: boolean;
    mode: ReturnType<typeof importMode>;
    launchFailure: SaveNotice | undefined;
    onReview: (review: boolean, listing: SaveListResult | null) => void;
    onContinue: (id: string) => Promise<void>;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onClose: () => void;
    onChanged: () => void;
}) {
    const api = getLauncher();
    const touch = useTouchLayout();
    const { game: { gameId }, onReview } = props;
    const [listing, setListing] = useState<SaveListResult | null>(null);
    const [notice, setNotice] = useState<SaveNotice | null>(null);
    type Operation = "import" | "export" | "delete";
    const [busy, setBusy] = useState<Operation | "continue" | null>(null);
    const [pending, setPending] = useState<Partial<Record<Operation, SaveNotice>>>({});
    const [recovery, setRecovery] = useState<Awaited<ReturnType<typeof readRecovery>>>(null);
    const [revision, setRevision] = useState(0);
    const request = useRef(0);
    const action = useRef(false);
    const summary = props.game.saveStatus;
    const status = listing?.ok ? {
        ...(summary?.recovery && { recovery: summary.recovery }),
        ...listing,
        restrictions: { ...summary?.restrictions, ...listing.restrictions },
    } : null;
    const slots = status?.value ?? null;
    const fileState = status?.fileState;
    const error = listing && !listing.ok ? saveError(listing.error) : null;
    const allowed = saveActions(status, props.running, props.mode);
    if (!listing || summary?.restrictions?.import !== undefined) allowed.import = false;
    for (const operation of ["import", "export", "delete"] as const) {
        if (pending[operation]) allowed[operation] = false;
    }
    const importLabel = t(props.mode === "check" ? "saves.checkImport" : "saves.importSaves");

    const load = useCallback(async (silent = false) => {
        const id = ++request.current;
        if (!silent) setListing(null);
        let result: SaveListResult;
        try {
            result = await api.listSaves(gameId);
        } catch {
            result = { ok: false, error: { code: "io_error", message: t("errors.saveReadFailed") } };
        }
        if (request.current !== id) return;
        setListing(result);
    }, [api, gameId]);

    useEffect(() => {
        const review = !!recovery && (!recovery.ok || recovery.value.some(publicationNeedsReview));
        if (review || listing) onReview(review || !listing?.ok || needsReview(listing) || Object.keys(pending).length > 0, listing);
    }, [listing, recovery, pending, onReview]);

    useEffect(() => {
        void load();
        return () => { request.current++; };
    }, [load, revision]);

    // File comparison is independent of slot reads and the running game's polling interval.
    useEffect(() => {
        if (busy) return;
        let live = true;
        void readRecovery(api, gameId).then(result => {
            if (live) setRecovery(result);
        });
        return () => { live = false; };
    }, [api, gameId, revision, props.running, busy]);

    useEffect(() => {
        if (!props.running) return;
        const timer = window.setInterval(() => {
            if (!action.current) void load(true);
        }, 3_000);
        return () => window.clearInterval(timer);
    }, [props.running, load]);

    const canLaunchSlot = !props.running && canContinue(props.game, status?.restrictions.continue);
    const continueSlot = async (slot: SaveSlotSummary) => {
        if (action.current || !canLaunchSlot) return;
        action.current = true;
        setBusy("continue");
        try {
            await props.onContinue(slot.id);
        } finally {
            action.current = false;
            setBusy(null);
        }
    };

    const run = async (operation: Operation, execute: () => Promise<SaveNotice | null>) => {
        if (action.current || !allowed[operation]) return;
        action.current = true;
        request.current++;
        setBusy(operation);
        try {
            const result = await execute().catch(unknownOutcome);
            if (!result) return;
            setNotice(result.review ? null : result);
            props.notify(result.kind, result.message);
            if (result.review) {
                setPending(current => ({ ...current, [operation]: result }));
                props.onChanged();
            }
            if (result.kind === "success" && operation !== "export") {
                await load(true);
                props.onChanged();
            }
        } finally {
            action.current = false;
            setBusy(null);
        }
    };

    const exportSave = () => run("export", async () => exportNotice(await api.exportSave(gameId)));
    const importSave = () => run("import", async () => importNotice(await api.importSave(gameId)));
    const deleteSlot = (slot: SaveSlotSummary) => run("delete", async () => {
        const result = await api.deleteSave(gameId, slot.id);
        if (!result.ok) return saveError(result.error);
        return result.value.deleted ? { kind: "success", message: t("saves.deleted"), details: [] } : null;
    });

    const revealSave = async () => {
        try {
            const result = await api.revealSave(gameId);
            if (!result.ok) setNotice(saveError(result.error));
        } catch {
            props.notify("error", t("errors.requestFailed"));
        }
    };

    return (
        <Modal
            title={t("saves.title")}
            size="xl"
            onClose={props.onClose}
            actions={
                <>
                    <AppBarButton onClick={() => setRevision(current => current + 1)} disabled={busy !== null} aria-label={t("common.refresh")}>
                        <RefreshCw className="h-5 w-5" />
                    </AppBarButton>
                    <AppBarButton
                        onClick={() => void exportSave()}
                        disabled={busy !== null || !allowed.export}
                        aria-label={t("saves.exportSaves")}
                    >
                        {busy === "export" ? <Loader2 className="h-5 w-5 animate-spin" /> : <Upload className="h-5 w-5" />}
                    </AppBarButton>
                    <AppBarButton onClick={() => void importSave()} disabled={busy !== null || !allowed.import} aria-label={importLabel}>
                        {busy === "import" ? <Loader2 className="h-5 w-5 animate-spin" /> : <Download className="h-5 w-5" />}
                    </AppBarButton>
                </>
            }
            footer={
                <>
                    {props.canReveal ? (
                        <button type="button" className={cn(dialogFooterButtonClass({ variant: "secondary" }), "mr-auto nl-focus-ring")} onClick={() => void revealSave()}>
                            <FolderOpen className="h-4 w-4" />
                            {t("saves.reveal")}
                        </button>
                    ) : null}
                    <button type="button" className={cn(dialogFooterButtonClass({ variant: "primary" }), "nl-focus-ring")} onClick={props.onClose}>
                        {t("common.done")}
                    </button>
                </>
            }
        >
            <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
                <div className="flex min-w-40 flex-1 items-center gap-3">
                    <GameArt game={props.game} variant="icon" className="h-8 w-8 shrink-0 rounded-md text-sm" />
                    <div className="min-w-0 flex-1">
                        <div className="truncate text-sm text-fg">{props.game.title}</div>
                        <div className={cn("text-xs", error ? "text-danger" : "text-fg-subtle")}>
                            {error
                                ? t("errors.saveReadFailed")
                                : slots === null
                                    ? t("saves.loading")
                                    : status && needsReview(status) ? t("saves.checkRequired") : tn("saves.count", slots.length)}
                        </div>
                    </div>
                </div>
                <div className={cn("ml-auto items-center gap-2", touch ? "hidden" : "flex")}>
                    <IconButton
                        size="sm"
                        onClick={() => setRevision(current => current + 1)}
                        disabled={busy !== null}
                        aria-label={t("common.refresh")}
                        data-tip={t("common.refresh")}
                    >
                        <RefreshCw className="h-4 w-4" />
                    </IconButton>
                    <Button size="sm" onClick={() => void exportSave()} disabled={busy !== null || !allowed.export}>
                        <Upload className="h-3.5 w-3.5" />
                        {t("saves.exportSaves")}
                    </Button>
                    <Button size="sm" onClick={() => void importSave()} disabled={busy !== null || !allowed.import}>
                        <Download className="h-3.5 w-3.5" />
                        {importLabel}
                    </Button>
                </div>
            </div>

            {props.running ? (
                <div className="mb-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                    {t("saves.runningNotice")}
                </div>
            ) : null}
            {props.mode !== "switch" && (
                <div className="mb-3 text-sm text-fg-muted">
                    {t(props.mode === "check" ? "saves.checkOnly" : "saves.importUnavailable")}
                </div>
            )}
            {props.launchFailure && <SaveMessage notice={props.launchFailure} />}
            {Object.entries(pending).map(([operation, item]) => <SaveMessage key={operation} notice={item} />)}
            {notice && <SaveMessage notice={notice} />}
            {(props.launchFailure || error || (status && needsReview(status))) && (
                <SaveDiagnostics lines={[t("saves.main"), props.game.saveFilePath]} warning={false} />
            )}
            {error && <SaveMessage notice={error} />}
            {listing && !listing.ok && listing.error.recovery?.locationReview && !props.running && !busy &&
                <LocationReview key={`${gameId}-${revision}-${listing.error.recovery.locationReview}`} gameId={gameId}
                    mode={listing.error.recovery.locationReview} onResolved={() => {
                        props.notify("success", t("saves.locationReview.resumed"));
                        setRevision(value => value + 1);
                        props.onChanged();
                    }} />}
            {recovery && !recovery.ok && <SaveMessage notice={saveError(recovery.error)} />}
            {recovery?.ok && recovery.value.map(record => (
                <SaveDiagnostics key={record.operationId} lines={publicationLines(record)}
                    warning={publicationNeedsReview(record)} />
            ))}
            {error && summary && <SaveDiagnostics lines={statusLines(summary)} warning={needsReview(summary)} />}
            {status && <SaveDiagnostics lines={statusLines(status)} warning={needsReview(status)} />}

            {slots === null && !error ? (
                <div className="flex items-center justify-center gap-2 py-10 text-sm text-fg-muted">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("common.loading")}
                </div>
            ) : null}

            {status && !needsReview(status) && slots?.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                    <p className="m-0 text-sm font-medium text-fg-muted">
                        {fileState === "absent" ? t("saves.fileAbsent")
                            : fileState === "persistence" ? t("saves.persistenceFound") : t("saves.empty.title")}
                    </p>
                    {fileState === "empty" ? (
                        <p className="m-0 max-w-xs text-xs text-fg-subtle">{t("saves.empty.description")}</p>
                    ) : null}
                </div>
            ) : null}

            {slots !== null && slots.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                    {slots.map(slot => (
                        <SaveRow
                            key={slot.id}
                            game={props.game}
                            slot={slot}
                            onContinue={busy === null && canLaunchSlot ? () => void continueSlot(slot) : undefined}
                            locked={busy !== null || !allowed.delete}
                            touch={touch}
                            onDelete={() => void deleteSlot(slot)}
                        />
                    ))}
                </ul>
            ) : null}
        </Modal>
    );
}

function SaveMessage({ notice }: { notice: SaveNotice }) {
    return <SaveDiagnostics lines={[notice.message, ...notice.details]} warning={notice.kind === "error"} />;
}

export function SaveDiagnostics({ lines, warning }: { lines: string[]; warning: boolean }) {
    if (!lines.length) return null;
    return (
        <div role={warning ? "alert" : "status"} className={cn(
            "nl-selectable-text mb-3 whitespace-pre-wrap break-words rounded-md border px-3 py-2 text-sm",
            warning ? "border-danger/20 bg-danger/10 text-danger" : "border-line text-fg",
        )}>
            {lines.join("\n")}
        </div>
    );
}

function SaveRow(props: {
    game: LibraryGame;
    slot: SaveSlotSummary;
    locked: boolean;
    touch: boolean;
    onContinue: (() => void) | undefined;
    onDelete: () => void;
}) {
    const api = getLauncher();
    const [preview, setPreview] = useState<string | null>(null);
    const [armed, setArmed] = useState(false);
    const { slot } = props;

    useEffect(() => {
        let live = true;
        void api.readSavePreview(props.game.gameId, slot.id).then(result => {
            if (live && result.ok) {
                setPreview(result.value);
            }
        }).catch(() => undefined);
        return () => {
            live = false;
        };
    }, [api, props.game.gameId, slot.id, slot.updatedAt]);

    useEffect(() => {
        if (!armed) {
            return;
        }
        const timer = window.setTimeout(() => setArmed(false), 4_000);
        return () => window.clearTimeout(timer);
    }, [armed]);

    const playtime = formatPlaytime(slot.playtimeSeconds);

    return (
        <li className={cn("group flex flex-col rounded-md py-2.5 transition-colors hover:bg-fill-subtle", props.touch ? "gap-2 px-0" : "gap-3 px-3")}>
            <div className="flex min-w-0 items-center gap-3">
                <button
                    type="button"
                    className="nl-focus-ring flex min-w-0 flex-1 items-center gap-3 rounded-md text-left disabled:cursor-not-allowed"
                    disabled={!props.onContinue || armed}
                    onClick={props.onContinue}
                >
                    <span className={cn("relative block aspect-video shrink-0 overflow-hidden rounded-md border border-edge-subtle", props.touch ? "w-24" : "w-32")}>
                        {preview ? (
                            <img src={preview} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover" />
                        ) : (
                            <GameArt game={props.game} variant="cover" className="absolute inset-0 [&_span]:text-2xl" />
                        )}
                    </span>
                    <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-sm text-fg">{saveSlotTitle(slot)}</span>
                            {slot.autoSaveIndex !== null ? <Badge>{t("saves.badge.auto")}</Badge> : null}
                        </span>
                        <span className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-fg-subtle">
                            <span>{formatDate(slot.updatedAt)}</span>
                            {playtime ? <span className="whitespace-nowrap">{playtime}</span> : null}
                        </span>
                        {slot.line ? (
                            <span className="m-0 mt-1 line-clamp-2 text-xs text-fg-muted">
                                {slot.speaker ? <span className="mr-1.5 text-fg">{slot.speaker}</span> : null}
                                {slot.line}
                            </span>
                        ) : null}
                        <span className="mt-1 block text-xs text-fg-subtle">{t("saves.continueAction")}</span>
                    </span>
                </button>
                {armed ? null : (
                    <IconButton
                        size={props.touch ? "lg" : "sm"}
                        className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 touch:opacity-100 hover:text-danger"
                        disabled={props.locked}
                        onClick={() => setArmed(true)}
                        aria-label={t("common.delete")}
                        data-tip={t("common.delete")}
                    >
                        <Trash2 className="h-4 w-4" />
                    </IconButton>
                )}
            </div>
            {armed ? (
                <div className="flex justify-end">
                    <Button
                        size={props.touch ? "md" : "sm"}
                        variant="danger"
                        className={cn("shrink-0", props.touch && "min-h-12")}
                        disabled={props.locked}
                        onClick={props.onDelete}
                    >
                        {t("saves.confirmDelete")}
                    </Button>
                </div>
            ) : null}
        </li>
    );
}
