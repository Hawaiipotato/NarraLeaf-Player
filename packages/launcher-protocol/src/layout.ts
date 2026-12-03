/**
 * The tile grid's arrangement: named groups of tiles, each tile with one of four sizes.
 *
 * The layout is one small document the host stores and the UI edits as a whole. Every host runs
 * {@link normalizeLayout} on what it stores against what is installed, so the UI can send back a
 * layout it computed with the helpers below and never has to know about games it has not seen.
 * Keeping these helpers pure is what lets the desktop, Android and iOS hosts share them.
 */

export type TileSize = "small" | "medium" | "wide" | "large";

export const TILE_SIZES: readonly TileSize[] = ["small", "medium", "wide", "large"];

/** Grid cells a tile covers, in columns × rows. Medium is the Metro square. */
export const TILE_SPAN: Readonly<Record<TileSize, { columns: number; rows: number }>> = {
    small: { columns: 1, rows: 1 },
    medium: { columns: 2, rows: 2 },
    wide: { columns: 4, rows: 2 },
    large: { columns: 4, rows: 4 },
};

export type LayoutTile = {
    gameId: string;
    size: TileSize;
};

export type LayoutGroup = {
    id: string;
    /** May be empty: an unnamed group draws no heading text until it is named. */
    name: string;
    tiles: LayoutTile[];
};

export type LibraryLayout = {
    groups: LayoutGroup[];
};

export const GROUP_NAME_MAX_LENGTH = 40;

export type LayoutGameHint = {
    gameId: string;
    /** Whether the package ships wide art; a new tile then starts wide instead of medium. */
    hasWideArt: boolean;
};

export function isTileSize(value: unknown): value is TileSize {
    return typeof value === "string" && (TILE_SIZES as readonly string[]).includes(value);
}

export function defaultTileSize(hint: LayoutGameHint): TileSize {
    return hint.hasWideArt ? "wide" : "medium";
}

/**
 * Turns anything (a stored document, a layout sent by the UI) into a valid layout for exactly the
 * installed games.
 *
 * - Unknown fields, malformed groups and tiles of games that are not installed are dropped.
 * - A game listed twice keeps its first position.
 * - Installed games the layout does not mention are appended to the last group, in the order given,
 *   so a fresh install lands at the end of the grid.
 * - Groups left without tiles are dropped; there is never an empty group to clean up by hand.
 * - Group ids are kept when they are unique, non-empty strings, otherwise replaced.
 *
 * The result depends only on the input: ids it has to invent are derived from positions, never
 * random, so normalizing the same stored document twice yields the same group ids and the UI can
 * key state (a rename in progress) on them.
 */
export function normalizeLayout(value: unknown, installed: readonly LayoutGameHint[]): LibraryLayout {
    const known = new Map(installed.map(hint => [hint.gameId, hint]));
    const placed = new Set<string>();
    const usedIds = new Set<string>();
    const groups: LayoutGroup[] = [];

    const rawGroups = isRecord(value) && Array.isArray(value.groups) ? value.groups : [];
    for (const rawGroup of rawGroups) {
        if (!isRecord(rawGroup)) {
            continue;
        }
        const tiles: LayoutTile[] = [];
        const rawTiles = Array.isArray(rawGroup.tiles) ? rawGroup.tiles : [];
        for (const rawTile of rawTiles) {
            if (!isRecord(rawTile) || typeof rawTile.gameId !== "string") {
                continue;
            }
            const hint = known.get(rawTile.gameId);
            if (!hint || placed.has(hint.gameId)) {
                continue;
            }
            placed.add(hint.gameId);
            tiles.push({ gameId: hint.gameId, size: isTileSize(rawTile.size) ? rawTile.size : defaultTileSize(hint) });
        }
        if (tiles.length === 0) {
            continue;
        }
        let id = typeof rawGroup.id === "string" ? rawGroup.id.trim() : "";
        if (id === "" || usedIds.has(id)) {
            id = derivedGroupId(`g-${groups.length + 1}`, usedIds);
        }
        usedIds.add(id);
        groups.push({ id, name: normalizeGroupName(rawGroup.name), tiles });
    }

    const missing = installed.filter(hint => !placed.has(hint.gameId));
    if (missing.length > 0) {
        let last = groups[groups.length - 1];
        if (!last) {
            last = { id: derivedGroupId("main", usedIds), name: "", tiles: [] };
            usedIds.add(last.id);
            groups.push(last);
        }
        for (const hint of missing) {
            last.tiles.push({ gameId: hint.gameId, size: defaultTileSize(hint) });
        }
    }
    return { groups };
}

export function normalizeGroupName(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }
    return Array.from(value.replace(/\s+/g, " ").trim()).slice(0, GROUP_NAME_MAX_LENGTH).join("");
}

/** Where a dragged tile should land: a slot in an existing group, or a new group at `groupIndex`. */
export type TileDestination =
    | { kind: "group"; groupId: string; index: number }
    | { kind: "newGroup"; groupIndex: number; groupId?: string; name?: string };

/**
 * Moves one tile. `index` counts positions in the destination group as it looks *before* the move,
 * which is what a drop indicator between two tiles naturally reports; moving a tile right past
 * itself inside its own group is handled here so callers do not have to adjust.
 */
export function moveTile(layout: LibraryLayout, gameId: string, destination: TileDestination): LibraryLayout {
    const from = locateTile(layout, gameId);
    if (!from) {
        return layout;
    }
    const tile = layout.groups[from.groupIndex]?.tiles[from.tileIndex];
    if (!tile) {
        return layout;
    }
    const groups = layout.groups.map(group => ({ ...group, tiles: [...group.tiles] }));

    if (destination.kind === "group") {
        const target = groups.find(group => group.id === destination.groupId);
        if (!target) {
            return layout;
        }
        let index = clamp(destination.index, 0, target.tiles.length);
        const source = groups[from.groupIndex] as LayoutGroup;
        source.tiles.splice(from.tileIndex, 1);
        if (source === target && from.tileIndex < index) {
            index -= 1;
        }
        target.tiles.splice(index, 0, tile);
    } else {
        const source = groups[from.groupIndex] as LayoutGroup;
        const usedIds = new Set(groups.map(group => group.id));
        const id = destination.groupId && !usedIds.has(destination.groupId)
            ? destination.groupId
            : uniqueGroupId(usedIds);
        const created: LayoutGroup = { id, name: normalizeGroupName(destination.name), tiles: [tile] };
        groups.splice(clamp(destination.groupIndex, 0, groups.length), 0, created);
        source.tiles.splice(from.tileIndex, 1);
    }
    return { groups: groups.filter(group => group.tiles.length > 0) };
}

export function resizeTile(layout: LibraryLayout, gameId: string, size: TileSize): LibraryLayout {
    return {
        groups: layout.groups.map(group => ({
            ...group,
            tiles: group.tiles.map(tile => (tile.gameId === gameId ? { ...tile, size } : tile)),
        })),
    };
}

export function renameGroup(layout: LibraryLayout, groupId: string, name: string): LibraryLayout {
    return {
        groups: layout.groups.map(group => (group.id === groupId ? { ...group, name: normalizeGroupName(name) } : group)),
    };
}

/** Moves a whole group to `index` in the final order. */
export function moveGroup(layout: LibraryLayout, groupId: string, index: number): LibraryLayout {
    const from = layout.groups.findIndex(group => group.id === groupId);
    if (from < 0) {
        return layout;
    }
    const groups = [...layout.groups];
    const [group] = groups.splice(from, 1);
    groups.splice(clamp(index, 0, groups.length), 0, group as LayoutGroup);
    return { groups };
}

export function locateTile(
    layout: LibraryLayout,
    gameId: string,
): { groupIndex: number; tileIndex: number; tile: LayoutTile } | null {
    for (let groupIndex = 0; groupIndex < layout.groups.length; groupIndex += 1) {
        const tiles = layout.groups[groupIndex]?.tiles ?? [];
        const tileIndex = tiles.findIndex(tile => tile.gameId === gameId);
        if (tileIndex >= 0) {
            return { groupIndex, tileIndex, tile: tiles[tileIndex] as LayoutTile };
        }
    }
    return null;
}

export function sameLayout(a: LibraryLayout, b: LibraryLayout): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

function derivedGroupId(base: string, used: ReadonlySet<string>): string {
    if (!used.has(base)) {
        return base;
    }
    for (let suffix = 2; ; suffix += 1) {
        const id = `${base}-${suffix}`;
        if (!used.has(id)) {
            return id;
        }
    }
}

/** For groups the user creates; they are stored right away, so randomness is harmless there. */
function uniqueGroupId(used: ReadonlySet<string>): string {
    for (let attempt = 0; ; attempt += 1) {
        const id = `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${attempt > 0 ? attempt : ""}`;
        if (!used.has(id)) {
            return id;
        }
    }
}

function clamp(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) {
        return max;
    }
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
