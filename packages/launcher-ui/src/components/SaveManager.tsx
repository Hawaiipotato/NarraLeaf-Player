import { useCallback, useEffect, useState } from "react";
import type { LibraryGame, SaveSlotSummary } from "@narraleaf/player-launcher-protocol";
import { getLauncher } from "../api";
import { t, tn } from "../i18n";
import {
    accentOf,
    formatDate,
    formatPlaytime,
    initialOf,
    saveSlotTitle,
} from "../format";
import { Modal } from "./Modal";

export function SaveManager(props: {
    game: LibraryGame;
    running: boolean;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onClose: () => void;
    onChanged: () => void;
}) {
    const api = getLauncher();
    const [slots, setSlots] = useState<SaveSlotSummary[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);

    const load = useCallback(async (silent = false) => {
        if (!silent) {
            setSlots(null);
        }
        setError(null);
        try {
            const result = await api.listSaves(props.game.gameId);
            if (result.ok) {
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
            setSlots(current => current?.filter(item => item.id !== slot.id) ?? current);
            props.notify("success", t("saves.deleted"));
            props.onChanged();
        }
    };

    const subtitle = slots === null
        ? t("saves.loading")
        : `${props.game.title} · ${tn("saves.count", slots.length)}`;

    return (
        <Modal
            title={t("saves.title")}
            subtitle={subtitle}
            wide
            onClose={props.onClose}
            footer={
                <>
                    <button type="button" className="button ghost" onClick={revealSave}>
                        {t("saves.reveal")}
                    </button>
                    <button
                        type="button"
                        className="button"
                        onClick={() => void load()}
                        disabled={busy !== null}
                    >
                        {t("common.refresh")}
                    </button>
                    <button type="button" className="button primary" onClick={props.onClose}>
                        {t("common.close")}
                    </button>
                </>
            }
        >
            <div className="save-toolbar">
                <button
                    type="button"
                    className="button primary"
                    onClick={() => void importSave()}
                    disabled={props.running || busy !== null}
                >
                    {t("saves.importSaves")}
                </button>
                <button
                    type="button"
                    className="button secondary"
                    onClick={() => void exportSave()}
                    disabled={busy !== null || (slots?.length ?? 0) === 0}
                >
                    {t("saves.exportSaves")}
                </button>
            </div>
            {props.running ? (
                <p className="notice">{t("saves.runningNotice")}</p>
            ) : null}
            {error ? <p className="error-text">{error}</p> : null}
            {slots === null && !error ? <p className="muted">{t("common.loading")}</p> : null}
            {slots !== null && slots.length === 0 ? (
                <div className="save-empty">
                    <p>{t("saves.empty.title")}</p>
                    <span>{t("saves.empty.description")}</span>
                </div>
            ) : null}
            {slots !== null && slots.length > 0 ? (
                <ul className="save-list">
                    {slots.map(slot => (
                        <SaveRow
                            key={slot.id}
                            gameId={props.game.gameId}
                            gameTitle={props.game.title}
                            accent={accentOf(props.game)}
                            slot={slot}
                            locked={props.running}
                            onDelete={() => void deleteSlot(slot)}
                        />
                    ))}
                </ul>
            ) : null}
        </Modal>
    );
}

function SaveRow(props: {
    gameId: string;
    gameTitle: string;
    accent: string;
    slot: SaveSlotSummary;
    locked: boolean;
    onDelete: () => void;
}) {
    const api = getLauncher();
    const [preview, setPreview] = useState<string | null>(null);
    const [armed, setArmed] = useState(false);

    useEffect(() => {
        let live = true;
        void api.readSavePreview(props.gameId, props.slot.id).then(result => {
            if (live && result.ok) {
                setPreview(result.value);
            }
        }).catch(() => undefined);
        return () => {
            live = false;
        };
    }, [api, props.gameId, props.slot.id, props.slot.updatedAt]);

    useEffect(() => {
        if (!armed) {
            return;
        }
        const timer = window.setTimeout(() => setArmed(false), 4_000);
        return () => window.clearTimeout(timer);
    }, [armed]);

    const playtime = formatPlaytime(props.slot.playtimeSeconds);

    return (
        <li className="save-row">
            <div
                className="save-preview"
                style={{ background: `linear-gradient(135deg, ${props.accent}, rgb(11 13 18))` }}
            >
                {preview ? (
                    <img src={preview} alt="" />
                ) : (
                    <span className="save-preview-fallback">{initialOf(props.gameTitle)}</span>
                )}
            </div>
            <div className="save-info">
                <div className="save-title-line">
                    <span className="save-title">{saveSlotTitle(props.slot)}</span>
                </div>
                <div className="save-times">
                    <span>{formatDate(props.slot.updatedAt)}</span>
                    {playtime ? <span>{playtime}</span> : null}
                </div>
                {props.slot.line ? (
                    <p className="save-line">
                        {props.slot.speaker ? <span className="save-speaker">{props.slot.speaker}</span> : null}
                        <span>{props.slot.line}</span>
                    </p>
                ) : null}
            </div>
            <button
                type="button"
                className={armed ? "button danger small" : "button small"}
                disabled={props.locked}
                onClick={() => {
                    if (armed) {
                        props.onDelete();
                    } else {
                        setArmed(true);
                    }
                }}
            >
                {armed ? t("common.confirm") : t("common.delete")}
            </button>
        </li>
    );
}
