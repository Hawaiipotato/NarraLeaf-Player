import type { LibraryGame } from "@narraleaf/player-launcher-protocol";
import { getLauncher } from "../api";
import { t, tn } from "../i18n";
import { formatDate, formatRelative } from "../format";
import { Modal } from "./Modal";

export function GameInfo(props: {
    game: LibraryGame;
    running: boolean;
    notify: (kind: "info" | "success" | "error", message: string) => void;
    onClose: () => void;
}) {
    const api = getLauncher();

    const copyId = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(props.game.gameId);
            props.notify("success", t("common.copied"));
        } catch {
            props.notify("error", t("common.copyFailed"));
        }
    };

    return (
        <Modal
            title={t("info.title")}
            subtitle={props.game.title}
            onClose={props.onClose}
            footer={
                <>
                    <button
                        type="button"
                        className="button"
                        onClick={() => void api.revealGameFolder(props.game.gameId)}
                    >
                        {t("info.openFolder")}
                    </button>
                    <button
                        type="button"
                        className="button primary"
                        onClick={props.onClose}
                    >
                        {t("common.close")}
                    </button>
                </>
            }
        >
            <dl className="info-grid">
                <div>
                    <dt>{t("info.fields.title")}</dt>
                    <dd>{props.game.title}</dd>
                </div>
                <div>
                    <dt>{t("info.fields.author")}</dt>
                    <dd>{props.game.author}</dd>
                </div>
                <div>
                    <dt>{t("info.fields.version")}</dt>
                    <dd>{props.game.version}</dd>
                </div>
                <div>
                    <dt>{t("info.fields.status")}</dt>
                    <dd>{props.running ? t("info.running") : t("info.notRunning")}</dd>
                </div>
                <div>
                    <dt>{t("info.fields.gameId")}</dt>
                    <dd className="info-id">
                        <code>{props.game.gameId}</code>
                        <button type="button" className="text-button" onClick={() => void copyId()}>
                            {t("common.copy")}
                        </button>
                    </dd>
                </div>
                <div>
                    <dt>{t("info.fields.installedAt")}</dt>
                    <dd>{formatDate(props.game.installedAt)}</dd>
                </div>
                <div>
                    <dt>{t("info.fields.lastPlayed")}</dt>
                    <dd>{formatRelative(props.game.lastPlayedAt)}</dd>
                </div>
                <div>
                    <dt>{t("info.fields.launchCount")}</dt>
                    <dd>{tn("info.launches", props.game.launchCount)}</dd>
                </div>
                <div className="info-wide">
                    <dt>{t("info.fields.installDir")}</dt>
                    <dd><code>{props.game.installDir}</code></dd>
                </div>
                <div className="info-wide">
                    <dt>{t("info.fields.saveFile")}</dt>
                    <dd className="info-id">
                        <code>{props.game.saveFilePath}</code>
                        <button
                            type="button"
                            className="text-button"
                            onClick={() => void api.revealSave(props.game.gameId)}
                        >
                            {t("info.reveal")}
                        </button>
                    </dd>
                </div>
            </dl>
        </Modal>
    );
}
