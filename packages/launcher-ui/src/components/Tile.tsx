import { t } from "../i18n";
import { accentOf, formatRelative, initialOf, joinClasses, saveCountLabel } from "../format";
import type { CSSProperties, MouseEvent } from "react";
import type { LibraryGame } from "@narraleaf/player-launcher-protocol";

export function Tile(props: {
    game: LibraryGame;
    running: boolean;
    onLaunch: () => void;
    onMenu: (event: MouseEvent<HTMLElement>) => void;
}) {
    const { game, running } = props;
    const accent = accentOf(game);
    const cover = game.iconUrls.wide ?? game.iconUrls.large;
    const emblem = game.iconUrls.tile;
    const style = { "--tile-accent": accent } as CSSProperties;
    const status = running
        ? t("launcher.tile.running")
        : `${formatRelative(game.lastPlayedAt)}${game.saveCount > 0 ? ` · ${saveCountLabel(game.saveCount)}` : ""}`;

    return (
        <button
            type="button"
            className={joinClasses("tile", running && "tile-running")}
            style={style}
            onClick={props.onLaunch}
            onContextMenu={event => {
                event.preventDefault();
                props.onMenu(event);
            }}
            aria-label={`${game.title}，${running ? t("launcher.tile.running") : t("launcher.menu.start")}`}
        >
            <span className="tile-art" aria-hidden="true">
                {cover ? (
                    <img className="tile-cover" src={cover} alt="" draggable={false} />
                ) : (
                    <span className="tile-generated">
                        {emblem ? (
                            <img className="tile-emblem" src={emblem} alt="" draggable={false} />
                        ) : (
                            <span className="tile-initial">{initialOf(game.title)}</span>
                        )}
                        <span className="tile-byline">{game.author}</span>
                    </span>
                )}
                <span className="tile-scrim" />
            </span>
            <span className="tile-footer">
                <span className="tile-title">{game.title}</span>
                <span className="tile-meta">
                    {running ? <><span className="running-dot" />{status}</> : status}
                </span>
            </span>
        </button>
    );
}
