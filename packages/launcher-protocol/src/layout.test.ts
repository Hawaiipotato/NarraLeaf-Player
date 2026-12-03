import { describe, expect, it } from "vitest";
import {
    moveGroup,
    moveTile,
    normalizeLayout,
    renameGroup,
    resizeTile,
    type LayoutGameHint,
    type LibraryLayout,
} from "./layout.js";

const hints = (...ids: string[]): LayoutGameHint[] => ids.map(gameId => ({ gameId, hasWideArt: false }));

const ids = (layout: LibraryLayout): string[][] => layout.groups.map(group => group.tiles.map(tile => tile.gameId));

function fixture(): LibraryLayout {
    return {
        groups: [
            { id: "a", name: "Playing", tiles: [{ gameId: "@x/1", size: "medium" }, { gameId: "@x/2", size: "wide" }, { gameId: "@x/3", size: "small" }] },
            { id: "b", name: "", tiles: [{ gameId: "@x/4", size: "large" }] },
        ],
    };
}

describe("normalizeLayout", () => {
    it("puts every installed game in one group when nothing is stored", () => {
        const layout = normalizeLayout(null, [
            { gameId: "@x/1", hasWideArt: false },
            { gameId: "@x/2", hasWideArt: true },
        ]);
        expect(layout.groups).toHaveLength(1);
        expect(layout.groups[0]?.name).toBe("");
        expect(layout.groups[0]?.tiles).toEqual([
            { gameId: "@x/1", size: "medium" },
            { gameId: "@x/2", size: "wide" },
        ]);
    });

    it("keeps stored order and sizes, drops uninstalled games and appends new ones to the last group", () => {
        const layout = normalizeLayout(fixture(), hints("@x/5", "@x/3", "@x/1", "@x/4"));
        expect(ids(layout)).toEqual([["@x/1", "@x/3"], ["@x/4", "@x/5"]]);
        expect(layout.groups[0]?.tiles[1]?.size).toBe("small");
        expect(layout.groups[1]?.tiles[0]?.size).toBe("large");
    });

    it("drops groups that end up empty, duplicates and malformed entries", () => {
        const layout = normalizeLayout({
            groups: [
                { id: "a", name: "  Old   games ", tiles: [{ gameId: "@x/gone" }] },
                { id: "b", name: 7, tiles: [{ gameId: "@x/1", size: "huge" }, { gameId: "@x/1", size: "small" }, "junk"] },
                { id: "b", name: "Dup id", tiles: [{ gameId: "@x/2", size: "small" }] },
                null,
            ],
        }, hints("@x/1", "@x/2"));
        expect(ids(layout)).toEqual([["@x/1"], ["@x/2"]]);
        expect(layout.groups[0]).toMatchObject({ id: "b", name: "", tiles: [{ gameId: "@x/1", size: "medium" }] });
        expect(layout.groups[1]?.id).not.toBe("b");
        expect(layout.groups[1]?.name).toBe("Dup id");
    });

    it("collapses whitespace in names and caps their length", () => {
        const layout = normalizeLayout({ groups: [{ id: "a", name: `  ${"名".repeat(60)}  `, tiles: [{ gameId: "@x/1" }] }] }, hints("@x/1"));
        expect(Array.from(layout.groups[0]?.name ?? "")).toHaveLength(40);
    });

    it("derives the same ids every time it fills in a layout", () => {
        const installed = hints("@x/1", "@x/2");
        const broken = { groups: [{ id: "", tiles: [{ gameId: "@x/1" }] }, { tiles: [{ gameId: "@x/2" }] }] };
        expect(normalizeLayout(null, installed)).toEqual(normalizeLayout(null, installed));
        expect(normalizeLayout(null, installed).groups[0]?.id).toBe("main");
        expect(normalizeLayout(broken, installed).groups.map(group => group.id)).toEqual(["g-1", "g-2"]);
        expect(normalizeLayout(broken, installed)).toEqual(normalizeLayout(broken, installed));
    });

    it("returns no groups for an empty library", () => {
        expect(normalizeLayout(fixture(), [])).toEqual({ groups: [] });
    });
});

describe("moveTile", () => {
    it("moves right past itself within a group using pre-move indices", () => {
        // Drop indicator after @x/2 (index 2) for @x/1 at index 0.
        expect(ids(moveTile(fixture(), "@x/1", { kind: "group", groupId: "a", index: 2 }))).toEqual([
            ["@x/2", "@x/1", "@x/3"],
            ["@x/4"],
        ]);
        expect(ids(moveTile(fixture(), "@x/3", { kind: "group", groupId: "a", index: 0 }))).toEqual([
            ["@x/3", "@x/1", "@x/2"],
            ["@x/4"],
        ]);
    });

    it("moves across groups and removes the group it empties", () => {
        const layout = moveTile(fixture(), "@x/4", { kind: "group", groupId: "a", index: 1 });
        expect(ids(layout)).toEqual([["@x/1", "@x/4", "@x/2", "@x/3"]]);
        expect(layout.groups[0]?.tiles[1]?.size).toBe("large");
    });

    it("creates a new group at the requested position", () => {
        const layout = moveTile(fixture(), "@x/2", { kind: "newGroup", groupIndex: 1, groupId: "n", name: "Later" });
        expect(layout.groups.map(group => group.id)).toEqual(["a", "n", "b"]);
        expect(ids(layout)).toEqual([["@x/1", "@x/3"], ["@x/2"], ["@x/4"]]);
        expect(layout.groups[1]?.name).toBe("Later");
    });

    it("ignores unknown games and groups", () => {
        const before = fixture();
        expect(moveTile(before, "@x/9", { kind: "group", groupId: "a", index: 0 })).toBe(before);
        expect(moveTile(before, "@x/1", { kind: "group", groupId: "zzz", index: 0 })).toBe(before);
    });

    it("does not mutate its input", () => {
        const before = fixture();
        const snapshot = JSON.stringify(before);
        moveTile(before, "@x/1", { kind: "newGroup", groupIndex: 0 });
        expect(JSON.stringify(before)).toBe(snapshot);
    });
});

describe("group and tile edits", () => {
    it("resizes one tile", () => {
        const layout = resizeTile(fixture(), "@x/2", "small");
        expect(layout.groups[0]?.tiles.map(tile => tile.size)).toEqual(["medium", "small", "small"]);
    });

    it("renames with the same normalization as stored names", () => {
        expect(renameGroup(fixture(), "b", "  Finished\n games ").groups[1]?.name).toBe("Finished games");
    });

    it("moves a group to a final index", () => {
        expect(moveGroup(fixture(), "a", 1).groups.map(group => group.id)).toEqual(["b", "a"]);
        expect(moveGroup(fixture(), "b", 0).groups.map(group => group.id)).toEqual(["b", "a"]);
    });
});
