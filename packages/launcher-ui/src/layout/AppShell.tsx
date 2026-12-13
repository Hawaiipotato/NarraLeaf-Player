import type { MouseEvent, ReactNode } from "react";
import { LayoutGrid, Presentation, Settings } from "lucide-react";
import type { LauncherPlatform, LibraryGame } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { cn } from "../ui/cn";
import { GameArt } from "../components/GameArt";

export type LauncherPage = "library" | "booth" | "settings";

export const PRODUCT_MARK_SRC = "./favicon.ico";

/**
 * The window frame, laid out like Studio's launcher (`NavigationLayout`): a 240px sidebar on a
 * `fill-subtle` wash, and on the right a 40px title strip over the page.
 *
 * On macOS the traffic lights sit over the sidebar's top spacer, so that spacer is as tall as the
 * strip and both drag the window. Elsewhere the native controls are a window-controls overlay drawn
 * into the right end of the strip, which carries nothing else. Mobile hosts have no window to drag
 * or controls to draw, so they get no strip.
 *
 * Below the `sm` breakpoint (a phone held upright) the sidebar narrows to a rail of icons.
 */
export function AppShell(props: { platform: LauncherPlatform; sidebar: ReactNode; children: ReactNode }) {
    const mac = props.platform === "macos";
    const mobile = props.platform === "android" || props.platform === "ios";
    return (
        <div className="fixed inset-0 overflow-hidden bg-surface text-fg">
            <div className="grid h-full min-h-0 grid-cols-[56px_minmax(0,1fr)] overflow-hidden sm:grid-cols-[240px_minmax(0,1fr)]">
                <aside className="flex min-h-0 flex-col overflow-hidden border-r border-edge bg-fill-subtle">
                    {mac ? <div className="titlebar-drag h-10 min-h-10 shrink-0 border-b border-edge-subtle" /> : null}
                    <div className="min-h-0 flex-1 overflow-hidden">{props.sidebar}</div>
                </aside>
                <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
                    {mobile ? null : <div className="titlebar-drag h-10 min-h-10 shrink-0 border-b border-edge bg-surface-sunken" />}
                    <main className="min-h-0 min-w-0 flex-1 overflow-hidden">{props.children}</main>
                </div>
            </div>
        </div>
    );
}

export function Sidebar(props: {
    appVersion: string;
    page: LauncherPage;
    onPage: (page: LauncherPage) => void;
    gameCount: number;
    /** Hosts that run showcase sessions get the booth tab; mobile hosts do not. */
    boothEnabled: boolean;
    recent: LibraryGame[];
    running: ReadonlySet<string>;
    onLaunch: (game: LibraryGame) => void;
    onMenu: (game: LibraryGame, event: MouseEvent<HTMLElement>) => void;
    launchHint: (game: LibraryGame) => string;
}) {
    return (
        <div className="flex h-full flex-col gap-3 p-2 sm:p-3">
            <div className="flex items-center justify-center gap-2 py-3 sm:justify-start sm:px-2">
                <img src={PRODUCT_MARK_SRC} className="h-6 w-6" alt="" aria-hidden draggable={false} />
                <div className="hidden flex-col leading-tight sm:flex">
                    <span className="text-sm text-fg">{t("common.appName")}</span>
                    <span className="text-2xs text-fg-muted">v{props.appVersion}</span>
                </div>
            </div>
            <div className="border-t border-edge" />

            <nav className="flex min-h-0 flex-1 flex-col gap-1">
                <NavItem
                    active={props.page === "library"}
                    icon={<LayoutGrid className="h-4 w-4" />}
                    text={t("launcher.nav.library")}
                    meta={props.gameCount > 0 ? String(props.gameCount) : undefined}
                    onClick={() => props.onPage("library")}
                />

                {props.boothEnabled ? (
                    <NavItem
                        active={props.page === "booth"}
                        icon={<Presentation className="h-4 w-4" />}
                        text={t("launcher.nav.booth")}
                        onClick={() => props.onPage("booth")}
                    />
                ) : null}

                {props.recent.length > 0 ? (
                    <div className="mt-3 hidden min-h-0 flex-col sm:flex">
                        <div className="px-3 pb-1 text-2xs text-fg-subtle">{t("launcher.nav.recent")}</div>
                        <div className="nl-scroll-lane flex min-h-0 flex-col gap-0.5 overflow-y-auto">
                            {props.recent.map(game => (
                                <button
                                    key={game.gameId}
                                    type="button"
                                    className="nl-focus-ring group flex w-full cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-fg-muted transition-colors hover:bg-fill hover:text-fg"
                                    onClick={() => props.onLaunch(game)}
                                    onContextMenu={event => {
                                        event.preventDefault();
                                        props.onMenu(game, event);
                                    }}
                                    data-tip={props.launchHint(game)}
                                    data-tip-side="bottom"
                                >
                                    <GameArt game={game} variant="icon" className="h-5 w-5 rounded-sm" />
                                    <span className="min-w-0 flex-1 truncate">{game.title}</span>
                                    {props.running.has(game.gameId) ? (
                                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" aria-label={t("launcher.tile.running")} />
                                    ) : null}
                                </button>
                            ))}
                        </div>
                    </div>
                ) : null}
            </nav>

            <div className="mt-auto">
                <NavItem
                    active={props.page === "settings"}
                    icon={<Settings className="h-4 w-4" />}
                    text={t("launcher.nav.settings")}
                    onClick={() => props.onPage("settings")}
                />
            </div>
        </div>
    );
}

/** A sidebar tab, Studio's launcher `Item`. */
function NavItem(props: { active: boolean; icon: ReactNode; text: string; meta?: string | undefined; onClick: () => void }) {
    return (
        <button
            type="button"
            aria-current={props.active ? "page" : undefined}
            aria-label={props.text}
            className={cn(
                "nl-focus-ring flex w-full cursor-default items-center justify-center gap-2 rounded-md py-3 text-sm transition-colors sm:justify-start sm:px-3 sm:py-2",
                props.active ? "bg-fill text-fg" : "text-fg-muted hover:bg-fill hover:text-fg",
            )}
            onClick={props.onClick}
        >
            <span className="shrink-0">{props.icon}</span>
            <span className="hidden min-w-0 flex-1 truncate text-left sm:inline">{props.text}</span>
            {props.meta ? <span className="hidden shrink-0 text-2xs text-fg-subtle sm:inline">{props.meta}</span> : null}
        </button>
    );
}
