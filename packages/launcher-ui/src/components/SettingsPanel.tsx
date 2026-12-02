import type { LauncherSettings, LauncherSnapshot } from "@narraleaf/player-launcher-protocol";
import { getLauncher } from "../api";
import { t } from "../i18n";
import { Modal } from "./Modal";

export function SettingsPanel(props: {
    snapshot: LauncherSnapshot;
    onUpdate: (patch: Partial<LauncherSettings>) => Promise<void>;
    onClose: () => void;
    notify: (kind: "info" | "success" | "error", message: string) => void;
}) {
    const settings = props.snapshot.settings;

    return (
        <Modal
            title={t("settings.title")}
            subtitle={t("settings.subtitle")}
            onClose={props.onClose}
            footer={
                <button type="button" className="button primary" onClick={props.onClose}>
                    {t("common.done")}
                </button>
            }
        >
            <section className="setting-group">
                <h3>{t("settings.defaultLaunchMode")}</h3>
                <p className="setting-help">{t("settings.defaultLaunchModeHelp")}</p>
                <select
                    className="select"
                    value={settings.defaultLaunchMode}
                    aria-label={t("settings.defaultLaunchMode")}
                    onChange={event => {
                        const mode = event.target.value === "quickStart" ? "quickStart" : "start";
                        void props.onUpdate({ defaultLaunchMode: mode });
                    }}
                >
                    <option value="start">{t("launcher.menu.startMode")}</option>
                    <option value="quickStart">{t("launcher.menu.quickStartMode")}</option>
                </select>
            </section>

            <section className="setting-group">
                <h3>{t("settings.appearance")}</h3>
                <select
                    className="select"
                    value={settings.theme}
                    aria-label={t("settings.appearance")}
                    onChange={event => {
                        const theme = event.target.value;
                        if (theme === "light" || theme === "dark" || theme === "system") {
                            void props.onUpdate({ theme });
                        }
                    }}
                >
                    <option value="system">{t("settings.theme.system")}</option>
                    <option value="light">{t("settings.theme.light")}</option>
                    <option value="dark">{t("settings.theme.dark")}</option>
                </select>
            </section>

            <section className="setting-group">
                <h3>{t("settings.dataLocation")}</h3>
                <p className="setting-help">
                    {t("settings.dataLocationHelp")}
                    {props.snapshot.portable ? ` ${t("settings.portableNote")}` : ""}
                </p>
                <div className="path-box">
                    <code>{props.snapshot.dataDir}</code>
                    <button
                        type="button"
                        className="button small"
                        onClick={async () => {
                            const result = await getLauncher().revealDataFolder();
                            if (!result.ok) {
                                props.notify("error", result.error.message);
                            }
                        }}
                    >
                        {t("common.open")}
                    </button>
                </div>
            </section>

            <section className="setting-group about">
                <span>{t("common.appName")} {props.snapshot.appVersion}</span>
                <span>
                    {props.snapshot.platform === "windows"
                        ? "Windows"
                        : props.snapshot.platform === "macos"
                            ? "macOS"
                            : "Linux"}
                </span>
            </section>
        </Modal>
    );
}
