import type { MouseEvent } from "react";
import { MoreVertical, Play } from "lucide-react";
import type { LibraryGame } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { formatRelative, saveCountLabel } from "../format";
import { cn } from "../ui/cn";
import { GameArt } from "./GameArt";

/**
 * One game in the library grid.
 *
 * A card in Studio's vocabulary (`rounded-md`, `border-edge`, `fill-subtle`, hover lifts the border
 * and the fill one step): the art on top, and the title and one line of facts underneath on the
 * theme's own surface, so the words are always readable whatever the art looks like.
 *
 * Clicking the card launches the game in its default mode, and hovering says which mode that is.
 * The `⋮` button and a right click open the same menu, as on Studio's project rows.
 */
export function Tile(props: {
    game: LibraryGame;
    running: boolean;
    launchLabel: string;
    onLaunch: () => void;
    onMenu: (event: MouseEvent<HTMLElement>, anchored: boolean) => void;
}) {
    const { game, running } = props;
    const facts = [
        game.author,
        running ? null : formatRelative(game.lastPlayedAt),
        game.saveCount > 0 ? saveCountLabel(game.saveCount) : null,
    ].filter((value): value is string => Boolean(value));

    return (
        <div
            className="group relative"
            onContextMenu={event => {
                event.preventDefault();
                props.onMenu(event, false);
            }}
        >
            <button
                type="button"
                onClick={props.onLaunch}
                className={cn(
                    "nl-focus-ring flex w-full cursor-default flex-col overflow-hidden rounded-md border text-left transition-colors duration-150",
                    running
                        ? "border-success/50 bg-fill-subtle"
                        : "border-edge bg-fill-subtle hover:border-edge-strong hover:bg-fill",
                )}
                aria-label={`${game.title}, ${props.launchLabel}`}
            >
                <span className="relative block aspect-video w-full">
                    <GameArt game={game} variant="cover" className="absolute inset-0" />
                    {/* What a click does, shown on hover over the art. A scrim is media, so it stays dark. */}
                    {!running ? (
                        <span className="absolute inset-0 flex items-center justify-center bg-black/45 opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-on-primary shadow-lg">
                                <Play className="h-3.5 w-3.5 fill-current" aria-hidden />
                                {props.launchLabel}
                            </span>
                        </span>
                    ) : null}
                    {running ? (
                        <span className="absolute left-2 top-2 inline-flex items-center gap-1.5 rounded-md bg-black/60 px-2 py-1 text-2xs font-medium text-white backdrop-blur-sm">
                            {/* On the art, so the dark-theme success value in both themes. */}
                            <span className="h-1.5 w-1.5 rounded-full bg-[rgb(109_176_148)]" aria-hidden />
                            {t("launcher.tile.running")}
                        </span>
                    ) : null}
                </span>
                <span className="block min-w-0 px-3 py-2.5 pr-11">
                    <span className="block truncate text-sm text-fg">{game.title}</span>
                    <span className="mt-0.5 block truncate text-xs text-fg-subtle">{facts.join(" · ")}</span>
                </span>
            </button>
            <button
                type="button"
                onClick={event => {
                    event.stopPropagation();
                    props.onMenu(event, true);
                }}
                className={cn(
                    "absolute bottom-2.5 right-2 cursor-default rounded-md p-1.5 text-fg-muted transition-opacity hover:bg-fill hover:text-fg",
                    "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100",
                    "focus-visible:pointer-events-auto focus-visible:opacity-100",
                )}
                data-tip={t("launcher.tile.moreActions")}
                aria-label={t("launcher.tile.moreActions")}
            >
                <MoreVertical className="h-4 w-4" />
            </button>
        </div>
    );
}
