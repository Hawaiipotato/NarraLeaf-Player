import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureFile, sameObject } from "./file-cleanup";
import {
    checkSaveDirectory,
    isWithin,
    planRelocation,
    relocateSaves,
    removeStaleTemporaries,
} from "./save-location";
import { SaveOperations } from "./save-operations";
import { SaveStore, SaveStoreError } from "./save-store";

let root: string;
let from: string;
let to: string;

const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
};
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

function replaceInChild(file: string, value: string): void {
    const owned = fs.statSync(file, { bigint: true });
    execFileSync(process.execPath, ["-e", `
        const fs = require("node:fs");
        const [file, value] = process.argv.slice(1);
        fs.writeFileSync(file + ".other", value, { flag: "wx" });
        fs.renameSync(file + ".other", file);
    `, file, value]);
    expect(fs.statSync(file, { bigint: true }).ino).not.toBe(owned.ino);
}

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

function rolledBack(files: Record<string, string>, kind: "saves" | "backups" = "saves"): Record<string, string | null> {
    const folder = list(to).find(name => name.startsWith(`Recovered rolled back ${kind}-`));
    expect(folder).toBeDefined();
    const entries: Record<string, string | null> = { [`${folder}/`]: null };
    for (const [name, content] of Object.entries(files)) entries[`${folder}/${name}.recovery`] = content;
    return entries;
}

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

function interceptCopy(inject: (copy: (limit?: number) => void, source: string, target: string) => void, once = false): void {
    const { openSync, writeFileSync, closeSync } = fs;
    const copies = new Map<number, [string, string]>();
    let source = "";
    let called = false;
    vi.spyOn(fs, "openSync").mockImplementation((...args) => {
        const fd = openSync(...args);
        if (args[1] === "r") source = String(args[0]);
        if (args[1] === "wx") copies.set(fd, [source, String(args[0])]);
        return fd;
    });
    vi.spyOn(fs, "closeSync").mockImplementation(fd => {
        copies.delete(fd);
        closeSync(fd);
    });
    vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
        const [fd, bytes] = args;
        const pair = typeof fd === "number" && copies.get(fd);
        if (!pair || !Buffer.isBuffer(bytes) || (called && once)) return writeFileSync(...args);
        called = true;
        inject(limit => writeFileSync(fd, bytes.subarray(0, limit)), ...pair);
    });
}

describe("planRelocation", () => {
    it("lists save files, conflicts and backups, ignoring other files", () => {
        write(path.join(from, "a__one.nlsave"), "1");
        write(path.join(from, "b__two.nlsave"), "2");
        write(path.join(from, "notes.txt"), "x");
        write(path.join(from, ".hidden.nlsave"), "h");
        backup(path.join(from, "backups", "a__one-20261201.nlsave"), "old");
        write(path.join(to, "b__two.nlsave"), "elsewhere");
        expect(planRelocation(from, to)).toMatchObject({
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

    it.each([
        ["staging", "EIO"], ["staging", "ENOSPC"],
        ["recovery", "EIO"], ["recovery", "ENOSPC"],
    ])("preserves a replacement when a %s copy throws %s", (phase, code) => {
        const source = path.join(from, "game.nlsave");
        const target = path.join(to, "game.nlsave");
        write(source, "mine");
        write(target, "old");
        let replaced = "";
        interceptCopy((copy, sourceFile, destinationFile) => {
            if (sourceFile !== (phase === "staging" ? source : target)) return copy();
            replaced = String(destinationFile);
            if (code === "EIO") copy();
            else copy(1);
            replaceInChild(replaced, "late");
            throw Object.assign(new Error(code), { code });
        });
        const plan = planRelocation(from, to);
        expect(() => relocateSaves(plan, "replaceTarget", "T")).toThrow(code);
        expect(replaced).toBeTruthy();
        expect(read(source)).toBe("mine");
        expect(read(target)).toBe("old");
        expect(read(replaced)).toBe("late");
    });

    it.each([false, true])("cleans only its own stage after an initial fstat error (replacement %s)", swap => {
        write(path.join(from, "a.nlsave"), "mine");
        const { openSync, fstatSync } = fs;
        let stage = "";
        let out = -1;
        let failed = false;
        vi.spyOn(fs, "openSync").mockImplementation((...args) => {
            const fd = openSync(...args);
            if (String(args[0]).endsWith(".relocating") && args[1] === "wx") {
                stage = String(args[0]);
                out = fd;
            }
            return fd;
        });
        vi.spyOn(fs, "fstatSync").mockImplementation((...args) => {
            if (args[0] === out && !failed) {
                failed = true;
                if (swap) replaceInChild(stage, "late");
                throw new Error("stage fstat EIO");
            }
            return fstatSync(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T")).toThrow("stage fstat EIO");
        expect(failed).toBe(true);
        expect(snapshot(from)).toEqual({ "a.nlsave": "mine" });
        if (swap) expect(read(stage)).toBe("late");
        else expect(snapshot(to)).toEqual({});
    });

    it("leaves both directories untouched when a copy fails", () => {
        write(path.join(from, "a__one.nlsave"), "1");
        write(path.join(from, "b__two.nlsave"), "2");
        let calls = 0;
        interceptCopy((copy) => {
            calls += 1;
            if (calls === 2) {
                throw new Error("disk full");
            }
            copy();
        });
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow("disk full");
        expect(list(from)).toEqual(["a__one.nlsave", "b__two.nlsave"]);
        expect(list(to)).toEqual([]);
    });

    it("rolls back committed saves and backups when a later publication fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        backup(path.join(from, "backups", "a__one-20261201.nlsave"), "old backup a");
        backup(path.join(from, "backups", "b__two-20261201.nlsave"), "old backup b");
        const oldBackupA = read(path.join(from, "backups", "a__one-20261201.nlsave"));
        write(path.join(to, "a__one.nlsave"), "target a");
        write(path.join(to, "backups", "a__one-20261201.nlsave"), "target backup a");
        write(path.join(to, "notes.txt"), "unrelated");
        const originalFrom = snapshot(from);
        const originalTo = snapshot(to);
        const realLink = fs.linkSync;
        let calls = 0;
        vi.spyOn(fs, "linkSync").mockImplementation((...args: Parameters<typeof fs.linkSync>) => {
            calls += 1;
            if (calls === 4) {
                throw new Error("publication failed");
            }
            realLink(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow("publication failed");
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual({
            ...originalTo,
            ...rolledBack({ "b__two.nlsave": "old b" }),
            ...rolledBack({ "a__one-relocated-T.nlsave": "old a", "a__one-20261201-2.nlsave": oldBackupA }, "backups"),
        });
    });

    it("restores replaced target saves and removes a newly created backups directory when publication fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        backup(path.join(from, "backups", "a__one-20261201.nlsave"), "old backup");
        write(path.join(to, "a__one.nlsave"), "target a");
        write(path.join(to, "b__two.nlsave"), "target b");
        const originalFrom = snapshot(from);
        const originalTo = snapshot(to);
        const realLink = fs.linkSync;
        let calls = 0;
        vi.spyOn(fs, "linkSync").mockImplementation((...args: Parameters<typeof fs.linkSync>) => {
            calls += 1;
            if (calls === 4) {
                throw new Error("publication failed");
            }
            realLink(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T")).toThrow("publication failed");
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual({ ...originalTo, ...rolledBack({ "a__one.nlsave": "old a" }) });
    });

    it("cleans up a partial copy when staging fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        const originalFrom = snapshot(from);
        const originalTo = snapshot(to);
        let calls = 0;
        interceptCopy((copy) => {
            calls += 1;
            if (calls === 2) {
                copy(2);
                throw new Error("disk full");
            }
            copy();
        });

        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow("disk full");
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual(originalTo);
    });

    it("removes a committed copy when the first rollback attempt fails", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        write(path.join(to, "a__one.nlsave"), "target a");
        const originalFrom = snapshot(from);
        const originalTo = snapshot(to);
        let reversing = false;
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((...args) => {
            if (String(args[1]) === path.join(to, "b__two.nlsave")) {
                reversing = true;
                throw new Error("commit failed");
            }
            link(...args);
        });
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (reversing && String(args[0]) === path.join(to, "a__one.nlsave") && String(args[1]).endsWith(".recovery")) {
                reversing = false;
                throw new Error("reverse failed");
            }
            realRename(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T"))
            .toThrow(/commit failed.*reverse failed/);
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual({ ...originalTo, ...rolledBack({ "a__one.nlsave": "old a" }) });
    });

    it("continues rollback and reports failures when a committed file cannot be removed", () => {
        write(path.join(from, "a__one.nlsave"), "old a");
        write(path.join(from, "b__two.nlsave"), "old b");
        write(path.join(from, "c__three.nlsave"), "old c");
        write(path.join(to, "b__two.nlsave"), "target b");
        write(path.join(to, "backups", "other.nlsave"), "other backup");
        const relocated = path.join(to, "backups", "b__two-relocated-T.nlsave");
        const originalFrom = snapshot(from);
        let attempts = 0;
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((...args) => {
            if (String(args[1]) === path.join(to, "c__three.nlsave")) {
                throw new Error("commit failed");
            }
            link(...args);
        });
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[0]) === relocated) {
                throw new Error(attempts++ === 0 ? "restore failed" : "remove failed");
            }
            realRename(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T"))
            .toThrow(/commit failed.*restore failed.*remove failed/);
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual({
            ...rolledBack({ "a__one.nlsave": "old a" }),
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
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((...args) => {
            if (String(args[1]) === path.join(to, "b__two.nlsave")) {
                throw new Error("commit failed");
            }
            link(...args);
        });
        const realRename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[0]) === replaced) {
                throw new Error("restore failed");
            }
            realRename(...args);
        });

        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T"))
            .toThrow(/commit failed.*restore failed/);
        expect(snapshot(from)).toEqual(originalFrom);
        expect(snapshot(to)).toEqual({
            ...rolledBack({ "a__one.nlsave": "old a" }),
            "backups/": null,
            "backups/a__one-replaced-T.nlsave": "target a",
        });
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
    it("removes leftovers of interrupted moves and imports", () => {
        write(path.join(from, ".a__one.nlsave.ab12cd34.relocating"), "partial");
        write(path.join(from, "backups", ".x.nlsave.00000000.relocating"), "partial");
        write(path.join(from, ".import-12345678-1234-1234-1234-123456789abc.tmp"), "partial import");
        write(path.join(from, "backups", ".import-backup.tmp"), "partial backup import");
        write(path.join(from, "a__one.nlsave"), "1");
        removeStaleTemporaries(from);
        expect(list(from)).toEqual(["a__one.nlsave", "backups"]);
        expect(list(path.join(from, "backups"))).toEqual([]);
    });

    it("retains temporaries while another process holds the backups directory lock", () => {
        write(path.join(from, ".a__one.nlsave.ab12cd34.relocating"), "partial");
        write(path.join(from, "backups", ".x.nlsave.00000000.relocating"), "partial");
        fs.writeFileSync(path.join(from, "backups", ".nlplayer-lock"), JSON.stringify({
            pid: 999999, token: "other-writer", startedAt: Date.now(),
        }));
        removeStaleTemporaries(from);
        expect(fs.readFileSync(path.join(from, ".a__one.nlsave.ab12cd34.relocating"), "utf8")).toBe("partial");
        expect(fs.readFileSync(path.join(from, "backups", ".x.nlsave.00000000.relocating"), "utf8")).toBe("partial");
        expect(fs.existsSync(path.join(from, ".nlplayer-lock"))).toBe(false);
    });
});

describe("backup ownership during relocation", () => {
    it.each(["a__one-20261201.nlsave.tmp", ".x.nlsave.00000000.relocating", "unknown.nlsave"])("retains unresolved %s", name => {
        write(path.join(from, ".a__one.nlsave.ab12cd34.relocating"), "partial");
        write(path.join(from, "backups", name), "private");
        const before = snapshot(from);
        expect(() => planRelocation(from, to)).toThrow(SaveStoreError);
        expect(snapshot(from)).toEqual(before);
        expect(list(to)).toEqual([]);
    });

    it("retains a replacement backup after planning", () => {
        const file = path.join(from, "backups", "a__one-20261201.nlsave");
        backup(file, "first");
        const plan = planRelocation(from, to);
        const other = path.join(root, "second.nlsave");
        backup(other, "second");
        fs.renameSync(other, file);
        expect(() => relocateSaves(plan, "keepTarget", "T")).toThrow(SaveStoreError);
        expect(backup(file)).toBe("second");
        expect(list(to)).toEqual([]);
    });
});

describe("relocation races", () => {
    const name = "game.nlsave";

    it.each([name, "backups/a__one-20261201.nlsave"])("publishes %s without overwriting a last-moment arrival", file => {
        const destination = path.join(to, file);
        const isBackup = file.startsWith("backups/");
        if (isBackup) backup(path.join(from, file), "mine");
        else write(path.join(from, file), "mine");
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((...args) => {
            if (args[1] === destination) fs.writeFileSync(destination, "late", { flag: "wx" });
            link(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow(/EEXIST/);
        expect(isBackup ? read(destination) : read(destination)).toBe("late");
        expect(isBackup ? backup(path.join(from, file)) : read(path.join(from, file))).toBe("mine");
    });

    it.each(["late.nlsave", "backups/late.dat"])("rejects %s added to the source during staging", file => {
        write(path.join(from, name), "mine");
        interceptCopy((copy) => {
            copy();
            write(path.join(from, file), "late");
        }, true);
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow(/directory changed/);
        expect(read(path.join(from, name))).toBe("mine");
        expect(read(path.join(from, file))).toBe("late");
        expect(snapshot(to)).toEqual({});
    });

    it.each(["source", "confirmed target", "rollback"])("preserves a rewrite at the %s rename", phase => {
        const source = path.join(from, name);
        const target = path.join(to, name);
        write(source, "mine");
        if (phase === "confirmed target") write(target, "old");
        const rename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args) => {
            if (args[0] === (phase === "source" ? source : target)) write(String(args[0]), "late");
            rename(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T", () => {
            throw new Error("settings failed");
        })).toThrow(/changed/);
        expect(snapshot(from)).toEqual({ [name]: phase === "source" ? "late" : "mine" });
        expect(snapshot(to)).toEqual(phase === "source" ? rolledBack({ [name]: "mine" }) : { [name]: "late" });
    });

    it.each(["source", "target"])("aborts if the %s becomes unreadable after publication", side => {
        write(path.join(from, name), "mine");
        const readDir = fs.readdirSync;
        vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
            if (args[0] === (side === "source" ? from : to) && fs.existsSync(path.join(to, name))) {
                throw Object.assign(new Error("EIO"), { code: "EIO" });
            }
            return readDir(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow(/EIO/);
        expect(snapshot(from)).toEqual({ [name]: "mine" });
        expect(snapshot(to)).toEqual(rolledBack({ [name]: "mine" }));
    });

    it("keeps the original backup if the active name is reclaimed during replacement", () => {
        const active = path.join(to, name);
        write(path.join(from, name), "mine");
        write(active, "old");
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((...args) => {
            if (args[1] === active) fs.writeFileSync(active, "late", { flag: "wx" });
            link(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T")).toThrow(/EEXIST/);
        expect(snapshot(from)).toEqual({ [name]: "mine" });
        expect(snapshot(to)).toEqual({
            [name]: "late", "backups/": null, "backups/game-replaced-T.nlsave": "old",
        });
    });

    it("restores the original if its backup changes during rollback", () => {
        const active = path.join(to, name);
        const backup = path.join(to, "backups", "game-replaced-T.nlsave");
        write(path.join(from, name), "mine");
        write(active, "old");
        const rename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args) => {
            if (args[0] === backup) write(backup, "late");
            rename(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T", () => {
            throw new Error("settings failed");
        })).toThrow(/settings failed.*changed/);
        expect(snapshot(from)).toEqual({ [name]: "mine" });
        const folder = list(to).find(entry => entry.startsWith("Recovered rolled back saves-"));
        expect(folder).toBeDefined();
        expect(snapshot(to)).toEqual({
            [`${folder}/`]: null, [`${folder}/${name}.recovery`]: "mine",
            [name]: "old", "backups/": null, "backups/game-replaced-T.nlsave": "late",
        });
    });

    it("retains an edit through an open source handle during the settings commit", () => {
        const source = path.join(from, name);
        write(source, "mine");
        const fd = fs.openSync(source, "r+");
        try {
            expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T", beforeCommit => {
                beforeCommit();
                fs.writeSync(fd, "late");
            })).toThrow(/Could not remove .*\.recovery.*changed/);
        } finally {
            fs.closeSync(fd);
        }
        const files = list(from);
        expect(files).toEqual([expect.stringMatching(/\.recovery$/)]);
        expect(read(path.join(from, files[0]!))).toBe("late");
        expect(snapshot(to)).toEqual({ [name]: "mine", "backups/": null });
    });

    it.each(["keepTarget", "replaceTarget"] as const)("rejects a changed or missing conflict for %s", policy => {
        write(path.join(from, name), "mine");
        const target = path.join(to, name);
        write(target, "old");
        const plan = planRelocation(from, to);
        write(target, "new");
        expect(() => relocateSaves(plan, policy, "T")).toThrow();
        expect(snapshot(to)).toEqual({ [name]: "new" });
        const next = planRelocation(from, to);
        fs.unlinkSync(target);
        expect(() => relocateSaves(next, policy, "T")).toThrow();
        expect(snapshot(to)).toEqual({});
        expect(snapshot(from)).toEqual({ [name]: "mine" });
    });

    it("refuses a target that appears while the source is being copied", () => {
        write(path.join(from, name), "mine");
        interceptCopy((copy) => {
            copy();
            write(path.join(to, name), "late");
        }, true);
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow();
        expect(snapshot(to)).toEqual({ [name]: "late" });
        expect(snapshot(from)).toEqual({ [name]: "mine" });
    });

    it("checks a confirmed replacement again after staging", () => {
        write(path.join(from, name), "mine");
        const target = path.join(to, name);
        write(target, "old");
        interceptCopy((copy) => {
            copy();
            write(target, "new");
        }, true);
        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T")).toThrow();
        expect(snapshot(to)).toEqual({ [name]: "new" });
        expect(snapshot(from)).toEqual({ [name]: "mine" });
    });

    it.each(["change", "remove"])("recovers the original target after backup %s", race => {
        write(path.join(from, name), "mine");
        const active = path.join(to, name);
        const backup = path.join(to, "backups", "game-replaced-T.nlsave");
        write(active, "old");
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((...args) => {
            link(...args);
            if (args[1] === active && String(args[0]).endsWith(".relocating")) {
                if (race === "remove") fs.unlinkSync(backup);
                else write(backup, "new");
            }
        });
        expect(() => relocateSaves(planRelocation(from, to), "replaceTarget", "T")).toThrow();
        expect(snapshot(from)).toEqual({ [name]: "mine" });
        expect(snapshot(to)).toEqual({
            ...rolledBack({ [name]: "mine" }), [name]: "old",
            ...(race === "remove" ? {} : { "backups/": null, "backups/game-replaced-T.nlsave": "new" }),
        });
    });

    it("rechecks the next destination before deleting its source", () => {
        const first = path.join(from, "a.nlsave");
        const second = path.join(from, "b.nlsave");
        write(first, "first");
        write(second, "second");
        const rename = fs.renameSync;
        const spy = vi.spyOn(fs, "renameSync").mockImplementation((...args) => {
            rename(...args);
            if (args[0] === first) write(path.join(to, "b.nlsave"), "late");
        });
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow();
        expect(spy.mock.calls.some(([file]) => file === second)).toBe(false);
        expect(snapshot(from)).toEqual({ "a.nlsave": "first", "b.nlsave": "second" });
        expect(snapshot(to)).toEqual({ ...rolledBack({ "a.nlsave": "first" }), "b.nlsave": "late" });
    });

    it.each(["change", "remove", "backup", "kept"])("detects %s after publication before source cleanup", race => {
        write(path.join(from, name), "mine");
        const active = path.join(to, name);
        const backup = path.join(to, "backups", "game-relocated-T.nlsave");
        const conflict = race === "backup" || race === "kept";
        if (conflict) write(active, "old");
        let injected = false;
        function afterPublish(file: fs.PathLike): void {
            if (file !== (conflict ? backup : active) || injected) return;
            injected = true;
            if (race === "remove") fs.unlinkSync(active);
            else write(race === "backup" ? backup : active, "late");
        }
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((...args) => {
            link(...args);
            afterPublish(args[1]);
        });

        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow();
        expect(injected).toBe(true);
        expect(snapshot(from)).toEqual({ [name]: "mine" });
        if (race === "backup") {
            expect(snapshot(to)).toEqual({ [name]: "old", "backups/": null, "backups/game-relocated-T.nlsave": "late" });
        } else if (race === "kept") {
            expect(snapshot(to)).toEqual({
                [name]: "late", ...rolledBack({ "game-relocated-T.nlsave": "mine" }, "backups"),
            });
        } else {
            expect(snapshot(to)).toEqual(race === "remove" ? {} : { [name]: "late" });
        }
    });
});

describe("partial source cleanup", () => {
    it("fails if removal returns with the source still present", () => {
        const source = path.join(from, "a.nlsave");
        write(source, "mine");
        const rename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args) => {
            if (args[0] !== source) rename(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow();
        expect(snapshot(from)).toEqual({ "a.nlsave": "mine" });
        expect(snapshot(to)).toEqual(rolledBack({ "a.nlsave": "mine" }));
    });

    it("retains both versions if the first source is recreated during a later delete failure", () => {
        const first = path.join(from, "a.nlsave");
        const second = path.join(from, "b.nlsave");
        write(first, "first");
        write(second, "second");
        const rename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args) => {
            if (args[0] === second) {
                write(first, "concurrent");
                throw new Error("busy");
            }
            rename(...args);
        });
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow(/busy/);
        expect(snapshot(from)).toEqual({ "a.nlsave": "concurrent", "b.nlsave": "second" });
        expect(read(path.join(to, "a.nlsave"))).toBe("first");
        expect(list(to).some(file => file.endsWith(".relocating"))).toBe(false);
    });
});

describe("save cleanup", () => {
    it.each([false, true])("retains the captured replacement when the shared name is reclaimed (%s)", busy => {
        const file = path.join(from, "save.recovery");
        const archive = path.join(to, "archive");
        write(file, "original");
        fs.linkSync(file, archive);
        const owner = fs.statSync(file, { bigint: true });
        const rename = fs.renameSync;
        let captured = "";
        vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
            if (source !== file) return rename(source, destination);
            replaceInChild(file, "replacement");
            rename(source, destination);
            captured = String(destination);
            if (busy) fs.writeFileSync(file, "new", { flag: "wx" });
        });
        expect(() => captureFile(file, slot => {
            if (!sameObject(slot, owner)) throw new Error("Replacement");
        })).toThrow(/Replacement/);
        expect(captured).toBeTruthy();
        expect(read(archive)).toBe("original");
        expect(read(file)).toBe(busy ? "new" : "replacement");
        if (busy) expect(read(captured)).toBe("replacement");
    });

    it("keeps both files if another writer claims a recovery destination", () => {
        const file = path.join(from, "temporary");
        const destination = path.join(from, "save.recovery");
        write(file, "original");
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((source, target) => {
            if (target === destination) fs.writeFileSync(destination, "new", { flag: "wx" });
            link(source, target);
        });
        expect(() => captureFile(file, () => {}, { destination })).toThrow(/EEXIST/);
        expect(read(file)).toBe("original");
        expect(read(destination)).toBe("new");
    });

    it("checks the captured inode again after validation", () => {
        const file = path.join(from, "temporary");
        write(file, "original");
        expect(() => captureFile(file, slot => replaceInChild(slot, "new"))).toThrow(/File changed/);
        expect(read(file)).toBe("new");
    });

    it("does not relocate saves while another process holds the source directory lock", () => {
        const name = "a__one.nlsave";
        write(path.join(from, name), "mine");
        fs.writeFileSync(path.join(from, ".nlplayer-lock"), JSON.stringify({
            pid: 999999, token: "other-writer", startedAt: Date.now(),
        }));
        expect(() => relocateSaves(planRelocation(from, to), "keepTarget", "T")).toThrow(/Another NarraLeaf operation/);
        expect(read(path.join(from, name))).toBe("mine");
        expect(fs.existsSync(path.join(to, name))).toBe(false);
        expect(fs.existsSync(path.join(to, ".nlplayer-lock"))).toBe(false);
    });
});
