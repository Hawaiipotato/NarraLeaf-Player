import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    checkSaveDirectory,
    isWithin,
    planRelocation,
    relocateSaves,
} from "./save-location";

import { SaveOperations } from "./save-operations";
import { SaveStore, SaveStoreError } from "./save-store";

function backup(file: string, marker?: string): unknown {
    if (marker) fs.mkdirSync(path.dirname(file), { recursive: true });
    const game = path.basename(file).startsWith("b__two") ? "@b/two" : "@a/one";
    const store = new SaveStore(game, file, path.dirname(file), "test", new SaveOperations(path.join(root, "operations")));
    try {
        if (marker) store.setPersistence("marker", marker);
        return store.getPersistence("marker");
    } finally {
        store.close();
    }
}

let root: string;
let from: string;
let to: string;

const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
};
const read = (file: string): string => fs.readFileSync(file, "utf-8");
const list = (directory: string): string[] => (fs.existsSync(directory) ? fs.readdirSync(directory).sort() : []);
const snapshot = (directory: string): Record<string, string | null> => {
    const result: Record<string, string | null> = {};
    const visit = (current: string): void => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const file = path.join(current, entry.name);
            const relative = path.relative(directory, file).split(path.sep).join("/");
            if (entry.isDirectory()) {
                result[`${relative}/`] = null;
                visit(file);
            } else {
                result[relative] = read(file);
            }
        }
    };
    visit(directory);
    return result;
};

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
        write(path.join(from, "a__one.tmp.nlsave"), "pending");
        write(path.join(from, ".hidden.nlsave"), "h");
        backup(path.join(from, "backups", "a__one-20261201.nlsave"), "old");
        write(path.join(to, "b__two.nlsave"), "elsewhere");
        expect(planRelocation(from, to)).toEqual({
            from,
            to,
            files: ["a__one.nlsave", "b__two.nlsave"],
            conflicts: ["b__two.nlsave"],
            backups: [{ name: "a__one-20261201.nlsave", identity: expect.any(String) }],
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
        backup(path.join(from, "backups", "a__one-20261201.nlsave"), "b");
        expect(relocateSaves(planRelocation(from, to), "keepTarget", "T")).toEqual({ moved: 1, conflicts: 0 });
        expect(read(path.join(to, "a__one.nlsave"))).toBe("1");
        expect(backup(path.join(to, "backups", "a__one-20261201.nlsave"))).toBe("b");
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
        backup(path.join(from, "backups", "a__one-20261201.nlsave"), "from");
        backup(path.join(to, "backups", "a__one-20261201.nlsave"), "to");
        relocateSaves(planRelocation(from, to), "keepTarget", "T");
        expect(backup(path.join(to, "backups", "a__one-20261201.nlsave"))).toBe("to");
        expect(backup(path.join(to, "backups", "a__one-20261201-2.nlsave"))).toBe("from");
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
        expect(list(to)).toEqual([]);
    });

    it("rolls back committed saves and backups when a later rename fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        backup(path.join(from, "backups", "a__one-20261201.nlsave"), "old backup a");
        backup(path.join(from, "backups", "b__two-20261201.nlsave"), "old backup b");
        write(path.join(to, "a__one.nlsave"), "target a");
        backup(path.join(to, "backups", "a__one-20261201.nlsave"), "target backup a");
        write(path.join(to, "notes.txt"), "unrelated");
        const originalFrom = snapshot(from);
        const originalTo = snapshot(to);
        const realRename = fs.renameSync;
        let calls = 0;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            calls += 1;
            if (calls === 4) {
                throw new Error("rename failed");
            }
            realRename(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow("rename failed");
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual(originalTo);
    });

    it("restores replaced target saves and removes a newly created backups directory when a rename fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        backup(path.join(from, "backups", "a__one-20261201.nlsave"), "old backup");
        write(path.join(to, "a__one.nlsave"), "target a");
        write(path.join(to, "b__two.nlsave"), "target b");
        const originalFrom = snapshot(from);
        const originalTo = snapshot(to);
        const realRename = fs.renameSync;
        let calls = 0;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            calls += 1;
            if (calls === 4) {
                throw new Error("rename failed");
            }
            realRename(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T")).toThrow("rename failed");
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual(originalTo);
    });

    it("cleans up a partial copy when staging fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        const originalFrom = snapshot(from);
        const originalTo = snapshot(to);
        const realCopy = fs.copyFileSync;
        let calls = 0;
        vi.spyOn(fs, "copyFileSync").mockImplementation((...args: Parameters<typeof fs.copyFileSync>) => {
            calls += 1;
            if (calls === 2) {
                fs.writeFileSync(args[1], "partial");
                throw new Error("disk full");
            }
            realCopy(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow("disk full");
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual(originalTo);
    });

    it("removes a committed copy when reversing its rename fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        write(path.join(to, "a__one.nlsave"), "target a");
        const originalFrom = snapshot(from);
        const originalTo = snapshot(to);
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[1]) === path.join(to, "b__two.nlsave")) {
                throw new Error("commit failed");
            }
            if (String(args[0]) === path.join(to, "a__one.nlsave") && String(args[1]).endsWith(".relocating")) {
                throw new Error("reverse failed");
            }
            realRename(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T"))
            .toThrow(/commit failed.*reverse failed/);
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual(originalTo);
    });

    it("continues rollback and reports failures when a committed file cannot be removed", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        write(path.join(from, "c__three.nlsave"), "old c");
        write(path.join(to, "b__two.nlsave"), "target b");
        write(path.join(to, "backups", "other.nlsave"), "other backup");
        const relocated = path.join(to, "backups", "b__two-relocated-T.nlsave");
        const originalFrom = snapshot(from);
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[1]) === path.join(to, "c__three.nlsave")) {
                throw new Error("commit failed");
            }
            if (String(args[0]) === relocated) {
                throw new Error("restore failed");
            }
            realRename(...args);
        });
        const realRemove = fs.rmSync;
        vi.spyOn(fs, "rmSync").mockImplementation((...args: Parameters<typeof fs.rmSync>) => {
            if (String(args[0]) === relocated) {
                throw new Error("remove failed");
            }
            realRemove(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T"))
            .toThrow(/commit failed.*restore failed.*remove failed/);
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual({
            "b__two.nlsave": "target b",
            "backups/": null,
            "backups/b__two-relocated-T.nlsave": "old b",
            "backups/other.nlsave": "other backup",
        });
    });

    it("keeps a replaced target in backups and reports a failed restore", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        write(path.join(to, "a__one.nlsave"), "target a");
        const originalFrom = snapshot(from);
        const replaced = path.join(to, "backups", "a__one-replaced-T.nlsave");
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[1]) === path.join(to, "b__two.nlsave")) {
                throw new Error("commit failed");
            }
            if (String(args[0]) === replaced) {
                throw new Error("restore failed");
            }
            realRename(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T"))
            .toThrow(/commit failed.*restore failed/);
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual({
            "backups/": null,
            "backups/a__one-replaced-T.nlsave": "target a",
        });
    });

    it("keeps the committed target and remaining source copies when cleanup fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        const realUnlink = fs.unlinkSync;
        let removals = 0;
        vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
            removals += 1;
            if (removals === 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
            realUnlink(file);
        });

        expect(relocateSaves(planRelocation(from, to), "keepTarget", "T")).toEqual({ moved: 2, conflicts: 0 });
        expect(snapshot(to)).toEqual({
            "a__one.nlsave": "old a",
            "backups/": null,
            "b__two.nlsave": "old b",
        });
        expect(snapshot(from)).toEqual({ "b__two.nlsave": "old b" });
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

describe("backup ownership during relocation", () => {
    it.each(["a__one-20261201.nlsave.tmp", ".x.nlsave.00000000.relocating", "unknown.nlsave"])("retains unresolved %s", name => {
        write(path.join(from, ".a__one.nlsave.ab12cd34.relocating"), "partial");
        backup(path.join(from, "backups", name), "private");
        const before = snapshot(from);
        expect(() => planRelocation(from, to)).toThrow(SaveStoreError);
        expect(snapshot(from)).toEqual(before);
        expect(list(to)).toEqual([]);
    });

    it("retains a replacement backup after planning", () => {
        const file = path.join(from, "backups", "a__one-20261201.nlsave");
        backup(file, "first");
        const plan = planRelocation(from, to);
        const other = path.join(root, "second");
        backup(other, "second");
        fs.renameSync(other, file);
        expect(() => relocateSaves(plan, "keepTarget", "T")).toThrow(SaveStoreError);
        expect(backup(file)).toBe("second");
        expect(list(to)).toEqual([]);
    });

    it("retains a swapped copy when another rename triggers rollback", () => {
        const name = "a__one-20261201.nlsave";
        const first = path.join(to, "backups", name);
        backup(path.join(from, "backups", name), "first");
        backup(path.join(from, "backups", "b__two-20261201.nlsave"), "second");
        const other = path.join(root, "replacement");
        backup(other, "replacement");
        const rename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
            if (String(destination).endsWith("b__two-20261201.nlsave")) {
                rename(other, first);
                throw new Error("rename failed");
            }
            rename(source, destination);
        });
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow(/rename failed.*safely restore/);
        expect(backup(first)).toBe("replacement");
        expect(backup(path.join(from, "backups", name))).toBe("first");
    });
});
