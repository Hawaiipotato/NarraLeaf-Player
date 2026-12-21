import { useEffect, useState, type DragEvent, type MouseEvent } from "react";
import { AlertTriangle, MoreVertical } from "lucide-react";
import { TILE_SPAN, type LibraryGame, type TileSize } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { accentOf, formatRelative, saveCountLabel } from "../format";
import { useTouchLayout } from "../layout/touch";
import { cn } from "../ui/cn";
import { GameArt } from "./GameArt";

/** One grid cell's edge in pixels; a medium tile is two cells and the gap between them. */
export const TILE_CELL = 60;
export const TILE_GAP = 8;

/** How long each face stays up before the tile turns over, and the slide between them. */
const ART_FACE_MS = 7_000;
const LIVE_FACE_MS = 4_500;
const FIRST_TURN_MIN_MS = 2_500;

export type DropSide = "before" | "after";

/**
 * One game on the start grid, Metro style.
 *
 * The tile is media, not chrome: the art fills it and the name sits on a dark scrim at the bottom,
 * the same exception the old cards made for their cover art, so the colours do not follow the theme.
 * Four sizes span 1×1, 2×2, 4×2 and 4×4 cells. A small tile is the icon alone and leaves the name to
 * the tooltip; on touch layouts, where there is no hover, it draws one truncated line on a bottom
 * scrim instead.
 *
 * Medium and larger tiles with something to tell turn over now and then (a live tile) to show when
 * the game was last played and the line on screen in the newest save. Hover holds the current
 * face so a reader is not interrupted; reduced motion and the setting keep the art face.
 *
 * A click launches in the default mode; a right click, a long press or the `⋮` button opens the menu. The tile
 * is a drag source when the grid allows rearranging, and draws a drop bar on the side it reports.
 */
export function Tile(props: {
    game: LibraryGame;
    size: TileSize;
    running: boolean;
    launchLabel: string;
    review: string | undefined;
    liveTiles: boolean;
    draggable: boolean;
    /**
     * The `⋮` button in the corner. Desktop small tiles leave it to hover/right-click; touch
     * layouts always show a 48px target, including on small tiles, because there is no hover.
     */
    menuButton?: boolean;
    dragging: boolean;
    dropSide: DropSide | null;
    onLaunch: () => void;
    onMenu: (event: MouseEvent<HTMLElement>, anchored: boolean) => void;
    onDragStart?: (event: DragEvent<HTMLDivElement>) => void;
    onDragOver?: (event: DragEvent<HTMLDivElement>, side: DropSide) => void;
    onDragEnd?: () => void;
}) {
    const { game, size, running } = props;
    const touch = useTouchLayout();
    const span = TILE_SPAN[size];
    const small = size === "small";
    const hasLiveContent = game.latestLine !== null || game.lastPlayedAt !== null;
    const live = useLiveFace(props.liveTiles && !small && hasLiveContent && !props.dragging, game.gameId);

    return (
        <div
            className={cn("group relative", props.dragging && "opacity-40")}
            style={{ gridColumn: `span ${span.columns}`, gridRow: `span ${span.rows}` }}
            draggable={props.draggable}
            onDragStart={props.onDragStart}
            onDragOver={props.onDragOver ? event => {
                const rect = event.currentTarget.getBoundingClientRect();
                props.onDragOver?.(event, event.clientX < rect.left + rect.width / 2 ? "before" : "after");
            } : undefined}
            onDragEnd={props.onDragEnd}
            onMouseEnter={live.hold}
            onMouseLeave={live.release}
            onContextMenu={event => {
                event.preventDefault();
                props.onMenu(event, false);
            }}
        >
            <button
                type="button"
                onClick={props.onLaunch}
                className={cn(
                    "nl-focus-ring relative block h-full w-full cursor-default overflow-hidden rounded-md border text-left",
                    "transition-[border-color,transform] duration-150 active:scale-[0.97]",
                    running ? "border-success/60" : "border-edge hover:border-edge-strong",
                )}
                aria-label={[game.title, props.launchLabel, props.review].filter(Boolean).join(", ")}
                data-tip={small ? `${game.title} · ${props.launchLabel}` : props.launchLabel}
                data-tip-side="bottom"
            >
                <span
                    className="absolute inset-0 transition-transform duration-[600ms] ease-[cubic-bezier(0.2,0.8,0.2,1)]"
                    style={{ transform: live.showing ? "translateY(-100%)" : undefined }}
                >
                    <span className="absolute inset-0">
                        <ArtFace game={game} size={size} touch={touch} />
                    </span>
                    {live.enabled ? (
                        <span className="absolute inset-x-0 top-full h-full" aria-hidden={!live.showing}>
                            <LiveFace game={game} size={size} running={running} />
                        </span>
                    ) : null}
                </span>
                {/* A hover wash over whichever face is up. Media, so it stays white on any theme. */}
                <span className="pointer-events-none absolute inset-0 bg-white/0 transition-colors duration-150 group-hover:bg-white/[0.06]" />
                {props.review && (
                    <span className={cn("absolute left-1 rounded-sm bg-surface-raised p-1 text-warning", running && !small ? "top-8" : "top-1")}
                        data-tip={props.review}>
                        <AlertTriangle className="h-4 w-4" />
                    </span>
                )}
                {running ? <RunningBadge small={small} /> : null}
                {game.saveHealth === "corrupt" ? (
                    <span
                        role="status"
                        className="absolute bottom-1.5 left-1.5 rounded-md bg-danger-solid px-1.5 py-0.5 text-2xs font-medium text-on-danger"
                    >
                        {t("launcher.tile.saveCorrupt")}
                    </span>
                ) : null}
            </button>

            {props.menuButton !== false && (!small || touch) ? (
                <button
                    type="button"
                    onClick={event => {
                        event.stopPropagation();
                        props.onMenu(event, true);
                    }}
                    className={cn(
                        "nl-focus-ring absolute z-10 grid h-12 w-12 cursor-default place-items-center rounded-md text-white transition-opacity",
                        touch
                            ? "right-0 top-0 opacity-100"
                            : "right-1.5 top-1.5 h-6 w-6 bg-black/40 backdrop-blur-sm hover:bg-black/60 hover:text-white pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100",
                    )}
                    data-tip={t("launcher.tile.moreActions")}
                    aria-label={t("launcher.tile.moreActions")}
                >
                    <span className={cn("grid place-items-center", touch && "h-8 w-8 rounded-full bg-black/45 backdrop-blur-sm")}>
                        <MoreVertical className={touch ? "h-4 w-4" : "h-3.5 w-3.5"} />
                    </span>
                </button>
            ) : null}

            {props.dropSide ? (
                <span
                    aria-hidden
                    className={cn(
                        "pointer-events-none absolute inset-y-1 w-0.5 rounded-full bg-primary",
                        props.dropSide === "before" ? "-left-[5px]" : "-right-[5px]",
                    )}
                />
            ) : null}
        </div>
    );
}

function ArtFace(props: { game: LibraryGame; size: TileSize; touch: boolean }) {
    const { game, size } = props;
    if (size === "small") {
        return (
            <>
                <GameArt game={game} variant="icon" className="h-full w-full text-[2.5rem]" />
                {props.touch ? <TileName title={game.title} size={size} /> : null}
            </>
        );
    }
    return (
        <>
            <GameArt
                game={game}
                variant="cover"
                prefer={size === "wide" ? "wide" : "large"}
                initialClassName={size === "large" ? "text-7xl" : size === "medium" ? "text-4xl" : undefined}
                className="absolute inset-0"
            />
            <TileName title={game.title} size={size} />
        </>
    );
}

/**
 * The back of a live tile: when, and what was last on screen. While the game runs the badge takes
 * the top row, and "last played" would only repeat it, so the line starts below the badge instead.
 */
function LiveFace(props: { game: LibraryGame; size: TileSize; running: boolean }) {
    const { game, size, running } = props;
    const accent = accentOf(game);
    const large = size === "large";
    return (
        <span
            className={cn("absolute inset-0 flex flex-col p-2.5 text-white", running && "pt-8")}
            style={{
                background: [
                    `radial-gradient(120% 100% at 100% 0%, color-mix(in srgb, ${accent} 55%, transparent), transparent 60%)`,
                    `linear-gradient(160deg, color-mix(in srgb, ${accent} 40%, #0b0d12), #0b0d12 90%)`,
                ].join(", "),
            }}
        >
            {game.lastPlayedAt && !running ? (
                <span className="block truncate text-2xs text-white/65">
                    {t("launcher.tile.lastPlayed", { time: formatRelative(game.lastPlayedAt) })}
                </span>
            ) : null}
            <span className="mt-1 min-h-0 flex-1 overflow-hidden">
                {game.latestLine ? (
                    <>
                        {game.latestSpeaker ? (
                            <span className={cn("block truncate text-white/65", large ? "text-xs" : "text-2xs")}>
                                {game.latestSpeaker}
                            </span>
                        ) : null}
                        <span
                            className={cn(
                                "block break-words text-white/90",
                                large ? "line-clamp-[8] text-sm leading-relaxed" : "line-clamp-3 text-xs leading-snug",
                            )}
                        >
                            {game.latestLine}
                        </span>
                    </>
                ) : game.saveCount > 0 ? (
                    <span className="block text-xs text-white/80">{saveCountLabel(game.saveCount)}</span>
                ) : null}
            </span>
            <span className={cn("block truncate text-white", large ? "text-sm" : "text-xs")}>{game.title}</span>
        </span>
    );
}

function TileName(props: { title: string; size: TileSize }) {
    const small = props.size === "small";
    return (
        <span
            className={cn(
                "absolute inset-x-0 bottom-0 block truncate bg-gradient-to-t to-transparent text-white",
                small
                    ? "from-black/85 via-black/50 px-1.5 pb-1 pt-4 text-2xs"
                    : "from-black/75 via-black/35 px-2.5 pb-2 pt-6",
                props.size === "large" ? "text-sm" : small ? null : "text-xs",
            )}
        >
            {props.title}
        </span>
    );
}

function RunningBadge(props: { small: boolean }) {
    // On the art, so the dark-theme success value in both themes.
    if (props.small) {
        return (
            <span
                role="status"
                className="absolute right-1 top-1 h-2 w-2 rounded-full bg-[rgb(109_176_148)] ring-2 ring-black/50"
            >
                <span className="sr-only">{t("launcher.tile.running")}</span>
            </span>
        );
    }
    return (
        <span className="absolute left-1.5 top-1.5 inline-flex items-center gap-1.5 rounded-md bg-black/60 px-1.5 py-0.5 text-2xs font-medium text-white backdrop-blur-sm">
            <span className="h-1.5 w-1.5 rounded-full bg-[rgb(109_176_148)]" aria-hidden />
            {t("launcher.tile.running")}
        </span>
    );
}

/**
 * Turns a tile over on its own clock. Each game gets a fixed offset from its id so a grid of tiles
 * does not flip in unison, and hovering holds whichever face is up.
 */
function useLiveFace(wanted: boolean, seed: string): {
    enabled: boolean;
    showing: boolean;
    hold: () => void;
    release: () => void;
} {
    const [reducedMotion] = useState(() =>
        typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    const enabled = wanted && !reducedMotion;
    const [showing, setShowing] = useState(false);
    const [held, setHeld] = useState(false);
    const [turns, setTurns] = useState(0);

    useEffect(() => {
        if (!enabled) {
            setShowing(false);
            return;
        }
        if (held) {
            return;
        }
        const delay = turns === 0
            ? FIRST_TURN_MIN_MS + (hashString(seed) % ART_FACE_MS)
            : showing ? LIVE_FACE_MS : ART_FACE_MS;
        const timer = window.setTimeout(() => {
            setShowing(current => !current);
            setTurns(count => count + 1);
        }, delay);
        return () => window.clearTimeout(timer);
    }, [enabled, held, showing, turns, seed]);

    return {
        enabled,
        showing: enabled && showing,
        hold: () => setHeld(true),
        release: () => setHeld(false),
    };
}

function hashString(value: string): number {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}
