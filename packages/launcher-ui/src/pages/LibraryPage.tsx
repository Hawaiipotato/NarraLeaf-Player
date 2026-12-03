import { useMemo, useState, type MouseEvent } from "react";
import { Plus, Search, X } from "lucide-react";
import type { LibraryGame } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { Tile } from "../components/Tile";
import { Button, Input } from "../ui/controls";
import { cn } from "../ui/cn";

/**
 * The game grid, laid out like Studio's Projects tab: a borderless search field and the page's one
 * primary action in the header row, the collection under it, and a welcome block when it is empty.
 */
export function LibraryPage(props: {
    games: LibraryGame[];
    running: ReadonlySet<string>;
    installing: boolean;
    launchLabel: (game: LibraryGame) => string;
    onImport: () => void;
    onLaunch: (game: LibraryGame) => void;
    onMenu: (game: LibraryGame, event: MouseEvent<HTMLElement>, anchored: boolean) => void;
}) {
    const [query, setQuery] = useState("");
    const needle = query.trim().toLocaleLowerCase();
    const visible = useMemo(
        () => needle === ""
            ? props.games
            : props.games.filter(game =>
                [game.title, game.author, game.gameId].some(value => value.toLocaleLowerCase().includes(needle))),
        [props.games, needle],
    );

    if (props.games.length === 0) {
        return <EmptyLibrary installing={props.installing} onImport={props.onImport} />;
    }

    return (
        <div className="flex h-full w-full flex-col px-6 pb-6 pt-4 text-fg">
            <div className="mb-4 flex items-center gap-2">
                <div className="min-w-0 flex-1">
                    <Input
                        size="sm"
                        value={query}
                        onChange={event => setQuery(event.target.value)}
                        onKeyDown={event => {
                            if (event.key === "Escape" && query !== "") {
                                event.preventDefault();
                                event.stopPropagation();
                                setQuery("");
                            }
                        }}
                        placeholder={t("launcher.search.placeholder")}
                        aria-label={t("launcher.search.placeholder")}
                        leftIcon={<Search className="h-4 w-4" />}
                        rightIcon={query ? <X className="h-4 w-4" /> : undefined}
                        rightIconLabel={t("launcher.search.clear")}
                        onRightIconClick={query ? () => setQuery("") : undefined}
                        // Borderless until focused, as in Studio: a box spanning the header would
                        // compete with the grid for attention.
                        className="border-transparent bg-transparent focus:border-edge-strong"
                    />
                </div>
                <Button size="sm" variant="primary" onClick={props.onImport} disabled={props.installing}>
                    <Plus className="h-3.5 w-3.5" />
                    {props.installing ? t("launcher.importing") : t("launcher.importGame")}
                </Button>
            </div>

            <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 pb-1 pt-1">
                {visible.length === 0 ? (
                    <div className="px-3 py-10 text-center text-sm text-fg-muted">
                        {t("launcher.search.noMatch", { query: query.trim() })}
                    </div>
                ) : (
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
                        {visible.map(game => (
                            <Tile
                                key={game.gameId}
                                game={game}
                                running={props.running.has(game.gameId)}
                                launchLabel={props.launchLabel(game)}
                                onLaunch={() => props.onLaunch(game)}
                                onMenu={(event, anchored) => props.onMenu(game, event, anchored)}
                            />
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

/** Studio's welcome block: a heading, one line, and the action as a large square tile. */
function EmptyLibrary(props: { installing: boolean; onImport: () => void }) {
    return (
        <div className="flex h-full min-h-0 flex-col items-center justify-center gap-8 px-6 pb-10 text-center">
            <div>
                <h1 className="m-0 text-xl font-medium text-fg">{t("launcher.empty.title")}</h1>
                <p className="m-0 mt-2 text-sm text-fg-muted">{t("launcher.empty.description")}</p>
            </div>
            <button
                type="button"
                onClick={props.onImport}
                disabled={props.installing}
                className="group flex w-28 cursor-default flex-col items-center gap-2 text-fg-muted hover:text-fg focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            >
                <span
                    className={cn(
                        "flex h-16 w-16 items-center justify-center rounded-md border border-edge bg-fill",
                        "transition-colors duration-150 group-hover:bg-fill-strong group-focus-visible:border-primary",
                    )}
                >
                    <Plus className="h-6 w-6" />
                </span>
                <span className="text-sm">{props.installing ? t("launcher.importing") : t("launcher.empty.action")}</span>
            </button>
            <p className="m-0 text-xs text-fg-subtle">{t("launcher.empty.dragHint")}</p>
        </div>
    );
}
