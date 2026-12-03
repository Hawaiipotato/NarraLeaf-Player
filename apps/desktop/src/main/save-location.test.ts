import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    checkSaveDirectory,
    isWithin,
    planRelocation,
    relocateSaves,
    removeStaleTemporaries,
} from "./save-location";

let root: string;
let from: string;
let to: string;

const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
};
const read = (file: string): string => fs.readFileSync(file, "utf-8");
const list = (directory: string): string[] => (fs.existsSync(directory) ? fs.readdirSync(directory).sort() : []);

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nlplayer-relocate-"));
    from = path.join(root, "old");
    to = path.join(root, "new");
    fs.mkdirSync(from);
    fs.mkdirSync(to);
});

afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

describe("planRelocation", () => {
    it("lists save files, conflicts and backups, ignoring other files", () => {
        write(path.join(from, "a__one.nlsave"), "1");
        write(path.join(from, "b__two.nlsave"), "2");
        write(path.join(from, "notes.txt"), "x");
        write(path.join(from, ".hidden.nlsave"), "h");
        write(path.join(from, "backups", "a__one-20261201.nlsave"), "old");
        write(path.join(to, "b__two.nlsave"), "elsewhere");
        expect(planRelocation(from, to)).toEqual({
            from,
            to,
            files: ["a__one.nlsave", "b__two.nlsave"],
            conflicts: ["b__two.nlsave"],
            backups: ["a__one-20261201.nlsave"],
        });
    });

    it("plans nothing for the same directory or a missing source", () => {
        write(path.join(from, "a__one.nlsave"), "1");
        expect(planRelocation(from, `${from}${path.sep}`).files).toEqual([]);
        expect(planRelocation(path.join(root, "gone"), to).files).toEqual([]);
    });
});

describe("relocateSaves", () => {
    it("moves saves and backups and empties the source", () => {
        write(path.join(from, "a__one.nlsave"), "1");
        write(path.join(from, "backups", "a__one-x.nlsave"), "b");
        expect(relocateSaves(planRelocation(from, to), "keepTarget", "T")).toEqual({ moved: 1, conflicts: 0 });
        expect(read(path.join(to, "a__one.nlsave"))).toBe("1");
        expect(read(path.join(to, "backups", "a__one-x.nlsave"))).toBe("b");
        expect(list(from)).toEqual([]);
    });

    it("keeps the target copy and backs up the moved one", () => {
        write(path.join(from, "a__one.nlsave"), "mine");
        write(path.join(to, "a__one.nlsave"), "synced");
        expect(relocateSaves(planRelocation(from, to), "keepTarget", "T")).toEqual({ moved: 1, conflicts: 1 });
        expect(read(path.join(to, "a__one.nlsave"))).toBe("synced");
        expect(read(path.join(to, "backups", "a__one-relocated-T.nlsave"))).toBe("mine");
    });

    it("replaces the target copy and backs it up", () => {
        write(path.join(from, "a__one.nlsave"), "mine");
        write(path.join(to, "a__one.nlsave"), "synced");
        relocateSaves(planRelocation(from, to), "replaceTarget", "T");
        expect(read(path.join(to, "a__one.nlsave"))).toBe("mine");
        expect(read(path.join(to, "backups", "a__one-replaced-T.nlsave"))).toBe("synced");
    });

    it("never overwrites a backup with the same name", () => {
        write(path.join(from, "backups", "a__one-x.nlsave"), "from");
        write(path.join(to, "backups", "a__one-x.nlsave"), "to");
        relocateSaves(planRelocation(from, to), "keepTarget", "T");
        expect(read(path.join(to, "backups", "a__one-x.nlsave"))).toBe("to");
        expect(read(path.join(to, "backups", "a__one-x-2.nlsave"))).toBe("from");
    });

    it("leaves both directories untouched when a copy fails", () => {
        write(path.join(from, "a__one.nlsave"), "1");
        write(path.join(from, "b__two.nlsave"), "2");
        const realCopy = fs.copyFileSync;
        let calls = 0;
        vi.spyOn(fs, "copyFileSync").mockImplementation((...args: Parameters<typeof fs.copyFileSync>) => {
            calls += 1;
            if (calls === 2) {
                throw new Error("disk full");
            }
            realCopy(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow("disk full");
        expect(list(from)).toEqual(["a__one.nlsave", "b__two.nlsave"]);
        expect(list(to)).toEqual(["backups"]);
        expect(list(path.join(to, "backups"))).toEqual([]);
    });
});

describe("checkSaveDirectory", () => {
    it("accepts a writable folder and rejects the rest", () => {
        const games = path.join(root, "games");
        fs.mkdirSync(path.join(games, "x"), { recursive: true });
        expect(checkSaveDirectory(to, [games])).toBeNull();
        expect(list(to)).toEqual([]);
        expect(checkSaveDirectory("relative/dir", [games])).toBe("notAbsolute");
        expect(checkSaveDirectory(path.join(root, "missing"), [games])).toBe("notDirectory");
        expect(checkSaveDirectory(path.join(games, "x"), [games])).toBe("forbidden");
    });

    it("compares containment by path segments", () => {
        expect(isWithin(path.join(root, "games"), path.join(root, "games"))).toBe(true);
        expect(isWithin(path.join(root, "games-old"), path.join(root, "games"))).toBe(false);
        expect(isWithin(root, path.join(root, "games"))).toBe(false);
    });
});

describe("removeStaleTemporaries", () => {
    it("removes only leftovers of an interrupted move", () => {
        write(path.join(from, ".a__one.nlsave.ab12cd34.relocating"), "partial");
        write(path.join(from, "backups", ".x.nlsave.00000000.relocating"), "partial");
        write(path.join(from, "a__one.nlsave"), "1");
        removeStaleTemporaries(from);
        expect(list(from)).toEqual(["a__one.nlsave", "backups"]);
        expect(list(path.join(from, "backups"))).toEqual([]);
    });
});
