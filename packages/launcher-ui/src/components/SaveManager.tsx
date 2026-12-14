import { useCallback, useEffect, useState } from "react";
import { Download, FolderOpen, Loader2, RefreshCw, Trash2, Upload } from "lucide-react";
import type { LibraryGame, SaveEvidence, SaveFileState, SaveSlotSummary } from "@narraleaf/player-launcher-protocol";
import { getLauncher } from "../api";
import { t, tn } from "../i18n";
import { formatDate, formatPlaytime, saveSlotTitle } from "../format";
import { Modal } from "../ui/Modal";
import { Badge, Button, IconButton, dialogFooterButtonClass } from "../ui/controls";
import { cn } from "../ui/cn";
import { GameArt } from "./GameArt";
import { AppBarButton } from "../layout/MobileShell";
import { useTouchLayout } from "../layout/touch";

export function SaveManager(props: {
    game: LibraryGame;
    running: boolean;
    /** False on hosts without a file manager to reveal the save file in. */
    canReveal: boolean;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onClose: () => void;
    onChanged: () => void;
}) {
    const api = getLauncher();
    const touch = useTouchLayout();
    const [slots, setSlots] = useState<SaveSlotSummary[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [fileState, setFileState] = useState<SaveFileState | null>(null);
    const [evidence, setEvidence] = useState<SaveEvidence>();
    const canExport = !error && (fileState === "empty" || fileState === "persistence" || fileState === "slots");
    const [busy, setBusy] = useState<"import" | "export" | null>(null);

    const load = useCallback(async (silent = false) => {
        if (!silent) {
            setSlots(null);
            setFileState(null);
        }
        try {
            const result = await api.listSaves(props.game.gameId);
            if (result.ok) {
                setError(null);
                setFileState(result.fileState);
                setEvidence(result.evidence);
                setSlots(result.value);
            } else {
                setError(result.error.message);
            }
        } catch {
            setError(t("errors.saveReadFailed"));
        }
    }, [api, props.game.gameId]);

    useEffect(() => {
        void load();
    }, [load]);

    useEffect(() => {
        if (!props.running) {
            return;
        }
        const timer = window.setInterval(() => void load(true), 3_000);
        return () => window.clearInterval(timer);
    }, [props.running, load]);

    const exportSave = async (): Promise<void> => {
        setBusy("export");
        try {
            const result = await api.exportSave(props.game.gameId);
            if (!result.ok) {
                props.notify("error", result.error.message);
            } else if (result.value) {
                props.notify("success", t("saves.exported"));
            }
        } finally {
            setBusy(null);
        }
    };

    const importSave = async (): Promise<void> => {
        setBusy("import");
        try {
            const result = await api.importSave(props.game.gameId);
            if (!result.ok) {
                props.notify("error", result.error.message);
            } else if (result.value) {
                props.notify("success", tn("saves.imported", result.value.slotCount));
                await load(true);
                props.onChanged();
            }
        } finally {
            setBusy(null);
        }
    };

    const revealSave = async (): Promise<void> => {
        const result = await api.revealSave(props.game.gameId);
        if (!result.ok) {
            props.notify("error", result.error.message);
        }
    };

    const deleteSlot = async (slot: SaveSlotSummary): Promise<void> => {
        const result = await api.deleteSave(props.game.gameId, slot.id);
        if (!result.ok) {
            props.notify("error", result.error.message);
            return;
        }
        if (result.value.deleted) {
            await load(true);
            props.notify("success", t("saves.deleted"));
            props.onChanged();
        }
    };

    return (
        <Modal
            title={t("saves.title")}
            size="xl"
            onClose={props.onClose}
            actions={
                <>
                    <AppBarButton onClick={() => void load()} disabled={busy !== null} aria-label={t("common.refresh")}>
                        <RefreshCw className="h-5 w-5" />
                    </AppBarButton>
                    <AppBarButton
                        onClick={() => void exportSave()}
                        disabled={busy !== null || !canExport}
                        aria-label={t("saves.exportSaves")}
                    >
                        {busy === "export" ? <Loader2 className="h-5 w-5 animate-spin" /> : <Upload className="h-5 w-5" />}
                    </AppBarButton>
                    <AppBarButton onClick={() => void importSave()} disabled={props.running || busy !== null} aria-label={t("saves.importSaves")}>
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
                                    : fileState === "incomplete" ? t("saves.checkRequired") : tn("saves.count", slots.length)}
                        </div>
                    </div>
                </div>
                <div className={cn("ml-auto items-center gap-2", touch ? "hidden" : "flex")}>
                    <IconButton
                        size="sm"
                        onClick={() => void load()}
                        disabled={busy !== null}
                        aria-label={t("common.refresh")}
                        data-tip={t("common.refresh")}
                    >
                        <RefreshCw className="h-4 w-4" />
                    </IconButton>
                    <Button size="sm" onClick={() => void exportSave()} disabled={busy !== null || !canExport}>
                        <Upload className="h-3.5 w-3.5" />
                        {t("saves.exportSaves")}
                    </Button>
                    <Button size="sm" onClick={() => void importSave()} disabled={props.running || busy !== null}>
                        <Download className="h-3.5 w-3.5" />
                        {t("saves.importSaves")}
                    </Button>
                </div>
            </div>

            {props.running ? (
                <div className="mb-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                    {t("saves.runningNotice")}
                </div>
            ) : null}
            {error ? (
                <div className="nl-selectable-text mb-3 rounded-md border border-danger/20 bg-danger/10 px-3 py-2 text-sm text-danger">
                    {error}
                </div>
            ) : null}

            {slots === null && !error ? (
                <div className="flex items-center justify-center gap-2 py-10 text-sm text-fg-muted">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("common.loading")}
                </div>
            ) : null}

            {!error && fileState === "incomplete" ? (
                <div role="alert" className="text-sm text-danger">
                    {t("saves.incomplete")}
                    {evidence && <SaveDetails evidence={evidence} />}
                </div>
            ) : null}

            {!error && fileState !== "incomplete" && slots !== null && slots.length === 0 ? (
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
                            locked={props.running || !!error || fileState === "incomplete"}
                            touch={touch}
                            onDelete={() => void deleteSlot(slot)}
                        />
                    ))}
                </ul>
            ) : null}
        </Modal>
    );
}

function SaveRow(props: { game: LibraryGame; slot: SaveSlotSummary; locked: boolean; touch: boolean; onDelete: () => void }) {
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
        <li className={cn("group flex items-center gap-3 rounded-md py-2.5 transition-colors hover:bg-fill-subtle", props.touch ? "px-0" : "px-3")}>
            <span className={cn("relative block aspect-video shrink-0 overflow-hidden rounded-md border border-edge-subtle", props.touch ? "w-24" : "w-32")}>
                {preview ? (
                    <img src={preview} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover" />
                ) : (
                    <GameArt game={props.game} variant="cover" className="absolute inset-0 [&_span]:text-2xl" />
                )}
            </span>
            <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm text-fg">{saveSlotTitle(slot)}</span>
                    {slot.autoSaveIndex !== null ? <Badge>{t("saves.badge.auto")}</Badge> : null}
                </div>
                <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-fg-subtle">
                    <span>{formatDate(slot.updatedAt)}</span>
                    {playtime ? <span className="whitespace-nowrap">{playtime}</span> : null}
                </div>
                {slot.line ? (
                    <p className="m-0 mt-1 line-clamp-2 text-xs text-fg-muted">
                        {slot.speaker ? <span className="mr-1.5 text-fg">{slot.speaker}</span> : null}
                        {slot.line}
                    </p>
                ) : null}
            </div>
            {armed ? (
                <Button
                    size={props.touch ? "md" : "sm"}
                    variant="danger"
                    className={cn("shrink-0", props.touch && "min-h-11")}
                    disabled={props.locked}
                    onClick={props.onDelete}
                >
                    {t("saves.confirmDelete")}
                </Button>
            ) : (
                <IconButton
                    size={props.touch ? "lg" : "sm"}
                    className={cn(
                        "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 touch:opacity-100 hover:text-danger",
                        // The touch layout asks for a 44px target; the desktop keeps its 28px square.
                        props.touch && "h-11 w-11",
                    )}
                    disabled={props.locked}
                    onClick={() => setArmed(true)}
                    aria-label={t("common.delete")}
                    data-tip={t("common.delete")}
                >
                    <Trash2 className="h-4 w-4" />
                </IconButton>
            )}
        </li>
    );
}

function SaveDetails({ evidence }: { evidence: SaveEvidence }) {
    const { issues, readable, payloadOnly, damaged, captureIssues, validPersistence, invalidPersistence } = evidence;
    return <div>
        {issues.includes("identity") && <p>{t("saves.ownerUnknown")}</p>}
        {issues.includes("version") && <p>{t("errors.saveVersion")}</p>}
        <p>{t(evidence.slotsComplete ? "saves.slotResults" : "saves.partialSlots", { readable, payloadOnly, damaged })}</p>
        {captureIssues > 0 && <p>{t("saves.captureIssues", { captureIssues })}</p>}
        <p>{t(evidence.persistenceComplete ? "saves.keyResults" : "saves.partialKeys", { validPersistence, invalidPersistence })}</p>
    </div>;
}
