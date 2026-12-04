import { createContext, useContext } from "react";
import type { LauncherPlatform } from "@narraleaf/player-launcher-protocol";

/**
 * Whether the launcher draws its phone layout: an app bar instead of the sidebar, bottom sheets
 * instead of pointer menus, full pages instead of dialogs. Chosen by the host platform, not the
 * window width, so a narrow desktop window keeps its desktop controls and a tablet keeps touch ones.
 */
export function isTouchPlatform(platform: LauncherPlatform): boolean {
    return platform === "android" || platform === "ios";
}

export const TouchLayoutContext = createContext(false);

export function useTouchLayout(): boolean {
    return useContext(TouchLayoutContext);
}
