import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, MoreHorizontal, Pencil, Plus, Search, X } from "lucide-react";
import {
    moveGroup,
    moveTile,
    renameGroup,
    GROUP_NAME_MAX_LENGTH,
    type LayoutGroup,
    type LibraryGame,
    type LibraryLayout,
    type TileDestination,
    type TileSize,
} from "@narraleaf/player-launcher-protocol";
import { t } from "../i18n";
import { Tile, TILE_CELL, TILE_GAP, type DropSide } from "../components/Tile";
import { ContextMenu, type MenuEntry } from "../ui/ContextMenu";
import { Button, Input } from "../ui/controls";
import { cn } from "../ui/cn";

/** The drag payload type. Anything else (files from the desktop) is left to the window's importer. */
const TILE_DRAG_TYPE = "application/x-narraleaf-tile";

type DropTarget =
    | { kind: "tile"; groupId: string; gameId: string; side: DropSide }
    | { kind: "groupEnd"; groupId: string }
    | { kind: "newGroup" };

/**
 * The start grid: tiles in named groups, stacked top to bottom.
 *
 * The header keeps Studio's Projects layout (borderless search, the page's one primary action).
 * Under it each group is a heading and a dense grid of fixed cells, so mixed tile sizes pack without
 * holes. Tiles drag between and within groups; dropping on the zone after the last group starts a
 * new one. Searching flattens the grid to matching tiles and turns rearranging off, since a drop
 * position among filtered tiles would be ambiguous.
 */
export function LibraryPage(props: {
    games: LibraryGame[];
    layout: LibraryLayout;
    running: ReadonlySet<string>;
    installing: boolean;
    /** Whether the host installs packages dropped on the window, so the empty state can say so. */
    dragAndDrop: boolean;
    liveTiles: boolean;
    launchLabel: (game: LibraryGame) => string;
    renamingGroupId: string | null;
    onRenamingGroupChange: (groupId: string | null) => void;
    onImport: () => void;
    onLaunch: (game: LibraryGame) => void;
    onMenu: (game: LibraryGame, event: MouseEvent<HTMLElement>, anchored: boolean) => void;
    onLayoutChange: (layout: LibraryLayout) => void;
}) {
    const [query, setQuery] = useState("");
    const [draggingId, setDraggingId] = useState<string | null>(null);
    const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
    const [groupMenu, setGroupMenu] = useState<{ groupId: string; x: number; y: number } | null>(null);
    const needle = query.trim().toLocaleLowerCase();
    const byId = useMemo(() => new Map(props.games.map(game => [game.gameId, game])), [props.games]);
    const searching = needle !== "";

    const matches = useMemo(() => {
        if (!searching) {
            return [];
        }
        return props.layout.groups
            .flatMap(group => group.tiles)
            .filter(tile => {
                const game = byId.get(tile.gameId);
                return game !== undefined
                    && [game.title, game.author, game.gameId].some(value => value.toLocaleLowerCase().includes(needle));
            });
    }, [props.layout, byId, needle, searching]);

    if (props.games.length === 0) {
        return <EmptyLibrary installing={props.installing} dragAndDrop={props.dragAndDrop} onImport={props.onImport} />;
    }

    const endDrag = (): void => {
        setDraggingId(null);
        setDropTarget(null);
    };

    const isTileDrag = (event: DragEvent): boolean => event.dataTransfer.types.includes(TILE_DRAG_TYPE);

    const commitDrop = (): void => {
        if (!draggingId || !dropTarget) {
            endDrag();
            return;
        }
        let destination: TileDestination | null = null;
        if (dropTarget.kind === "newGroup") {
            destination = { kind: "newGroup", groupIndex: props.layout.groups.length };
        } else if (dropTarget.kind === "groupEnd") {
            const group = props.layout.groups.find(entry => entry.id === dropTarget.groupId);
            destination = group ? { kind: "group", groupId: group.id, index: group.tiles.length } : null;
        } else {
            const group = props.layout.groups.find(entry => entry.id === dropTarget.groupId);
            const index = group?.tiles.findIndex(tile => tile.gameId === dropTarget.gameId) ?? -1;
            destination = group && index >= 0
                ? { kind: "group", groupId: group.id, index: dropTarget.side === "before" ? index : index + 1 }
                : null;
        }
        if (destination) {
            props.onLayoutChange(moveTile(props.layout, draggingId, destination));
        }
        endDrag();
    };

    const renderTile = (gameId: string, size: TileSize, groupId: string | null) => {
        const game = byId.get(gameId);
        if (!game) {
            return null;
        }
        const arrangeable = groupId !== null;
        const dropSide = dropTarget?.kind === "tile" && dropTarget.gameId === gameId && draggingId !== gameId
            ? dropTarget.side
            : null;
        return (
            <Tile
                key={gameId}
                game={game}
                size={size}
                running={props.running.has(gameId)}
                launchLabel={props.launchLabel(game)}
                liveTiles={props.liveTiles}
                draggable={arrangeable}
                dragging={draggingId === gameId}
                dropSide={dropSide}
                onLaunch={() => props.onLaunch(game)}
                onMenu={(event, anchored) => {
                    // A touch long-press starts a drag and opens the context menu together, and the
                    // drag never ends; a menu and a drag are never meant to be live at once.
                    endDrag();
                    props.onMenu(game, event, anchored);
                }}
                {...(arrangeable ? {
                    onDragStart: (event: DragEvent<HTMLDivElement>) => {
                        event.dataTransfer.setData(TILE_DRAG_TYPE, gameId);
                        event.dataTransfer.effectAllowed = "move";
                        setDraggingId(gameId);
                    },
                    onDragOver: (event: DragEvent<HTMLDivElement>, side: DropSide) => {
                        if (!isTileDrag(event)) {
                            return;
                        }
                        event.preventDefault();
                        event.stopPropagation();
                        event.dataTransfer.dropEffect = "move";
                        if (dropTarget?.kind !== "tile" || dropTarget.gameId !== gameId || dropTarget.side !== side) {
                            setDropTarget({ kind: "tile", groupId, gameId, side });
                        }
                    },
                    onDragEnd: endDrag,
                } : {})}
            />
        );
    };

    const groupMenuGroup = groupMenu ? props.layout.groups.find(group => group.id === groupMenu.groupId) : undefined;
    const groupMenuIndex = groupMenuGroup ? props.layout.groups.indexOf(groupMenuGroup) : -1;

    return (
        <div className="flex h-full w-full flex-col px-6 pb-6 pt-4 text-fg">
            <div className="mb-3 flex items-center gap-2">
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
                {searching ? (
                    matches.length === 0 ? (
                        <div className="px-3 py-10 text-center text-sm text-fg-muted">
                            {t("launcher.search.noMatch", { query: query.trim() })}
                        </div>
                    ) : (
                        <TileGrid>{matches.map(tile => renderTile(tile.gameId, tile.size, null))}</TileGrid>
                    )
                ) : (
                    <div className="flex flex-col gap-5">
                        {props.layout.groups.map(group => (
                            <section key={group.id} aria-label={group.name || t("launcher.group.unnamed")}>
                                <GroupHeading
                                    group={group}
                                    soleGroup={props.layout.groups.length === 1}
                                    editing={props.renamingGroupId === group.id}
                                    onEdit={() => props.onRenamingGroupChange(group.id)}
                                    onCommit={name => {
                                        props.onRenamingGroupChange(null);
                                        if (name !== group.name) {
                                            props.onLayoutChange(renameGroup(props.layout, group.id, name));
                                        }
                                    }}
                                    onCancel={() => props.onRenamingGroupChange(null)}
                                    onMenu={event => {
                                        const rect = event.currentTarget.getBoundingClientRect();
                                        setGroupMenu({ groupId: group.id, x: rect.left, y: rect.bottom + 4 });
                                    }}
                                />
                                <TileGrid
                                    onDragOver={event => {
                                        if (!draggingId || !isTileDrag(event)) {
                                            return;
                                        }
                                        event.preventDefault();
                                        event.dataTransfer.dropEffect = "move";
                                        if (dropTarget?.kind !== "groupEnd" || dropTarget.groupId !== group.id) {
                                            setDropTarget({ kind: "groupEnd", groupId: group.id });
                                        }
                                    }}
                                    onDrop={event => {
                                        if (isTileDrag(event)) {
                                            event.preventDefault();
                                            commitDrop();
                                        }
                                    }}
                                    trailingDrop={dropTarget?.kind === "groupEnd" && dropTarget.groupId === group.id}
                                >
                                    {group.tiles.map(tile => renderTile(tile.gameId, tile.size, group.id))}
                                </TileGrid>
                            </section>
                        ))}
                        {draggingId ? (
                            <div
                                className={cn(
                                    "flex h-24 items-center justify-center rounded-md border border-dashed text-sm transition-colors duration-150",
                                    dropTarget?.kind === "newGroup"
                                        ? "border-primary bg-fill text-fg"
                                        : "border-edge-strong text-fg-muted",
                                )}
                                onDragOver={event => {
                                    if (!isTileDrag(event)) {
                                        return;
                                    }
                                    event.preventDefault();
                                    event.dataTransfer.dropEffect = "move";
                                    if (dropTarget?.kind !== "newGroup") {
                                        setDropTarget({ kind: "newGroup" });
                                    }
                                }}
                                onDrop={event => {
                                    if (isTileDrag(event)) {
                                        event.preventDefault();
                                        commitDrop();
                                    }
                                }}
                            >
                                {t("launcher.group.dropNew")}
                            </div>
                        ) : null}
                    </div>
                )}
            </div>

            {groupMenu && groupMenuGroup ? (
                <ContextMenu
                    x={groupMenu.x}
                    y={groupMenu.y}
                    onClose={() => setGroupMenu(null)}
                    entries={[
                        {
                            kind: "item",
                            label: t("launcher.group.rename"),
                            icon: <Pencil className="h-4 w-4" />,
                            onSelect: () => props.onRenamingGroupChange(groupMenuGroup.id),
                        },
                        { kind: "separator" },
                        {
                            kind: "item",
                            label: t("launcher.group.moveUp"),
                            icon: <ArrowUp className="h-4 w-4" />,
                            disabled: groupMenuIndex <= 0,
                            onSelect: () => props.onLayoutChange(moveGroup(props.layout, groupMenuGroup.id, groupMenuIndex - 1)),
                        },
                        {
                            kind: "item",
                            label: t("launcher.group.moveDown"),
                            icon: <ArrowDown className="h-4 w-4" />,
                            disabled: groupMenuIndex >= props.layout.groups.length - 1,
                            onSelect: () => props.onLayoutChange(moveGroup(props.layout, groupMenuGroup.id, groupMenuIndex + 1)),
                        },
                    ] satisfies MenuEntry[]}
                />
            ) : null}
        </div>
    );
}

/**
 * Fixed square cells packed densely, so a small tile fills the hole a wide one leaves. The grid is
 * the drop target for "end of this group"; tiles stop that event when the pointer is over them.
 */
function TileGrid(props: {
    children: ReactNode;
    onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
    onDrop?: (event: DragEvent<HTMLDivElement>) => void;
    trailingDrop?: boolean;
}) {
    return (
        <div
            className={cn("grid rounded-md transition-colors duration-150", props.trailingDrop && "bg-fill-subtle")}
            style={{
                gridTemplateColumns: `repeat(auto-fill, ${TILE_CELL}px)`,
                gridAutoRows: `${TILE_CELL}px`,
                gridAutoFlow: "row dense",
                gap: TILE_GAP,
            }}
            onDragOver={props.onDragOver}
            onDrop={props.onDrop}
        >
            {props.children}
        </div>
    );
}

/**
 * A group's name, renamed in place. An unnamed group shows its placeholder only on hover when it is
 * the only group, so a library nobody has organized looks like one plain grid.
 */
function GroupHeading(props: {
    group: LayoutGroup;
    soleGroup: boolean;
    editing: boolean;
    onEdit: () => void;
    onCommit: (name: string) => void;
    onCancel: () => void;
    onMenu: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
    const [draft, setDraft] = useState(props.group.name);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const named = props.group.name !== "";

    useEffect(() => {
        if (props.editing) {
            setDraft(props.group.name);
            requestAnimationFrame(() => {
                inputRef.current?.focus();
                inputRef.current?.select();
            });
        }
    }, [props.editing, props.group.name]);

    if (props.editing) {
        return (
            <div className="mb-2 flex h-7 max-w-xs items-center">
                <Input
                    ref={inputRef}
                    size="sm"
                    value={draft}
                    maxLength={GROUP_NAME_MAX_LENGTH}
                    placeholder={t("launcher.group.namePlaceholder")}
                    aria-label={t("launcher.group.namePlaceholder")}
                    onChange={event => setDraft(event.target.value)}
                    onBlur={() => props.onCommit(draft)}
                    onKeyDown={event => {
                        if (event.key === "Enter") {
                            event.preventDefault();
                            props.onCommit(draft);
                        } else if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            props.onCancel();
                        }
                    }}
                />
            </div>
        );
    }

    return (
        <div className="group/heading mb-2 flex h-7 items-center gap-1">
            <button
                type="button"
                onClick={props.onEdit}
                className={cn(
                    "min-w-0 cursor-default truncate rounded-md px-1 py-0.5 text-left text-sm transition-colors hover:bg-fill",
                    named ? "text-fg-muted hover:text-fg" : "text-fg-subtle",
                    !named && props.soleGroup && "opacity-0 focus-visible:opacity-100 group-hover/heading:opacity-100 touch:opacity-100",
                )}
                data-tip={t("launcher.group.rename")}
            >
                {named ? props.group.name : t("launcher.group.unnamed")}
            </button>
            <button
                type="button"
                onClick={props.onMenu}
                className="cursor-default rounded-md p-1 text-fg-subtle opacity-0 transition-opacity hover:bg-fill hover:text-fg focus-visible:opacity-100 group-hover/heading:opacity-100 touch:opacity-100"
                aria-label={t("launcher.group.actions")}
                data-tip={t("launcher.group.actions")}
            >
                <MoreHorizontal className="h-4 w-4" />
            </button>
        </div>
    );
}

/** Studio's welcome block: a heading, one line, and the action as a large square tile. */
function EmptyLibrary(props: { installing: boolean; dragAndDrop: boolean; onImport: () => void }) {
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
            {props.dragAndDrop ? <p className="m-0 text-xs text-fg-subtle">{t("launcher.empty.dragHint")}</p> : null}
        </div>
    );
}
