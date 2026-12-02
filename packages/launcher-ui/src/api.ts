import type { LauncherApi } from "@narraleaf/player-launcher-protocol";
import { t } from "./i18n";

export function getLauncher(): LauncherApi {
    const api = window.launcher;
    if (!api) {
        throw new Error(t("launcher.errors.unavailable"));
    }
    return api;
}
