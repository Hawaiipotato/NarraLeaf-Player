import type { LibraryGame } from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { MenuSheet } from "../ui/BottomSheet";
import type { MenuEntry } from "../ui/ContextMenu";
import { Badge } from "../ui/controls";
import { cn } from "../ui/cn";
import { GameArt } from "./GameArt";

/**
 * A game's menu in the phone layout, opened by a long press on its tile: who the game is, the three
 * ways to launch it as large buttons side by side (the default one filled, each with a line saying
 * what it does or when the save is from), then the same rows the
 * desktop's pointer menu has.
 */
export function GameSheet(props: {
    game: LibraryGame;
    running: boolean;
    launch: MenuEntry[];
    entries: MenuEntry[];
    onClose: () => void;
}) {
    const { game } = props;
    const header = (
        <>
            <div className="flex items-center gap-3 px-4 pb-3 pt-1">
                <GameArt game={game} variant="icon" className="h-12 w-12 shrink-0 rounded-lg text-xl" />
                <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-start gap-2">
                        <span className="line-clamp-2 min-w-0 break-words text-base font-semibold text-fg">{game.title}</span>
                        {props.running ? <Badge tone="success">{t("launcher.tile.running")}</Badge> : null}
                    </div>
                    <div className="break-words text-sm text-fg-muted">{game.author} · {game.version}</div>
                </div>
            </div>
            <div className="grid grid-cols-3 gap-2 px-4 pb-3">
                {props.launch.map((entry, index) => entry.kind === "item" ? (
                    <button
                        key={`${entry.label}-${index}`}
                        type="button"
                        disabled={entry.disabled}
                        onClick={() => {
                            entry.onSelect();
                            props.onClose();
                        }}
                        className={cn(
                            "nl-focus-ring flex h-full min-w-0 cursor-default flex-col items-center gap-1 rounded-md px-1 py-3 transition",
                            "disabled:opacity-40 [&_svg]:h-5 [&_svg]:w-5",
                            entry.emphasis ? "bg-primary text-on-primary active:brightness-110" : "bg-fill text-fg active:bg-fill-strong",
                        )}
                    >
                        {entry.icon}
                        <span className="line-clamp-2 min-h-9 w-full break-words text-center text-sm font-medium leading-tight">{entry.label}</span>
                        <span className={cn(
                            "line-clamp-2 min-h-8 w-full break-words text-center text-2xs leading-4",
                            entry.hint === undefined && entry.detail === t("saves.fileSlots") && "whitespace-normal",
                            entry.emphasis ? "text-on-primary/80" : "text-fg-muted",
                        )}>
                            {entry.hint ?? entry.detail ?? ""}
                        </span>
                    </button>
                ) : null)}
            </div>
            <div className="border-t border-edge" />
        </>
    );
    return <MenuSheet label={game.title} header={header} entries={props.entries} onClose={props.onClose} />;
}
