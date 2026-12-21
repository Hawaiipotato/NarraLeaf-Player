import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Loader2, MoreHorizontal, Pencil, Plus, Search, Settings, X } from "lucide-react";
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
import { MenuSheet } from "../ui/BottomSheet";
import { useBackLayer } from "../ui/backStack";
import { Button, Input, TEXT } from "../ui/controls";
import { cn } from "../ui/cn";
import { PRODUCT_MARK_SRC } from "../layout/AppShell";
import { AppBar, AppBarButton, BackButton } from "../layout/MobileShell";
import { fluidGrid } from "../layout/fluidGrid";
import { useTouchLayout } from "../layout/touch";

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
 *
 * In the phone layout the header is an app bar (search, settings), importing is a floating button,
 * the grid's cells stretch so the columns fill the width, and tiles do not drag: the visible tile
 * menu button (and long press) opens the menu, and "Move to group" plus the group menu arrange them.
 */
export function LibraryPage(props: {
    games: LibraryGame[];
    layout: LibraryLayout;
    running: ReadonlySet<string>;
    installing: boolean;
    /** Whether the host installs packages dropped on the window, so the empty state can say so. */
    dragAndDrop: boolean;
    liveTiles: boolean;
    reviewHint: (game: LibraryGame) => string | undefined;
    launchLabel: (game: LibraryGame) => string;
    renamingGroupId: string | null;
    onRenamingGroupChange: (groupId: string | null) => void;
    onImport: () => void;
    /** The phone layout's settings button. */
    onOpenSettings?: () => void;
    onLaunch: (game: LibraryGame) => void;
    onMenu: (game: LibraryGame, event: MouseEvent<HTMLElement>, anchored: boolean) => void;
    onLayoutChange: (layout: LibraryLayout) => void;
}) {
    const [query, setQuery] = useState("");
    const [draggingId, setDraggingId] = useState<string | null>(null);
    const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
    const [groupMenu, setGroupMenu] = useState<{ groupId: string; x: number; y: number } | null>(null);
    const touch = useTouchLayout();
    const [searchOpen, setSearchOpen] = useState(false);
    const closeSearch = (): void => {
        setSearchOpen(false);
        setQuery("");
    };
    useBackLayer(touch && searchOpen, closeSearch);
    const [gridElement, setGridElement] = useState<HTMLDivElement | null>(null);
    const [gridWidth, setGridWidth] = useState(() => Math.max(0, window.innerWidth - 32));
    useEffect(() => {
        if (!touch || !gridElement) {
            return;
        }
        const observer = new ResizeObserver(entries => {
            const width = entries[0]?.contentRect.width;
            if (width) {
                setGridWidth(width);
            }
        });
        observer.observe(gridElement);
        return () => observer.disconnect();
    }, [touch, gridElement]);
    const fluid = touch ? fluidGrid(gridWidth, TILE_GAP) : undefined;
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

    const settingsButton = touch && props.onOpenSettings ? (
        <AppBarButton onClick={props.onOpenSettings} aria-label={t("launcher.nav.settings")}>
            <Settings className="h-5 w-5" />
        </AppBarButton>
    ) : null;
    const productMark = (
        <span className="grid h-12 w-12 shrink-0 place-items-center">
            <img src={PRODUCT_MARK_SRC} className="h-6 w-6" alt="" aria-hidden draggable={false} />
        </span>
    );

    if (props.games.length === 0) {
        const empty = <EmptyLibrary installing={props.installing} dragAndDrop={props.dragAndDrop} onImport={props.onImport} />;
        return touch ? (
            <div className="flex h-full w-full flex-col">
                <AppBar leading={productMark} title={t("common.appName")} actions={settingsButton} />
                <div className="min-h-0 flex-1">{empty}</div>
            </div>
        ) : empty;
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
        const arrangeable = groupId !== null && !touch;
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
                review={props.reviewHint(game)}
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
    const groupEntries = (group: LayoutGroup, index: number): MenuEntry[] => [
        {
            kind: "item",
            label: t("launcher.group.rename"),
            icon: <Pencil className="h-4 w-4" />,
            onSelect: () => props.onRenamingGroupChange(group.id),
        },
        { kind: "separator" },
        {
            kind: "item",
            label: t("launcher.group.moveUp"),
            icon: <ArrowUp className="h-4 w-4" />,
            disabled: index <= 0,
            onSelect: () => props.onLayoutChange(moveGroup(props.layout, group.id, index - 1)),
        },
        {
            kind: "item",
            label: t("launcher.group.moveDown"),
            icon: <ArrowDown className="h-4 w-4" />,
            disabled: index >= props.layout.groups.length - 1,
            onSelect: () => props.onLayoutChange(moveGroup(props.layout, group.id, index + 1)),
        },
    ];

    return (
        <div className={cn("flex h-full w-full flex-col text-fg", !touch && "px-6 pb-6 pt-4")}>
            {touch ? (
                searchOpen ? (
                    <AppBar leading={<BackButton onClick={closeSearch} />}>
                        <input
                            autoFocus
                            value={query}
                            onChange={event => setQuery(event.target.value)}
                            placeholder={t("launcher.search.placeholder")}
                            aria-label={t("launcher.search.placeholder")}
                            enterKeyHint="search"
                            className="h-12 min-w-0 flex-1 cursor-text border border-transparent bg-transparent px-1 text-base text-fg placeholder-fg-subtle outline-none focus:border-primary"
                        />
                        {query ? (
                            <AppBarButton onClick={() => setQuery("")} aria-label={t("launcher.search.clear")}>
                                <X className="h-5 w-5" />
                            </AppBarButton>
                        ) : null}
                    </AppBar>
                ) : (
                    <AppBar
                        leading={productMark}
                        title={t("common.appName")}
                        actions={
                            <>
                                <AppBarButton onClick={() => setSearchOpen(true)} aria-label={t("launcher.search.open")}>
                                    <Search className="h-5 w-5" />
                                </AppBarButton>
                                {settingsButton}
                            </>
                        }
                    />
                )
            ) : (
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
                            className="border-transparent bg-transparent"
                        />
                    </div>
                    <Button size="sm" variant="primary" onClick={props.onImport} disabled={props.installing}>
                        <Plus className="h-3.5 w-3.5" />
                        {props.installing ? t("launcher.importing") : t("launcher.importGame")}
                    </Button>
                </div>
            )}

            <div className={cn("nl-scroll-lane min-h-0 flex-1 overflow-y-auto", touch ? "px-4 pb-[calc(6rem+var(--nl-inset-bottom))] pt-1" : "-mx-1 px-1 pb-1 pt-1")}>
                <div ref={setGridElement}>
                    {searching ? (
                        matches.length === 0 ? (
                            <div className="px-3 py-10 text-center text-sm text-fg-muted">
                                {t("launcher.search.noMatch", { query: query.trim() })}
                            </div>
                        ) : (
                            <TileGrid fluid={fluid}>{matches.map(tile => renderTile(tile.gameId, tile.size, null))}</TileGrid>
                        )
                    ) : (
                        <div className={cn("flex flex-col", touch ? "gap-4" : "gap-5")}>
                            {props.layout.groups.map(group => (
                                <section key={group.id} aria-label={group.name || t("launcher.group.unnamed")}>
                                    <GroupHeading
                                        group={group}
                                        soleGroup={props.layout.groups.length === 1}
                                        touch={touch}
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
                                        fluid={fluid}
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
            </div>

            {groupMenu && groupMenuGroup ? (
                touch ? (
                    <MenuSheet
                        label={groupMenuGroup.name || t("launcher.group.unnamed")}
                        header={<div className="px-4 pb-2 pt-1 text-base font-medium text-fg">{groupMenuGroup.name || t("launcher.group.unnamed")}</div>}
                        entries={groupEntries(groupMenuGroup, groupMenuIndex)}
                        onClose={() => setGroupMenu(null)}
                    />
                ) : (
                    <ContextMenu
                        x={groupMenu.x}
                        y={groupMenu.y}
                        onClose={() => setGroupMenu(null)}
                        entries={groupEntries(groupMenuGroup, groupMenuIndex)}
                    />
                )
            ) : null}

            {touch ? (
                <button
                    type="button"
                    onClick={props.onImport}
                    disabled={props.installing}
                    className={cn(
                        "nl-focus-ring fixed bottom-[calc(1rem+var(--nl-inset-bottom))] right-4 z-30 flex h-14 cursor-default items-center gap-2 rounded-full bg-primary px-5",
                        "text-sm font-medium text-on-primary shadow-lg shadow-black/30 transition active:brightness-110 disabled:opacity-50",
                    )}
                >
                    {props.installing ? <Loader2 className="h-5 w-5 animate-spin" /> : <Plus className="h-5 w-5" />}
                    {props.installing ? t("launcher.importing") : t("common.import")}
                </button>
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
    /** The phone layout's stretched cells; fixed `TILE_CELL` squares without it. */
    fluid?: { columns: number; cell: number } | undefined;
}) {
    return (
        <div
            className={cn("grid rounded-md transition-colors duration-150", props.trailingDrop && "bg-fill-subtle")}
            style={{
                gridTemplateColumns: props.fluid ? `repeat(${props.fluid.columns}, minmax(0, 1fr))` : `repeat(auto-fill, ${TILE_CELL}px)`,
                gridAutoRows: `${props.fluid?.cell ?? TILE_CELL}px`,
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
    /** Phone layout: a sole unnamed group has no heading at all, and the heading is a touch target. */
    touch?: boolean;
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

    if (props.touch && props.soleGroup && !named && !props.editing) {
        return null;
    }

    if (props.editing) {
        return (
            <div className={cn("mb-2 flex max-w-xs items-center", props.touch ? "h-12" : "h-7")}>
                <Input
                    ref={inputRef}
                    size={props.touch ? "lg" : "sm"}
                    className={props.touch ? "min-h-12" : undefined}
                    value={draft}
                    maxLength={GROUP_NAME_MAX_LENGTH}
                    placeholder={t("launcher.group.namePlaceholder")}
                    aria-label={t("launcher.group.namePlaceholder")}
                    onChange={event => setDraft(event.target.value)}
                    onBlur={() => props.onCommit(draft)}
                    onKeyDown={event => {
                        // While an IME is composing, the keys are its own: Enter confirms the
                        // candidate list, not the group name.
                        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                            return;
                        }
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
        <div className={cn("group/heading flex items-center gap-1", props.touch ? "-mx-1 mb-1 h-12" : "mb-2 h-7")}>
            <button
                type="button"
                onClick={props.onEdit}
                className={cn(
                    "nl-focus-ring min-w-0 cursor-default rounded-md text-left text-sm text-fg transition-colors hover:bg-fill",
                    props.touch ? "flex h-12 flex-1 items-center px-2" : "px-1 py-0.5",
                    !named && props.soleGroup && "opacity-0 focus-visible:opacity-100 group-hover/heading:opacity-100 touch:opacity-100",
                )}
                data-tip={t("launcher.group.rename")}
            >
                <span className="block truncate">{named ? props.group.name : t("launcher.group.unnamed")}</span>
            </button>
            <button
                type="button"
                onClick={props.onMenu}
                className={cn(
                    "nl-focus-ring cursor-default rounded-md text-fg-subtle transition-opacity hover:bg-fill hover:text-fg",
                    props.touch
                        ? "grid h-12 w-12 shrink-0 place-items-center"
                        : "p-1 opacity-0 focus-visible:opacity-100 group-hover/heading:opacity-100 touch:opacity-100",
                )}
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
                <h1 className={cn("m-0", TEXT.title)}>{t("launcher.empty.title")}</h1>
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
