import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onRetention } from "./custody";
import { LibraryStateStore, SettingsStore, SettingsUnconfirmedError } from "./state";

let dir: string;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nlplayer-state-"));
});

afterEach(() => {
    onRetention(() => {});
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("SettingsStore", () => {
    it("turns live tiles on by default and keeps an explicit choice", () => {
        const file = path.join(dir, "settings.json");
        expect(new SettingsStore(file).get().liveTiles).toBe(true);
        new SettingsStore(file).update({ liveTiles: false });
        expect(new SettingsStore(file).get()).toEqual({ defaultLaunchMode: "start", theme: "system", liveTiles: false });
    });

    it("falls back to the default for a malformed value", () => {
        const file = path.join(dir, "settings.json");
        fs.writeFileSync(file, JSON.stringify({ liveTiles: "yes", theme: "dark" }));
        expect(new SettingsStore(file).get()).toMatchObject({ liveTiles: true, theme: "dark" });
    });
});

describe("SettingsStore save directory", () => {
    it("persists a chosen directory without exposing it as a page setting", () => {
        const file = path.join(dir, "settings.json");
        const chosen = path.join(dir, "Synced Saves");
        const store = new SettingsStore(file);
        expect(store.getSavesDirectory()).toBeNull();
        store.setSavesDirectory(chosen);
        store.update({ theme: "dark" });
        const reopened = new SettingsStore(file);
        expect(reopened.getSavesDirectory()).toBe(chosen);
        expect(reopened.get()).not.toHaveProperty("savesDirectory");
        reopened.setSavesDirectory(null);
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).not.toHaveProperty("savesDirectory");
    });

    it.each([
        ["relative", "saves"],
        ["non-string", 42],
    ])("preserves a settings file with a %s saves directory and reports recovery", (_label, value) => {
        const file = path.join(dir, "settings.json");
        const original = JSON.stringify({ theme: "dark", savesDirectory: value }, null, 2);
        fs.writeFileSync(file, original);
        const store = new SettingsStore(file);
        const recovery = store.getRecovery();
        expect(store.getSavesDirectory()).toBeNull();
        expect(recovery).toMatchObject({ recoveredSavesDirectory: null });
        expect(fs.readFileSync(recovery!.backupPath, "utf-8")).toBe(original);
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({ theme: "dark" });
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).not.toHaveProperty("savesDirectory");
    });
});

describe("SettingsStore recovery", () => {
    it("keeps a corrupt backup and recovers a readable custom save directory", () => {
        const file = path.join(dir, "launcher-settings.json");
        const chosen = path.join(dir, "Synced Saves");
        const original = `{"defaultLaunchMode":"quickStart","theme":"dark","liveTiles":false,"savesDirectory":${JSON.stringify(chosen)},"booth":`;
        fs.writeFileSync(file, original);

        const store = new SettingsStore(file);
        const recovery = store.getRecovery();
        expect(recovery).not.toBeNull();
        expect(recovery?.recoveredSavesDirectory).toBe(chosen);
        expect(store.getSavesDirectory()).toBe(chosen);
        expect(fs.readFileSync(recovery!.backupPath, "utf-8")).toBe(original);
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({ savesDirectory: chosen });

        const reopened = new SettingsStore(file);
        expect(reopened.getRecovery()).toBeNull();
        expect(reopened.getSavesDirectory()).toBe(chosen);
    });

    it("keeps an unrecoverable corrupt settings backup and reports recovery once", () => {
        const file = path.join(dir, "launcher-settings.json");
        const original = "{ not valid json";
        fs.writeFileSync(file, original);

        const store = new SettingsStore(file);
        const recovery = store.getRecovery();
        expect(recovery?.recoveredSavesDirectory).toBeNull();
        expect(fs.readFileSync(recovery!.backupPath, "utf-8")).toBe(original);
        expect(store.get()).toMatchObject({ defaultLaunchMode: "start", theme: "system", liveTiles: true });

        store.update({ theme: "dark" });
        expect(fs.readFileSync(recovery!.backupPath, "utf-8")).toBe(original);
        expect(fs.readdirSync(dir).filter(name => name.includes(".corrupt-"))).toHaveLength(1);
        expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({ theme: "dark" });
        expect(new SettingsStore(file).getRecovery()).toBeNull();
    });
});

describe("LibraryStateStore layout", () => {
    it("starts without a stored layout", () => {
        expect(new LibraryStateStore(path.join(dir, "library.json")).getLayout()).toBeNull();
    });

    it("stores the layout next to per-game state and reads it back", () => {
        const file = path.join(dir, "library.json");
        const store = new LibraryStateStore(file);
        store.recordLaunch("@x/1", "2026-12-03T00:00:00.000Z");
        const layout = { groups: [{ id: "a", name: "Playing", tiles: [{ gameId: "@x/1", size: "wide" as const }] }] };
        store.setLayout(layout);
        const reopened = new LibraryStateStore(file);
        expect(reopened.getLayout()).toEqual(layout);
        expect(reopened.get("@x/1").launchCount).toBe(1);
    });

    it("keeps the layout when the games map is damaged", () => {
        const file = path.join(dir, "library.json");
        const layout = { groups: [{ id: "a", name: "", tiles: [{ gameId: "@x/1", size: "small" }] }] };
        fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, games: "broken", layout }));
        expect(new LibraryStateStore(file).getLayout()).toEqual(layout);
    });
});

describe("settings persistence failures", () => {
    it("keeps the previous in-memory directory and removes the temporary after a failed rename", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.setSavesDirectory(dir);
        const original = fs.readFileSync(file);
        vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw Object.assign(new Error("locked"), { code: "EEXIST" }); });
        expect(() => store.setSavesDirectory(null)).toThrow("locked");
        expect.soft(store.getSavesDirectory()).toBe(dir);
        expect(fs.readFileSync(file)).toEqual(original);
        expect(fs.readdirSync(dir)).toEqual(["settings.json"]);
    });
});

function expectCustody(files: string[], settings = true) {
    const directories = [...new Set(files.map(file => path.dirname(file)))];
    expect(fs.readdirSync(dir).sort()).toEqual([
        ...(settings ? ["settings.json"] : []), ...directories.map(folder => path.basename(folder)),
    ].sort());
    for (const folder of directories) {
        expect(path.basename(folder)).toMatch(/^\.cleanup-/);
        if (process.platform !== "win32") expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
        expect(fs.readdirSync(folder).sort()).toEqual(["marker.json", ...files.filter(file => path.dirname(file) === folder)
            .map(file => path.basename(file))].sort());
        expect(JSON.parse(fs.readFileSync(path.join(folder, "marker.json"), "utf8")).purpose).toBe("preserved");
    }
}

describe("settings cleanup", () => {
    it.each([
        "link after", "unlink after", "lookup 1", "lookup 2", "lookup 3", "lookup 4",
        "rename before", "rename after", "unlink before", "final unlink before", "final unlink after",
        "persistent lookup", "replacement", "edit", "reclaim",
    ])("reconciles the discard after %s", fault => {
        const settings = path.join(dir, "settings.json");
        const store = new SettingsStore(settings);
        store.setSavesDirectory(dir);
        const original = fs.readFileSync(settings);
        const next = path.join(dir, "next");
        const { renameSync, linkSync, unlinkSync, lstatSync } = fs;
        let discard = "";
        let owner: fs.Stats | undefined;
        let bytes: Buffer | undefined;
        let publication: { dev: number; ino: number; nlink: number; bytes: Buffer } | undefined;
        let lookups = 0;
        let failures = 0;
        let isolations = 0;
        let retained: { dev: number; ino: number; bytes: Buffer } | undefined;
        function remember() {
            const { dev, ino } = lstatSync(discard);
            retained = { dev, ino, bytes: fs.readFileSync(discard) };
        }
        function fail(): never {
            failures++;
            throw Object.assign(new Error(`EIO ${fault}`), { code: "EIO" });
        }
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (from === discard && !failures && fault === "rename before") fail();
            renameSync(from, to);
            if (from !== discard) return;
            isolations++;
            if (!failures && fault === "rename after") fail();
            if (fault === "reclaim") {
                fs.writeFileSync(discard, "claimed", { flag: "wx" });
                remember();
            }
        });
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === settings && String(from).endsWith(".tmp")) {
                owner = lstatSync(from);
                bytes = fs.readFileSync(from);
                throw new Error("install refused");
            }
            linkSync(from, to);
            if (discard || !String(to).endsWith(".discard")) return;
            discard = String(to);
            const { dev, ino, nlink } = lstatSync(discard);
            publication = { dev, ino, nlink, bytes: fs.readFileSync(discard) };
            if (fault === "replacement") {
                const other = path.join(dir, "other");
                fs.writeFileSync(other, publication.bytes, { flag: "wx" });
                renameSync(other, discard);
                remember();
            }
            if (fault === "persistent lookup") remember();
            if (["link after", "replacement", "edit", "reclaim"].includes(fault)) fail();
        });
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if (discard && args[0] === discard) {
                if (fault === "persistent lookup" || fault === `lookup ${++lookups}`) fail();
            }
            return lstatSync(...args);
        });
        vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
            if (!discard || !String(file).endsWith(".held")) return unlinkSync(file);
            const phase = isolations ? "final unlink" : "unlink";
            if (!failures && fault === `${phase} before`) fail();
            unlinkSync(file);
            if (!failures && fault === `${phase} after`) fail();
            if (!isolations && fault === "edit") {
                fs.writeFileSync(discard, "external edit");
                remember();
            }
        });
        let message = "";
        try {
            store.setSavesDirectory(next);
        } catch (error) {
            message = String(error);
        }
        vi.restoreAllMocks();
        expect(message).toContain("install refused");
        expect(message).toContain(`EIO ${fault}`);
        expect(owner?.nlink).toBe(1);
        expect(isolations).toBe(["replacement", "persistent lookup"].includes(fault) ? 0 : 1);
        expect(publication).toEqual({ dev: owner!.dev, ino: owner!.ino, nlink: 2, bytes });
        expect(discard).toMatch(/\.discard$/);
        if (fault === "persistent lookup") expect(failures).toBeGreaterThan(0);
        else expect(failures).toBe(1);
        expect(fs.readFileSync(settings)).toEqual(original);
        expect(store.getSavesDirectory()).toBe(dir);
        expect(new SettingsStore(settings).getSavesDirectory()).toBe(dir);
        expect(!!retained).toBe(["persistent lookup", "replacement", "edit", "reclaim"].includes(fault));
        expectCustody(retained ? [discard] : []);
        if (retained) {
            expect(message).toContain(discard);
            expect(retained.ino === owner!.ino).toBe(fault === "edit" || fault === "persistent lookup");
            expect(lstatSync(discard)).toMatchObject({ dev: retained.dev, ino: retained.ino, nlink: 1 });
            expect(fs.readFileSync(discard)).toEqual(retained.bytes);
        }
        store.setSavesDirectory(next);
        expect(new SettingsStore(settings).getSavesDirectory()).toBe(next);
    });

    it.each([
        "lookup", "late lookup", "temp claim", "temp swap", "discard claim", "discard swap",
        "discard edit", "discard reclaim", "discard lookup", "both claimed",
    ])("rolls back a complete settings write with %s", fault => {
        const settings = path.join(dir, "settings.json");
        const store = new SettingsStore(settings);
        store.setSavesDirectory(dir);
        const original = fs.readFileSync(settings);
        const next = path.join(dir, "next");
        const { renameSync, linkSync, lstatSync } = fs;
        let temporary = "";
        let discard = "";
        let owner = 0;
        let published = false;
        let failures = 0;
        const retained = new Map<string, { ino: number; bytes: Buffer }>();
        function remember(file: string) {
            retained.set(file, { ino: lstatSync(file).ino, bytes: fs.readFileSync(file) });
        }
        function claim(file: string) {
            fs.writeFileSync(file, "claimed", { flag: "wx" });
            remember(file);
        }
        function swap(file: string) {
            const other = path.join(dir, "other");
            fs.writeFileSync(other, fs.readFileSync(file), { flag: "wx" });
            renameSync(other, file);
            remember(file);
        }
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (from === temporary && fault === "temp swap") swap(temporary);
            if (from === discard && fault === "discard swap") swap(discard);
            if (from === discard && fault === "discard edit") {
                fs.writeFileSync(discard, "external edit");
                remember(discard);
            }
            renameSync(from, to);
            if (from === temporary && ["temp claim", "both claimed"].includes(fault)) claim(temporary);
            if (from === discard && fault === "discard reclaim") claim(discard);
        });
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === settings && String(from).endsWith(".tmp")) {
                temporary = String(from);
                owner = lstatSync(from).ino;
                throw new Error("install refused");
            }
            if (!String(to).endsWith(".discard") || discard) return linkSync(from, to);
            discard = String(to);
            if (fault === "discard claim") claim(discard);
            linkSync(from, to);
            published = true;
            if (fault === "discard lookup") remember(discard);
            if (fault === "both claimed") swap(discard);
        });
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if ((args[0] === temporary && temporary && !failures && (fault !== "late lookup" || published)) ||
                (args[0] === discard && published && fault === "discard lookup")) {
                failures++;
                throw Object.assign(new Error(`EIO at ${args[0]}`), { code: "EIO" });
            }
            return lstatSync(...args);
        });
        let message = "";
        try {
            store.setSavesDirectory(next);
        } catch (error) {
            message = String(error);
        }
        vi.restoreAllMocks();
        expect(owner).toBeGreaterThan(0);
        if (fault === "temp swap") expect(discard).toBe("");
        else expect(discard).toMatch(/\.discard$/);
        expect(published).toBe(fault !== "discard claim" && fault !== "temp swap");
        expect(failures).toBeGreaterThan(0);
        expect(message).toContain("install refused");
        expect(message).toContain("EIO");
        expect(message).toContain(temporary);
        expect(store.getSavesDirectory()).toBe(dir);
        expect(fs.readFileSync(settings)).toEqual(original);
        expect(new SettingsStore(settings).getSavesDirectory()).toBe(dir);
        expect(retained.size).toBe(fault === "both claimed" ? 2 : fault.endsWith("lookup") && fault !== "discard lookup" ? 0 : 1);
        expectCustody([...retained.keys()]);
        for (const [file, saved] of retained) {
            expect(message).toContain(file);
            expect(saved.ino === owner).toBe(fault === "discard edit" || fault === "discard lookup");
            expect(lstatSync(file)).toMatchObject({ ino: saved.ino, nlink: 1 });
            expect(fs.readFileSync(file)).toEqual(saved.bytes);
        }
    });

    it("retains an empty replacement when the descriptor cannot be identified", () => {
        const settings = path.join(dir, "settings.json");
        const store = new SettingsStore(settings);
        const { openSync, fstatSync } = fs;
        let temporary = "";
        let target = -1;
        let failures = 0;
        let owner = 0;
        let replacement = 0;
        vi.spyOn(fs, "openSync").mockImplementation((...args) => {
            const fd = openSync(...args);
            if (args[1] === "wx" && String(args[0]).endsWith(".tmp")) {
                target = fd;
                temporary = String(args[0]);
                owner = fstatSync(fd).ino;
                const other = path.join(dir, "other");
                fs.writeFileSync(other, "");
                replacement = fs.statSync(other).ino;
                fs.renameSync(other, temporary);
            }
            return fd;
        });
        vi.spyOn(fs, "fstatSync").mockImplementation((...args) => {
            if (args[0] === target) {
                failures++;
                throw new Error("identity unavailable");
            }
            return fstatSync(...args);
        });
        let message = "";
        try {
            store.setSavesDirectory(dir);
        } catch (error) {
            message = String(error);
        }
        expect(failures).toBeGreaterThan(0);
        expect(owner).not.toBe(replacement);
        expect(fs.statSync(temporary).ino).toBe(replacement);
        expect(message).toContain(temporary);
        expect(message).toContain("identity unavailable");
        vi.restoreAllMocks();
        store.setSavesDirectory(dir);
        expect(fs.statSync(temporary).ino).toBe(replacement);
        expect(fs.readFileSync(temporary).length).toBe(0);
    });

    it.each(["owned", "short", "swap", "edit", "claim", "denied", "noop"])("handles a failed settings write with %s", fault => {
        const settings = path.join(dir, "settings.json");
        const { writeFileSync, renameSync, unlinkSync, openSync } = fs;
        vi.spyOn(fs, "openSync").mockImplementation((...args) => {
            if (args[1] === "wx" && String(args[0]).endsWith(".tmp")) temporary = String(args[0]);
            return openSync(...args);
        });
        const store = new SettingsStore(settings);
        let temporary = "";
        let injected = false;
        let owner = 0;
        vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
            if (typeof args[0] !== "number") return writeFileSync(...args);
            writeFileSync(args[0], "partial");
            owner = fs.fstatSync(args[0]).ino;
            if (fault === "short") {
                injected = true;
                return;
            }
            if (fault === "owned") injected = true;
            throw new Error("write failed");
        });
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (from !== temporary || injected) return renameSync(from, to);
            if (fault === "swap") {
                const other = path.join(dir, "other");
                writeFileSync(other, "partial", { flag: "wx" });
                renameSync(other, from);
                injected = true;
            }
            if (fault === "edit") {
                fs.chmodSync(from, 0o600);
                writeFileSync(from, "foreign");
                injected = true;
            }
            renameSync(from, to);
            if (fault === "claim") {
                writeFileSync(from, "claim", { flag: "wx" });
                injected = true;
            }
        });
        vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
            if (!injected && String(file).endsWith(".held") && (fault === "denied" || fault === "noop")) {
                injected = true;
                if (fault === "denied") throw new Error("unlink denied");
                return;
            }
            unlinkSync(file);
        });
        let message = "";
        try {
            store.setSavesDirectory(dir);
        } catch (error) {
            message = String(error);
        }
        expect(injected).toBe(true);
        expect(message).toContain(fault === "short" ? "Incomplete settings write" : "write failed");
        expect(store.getSavesDirectory()).toBeNull();
        if (["owned", "short", "denied", "noop"].includes(fault)) {
            if (fault === "denied") expect(message).toContain("unlink denied");
            if (fault === "noop") expect(message).toContain("Unexpected removal");
            expect(fs.readdirSync(dir)).toEqual([]);
        } else {
            expect(message).toContain(temporary);
            expectCustody([temporary], false);
            const expected = fault === "edit" ? "foreign" : fault === "claim" ? "claim" : "partial";
            expect(fs.readFileSync(temporary, "utf8")).toBe(expected);
            expect(fs.statSync(temporary).ino === owner).toBe(!["swap", "claim"].includes(fault));
        }
        vi.restoreAllMocks();
        store.setSavesDirectory(dir);
        expect(new SettingsStore(settings).getSavesDirectory()).toBe(dir);
    });
});

describe("exclusive settings publication", () => {
    it.each(["same bytes", "same inode", "other writer", "first publication"])("rejects %s and reloads before saving", fault => {
        const file = path.join(dir, "settings.json");
        const old = path.join(dir, "old");
        const next = path.join(dir, "next");
        const store = new SettingsStore(file);
        if (fault !== "first publication") store.setSavesDirectory(old);
        const foreign = fault === "same bytes" ? fs.readFileSync(file) :
            Buffer.from(JSON.stringify({ theme: "dark", savesDirectory: path.join(dir, "external") }));
        if (fault === "other writer" || fault === "same bytes") {
            const replacement = path.join(dir, "replacement");
            fs.writeFileSync(replacement, foreign);
            fs.renameSync(replacement, file);
        } else fs.writeFileSync(file, foreign);
        const { dev, ino } = fs.statSync(file);
        const notify = vi.fn();
        onRetention(notify);
        expect(() => store.setSavesDirectory(next)).toThrow(SettingsUnconfirmedError);
        expect(fs.statSync(file)).toMatchObject({ dev, ino, nlink: 1 });
        expect(fs.readFileSync(file)).toEqual(foreign);
        expect(fs.readdirSync(dir)).toEqual(["settings.json"]);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining(`${file} (dev=${dev} ino=${ino}`));
        store.update({ liveTiles: false });
        const expected = JSON.parse(foreign.toString());
        expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
            theme: expected.theme, savesDirectory: expected.savesDirectory, liveTiles: false,
        });
    });

    it("restores exclusively after a prior link takes effect and reports an error", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.setSavesDirectory(dir);
        const original = fs.readFileSync(file);
        const { ino } = fs.statSync(file);
        const { linkSync } = fs;
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            linkSync(from, to);
            if (String(to).endsWith(".prior")) throw new Error("prior link EIO");
        });
        expect(() => store.update({ theme: "dark" })).toThrow(/prior link EIO/);
        expect(fs.statSync(file)).toMatchObject({ ino, nlink: 1 });
        expect(fs.readFileSync(file)).toEqual(original);
        expectCustody([]);
    });

    it("rejects new occupants and retains the prior without overwriting the winner", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.setSavesDirectory(dir);
        const original = fs.readFileSync(file);
        const owner = fs.statSync(file).ino;
        const next = path.join(dir, "external");
        const winner = JSON.stringify({ savesDirectory: next });
        const { linkSync } = fs;
        const notify = vi.fn();
        onRetention(notify);
        let prior = "";
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (String(to).endsWith(".prior")) prior = String(to);
            if (to === file && String(from).endsWith(".tmp")) fs.writeFileSync(file, winner, { flag: "wx" });
            linkSync(from, to);
        });
        let failure: unknown;
        try { store.setSavesDirectory(null); } catch (error) { failure = error; }
        expect(failure).toBeInstanceOf(SettingsUnconfirmedError);
        expect(String(failure)).toContain(prior);
        expect(fs.readFileSync(file, "utf8")).toBe(winner);
        expect(fs.readFileSync(prior)).toEqual(original);
        expect(fs.statSync(prior)).toMatchObject({ ino: owner, nlink: 1 });
        expectCustody([prior]);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining(prior));
        expect(store.getSavesDirectory()).toBe(next);
    });

    it.each([".tmp", ".held", ".discard"])("keeps and identifies the private name with an outside link at %s", suffix => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.setSavesDirectory(dir);
        const original = fs.readFileSync(file);
        const { linkSync, renameSync } = fs;
        const notify = vi.fn();
        onRetention(notify);
        const outside = path.join(dir, "linked");
        let claimed = "";
        function claim(name: string) {
            if (name.endsWith(suffix) && !claimed) {
                claimed = name;
                linkSync(name, outside);
            }
        }
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === file && String(from).endsWith(".tmp")) {
                claim(String(from));
                throw new Error("publication refused");
            }
            linkSync(from, to);
            if (String(to).endsWith(".discard")) claim(String(to));
        });
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            renameSync(from, to);
            if (String(from).endsWith(".tmp")) claim(String(to));
        });
        let message = "";
        try { store.setSavesDirectory(null); } catch (error) { message = String(error); }
        expect(claimed).toMatch(/\.cleanup-/);
        const stat = fs.lstatSync(outside, { bigint: true });
        const detail = `${claimed} (dev=${stat.dev} ino=${stat.ino} size=${stat.size} mtimeNs=${stat.mtimeNs})`;
        expect(message).toContain(detail);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining(detail));
        expect(fs.lstatSync(claimed, { bigint: true }).ino).toBe(stat.ino);
        expect(stat.nlink).toBeGreaterThanOrEqual(2n);
        expect(fs.readFileSync(file)).toEqual(original);
    });

    it.each(["lookup", "reserve", "before rename", "after rename", "before unlink", "after unlink"])(
        "clears a partial write despite one failure at %s", fault => {
            const file = path.join(dir, "settings.json");
            const store = new SettingsStore(file);
            store.setSavesDirectory(dir);
            const original = fs.readFileSync(file);
            const { writeFileSync, renameSync, unlinkSync, lstatSync, openSync } = fs;
            let partial = false;
            let failed = false;
            function inject(stage: string) {
                if (partial && !failed && fault === stage) {
                    failed = true;
                    throw Object.assign(new Error(`once ${stage}`), { code: "EIO" });
                }
            }
            vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
                if (typeof args[0] !== "number") return writeFileSync(...args);
                writeFileSync(args[0], "partial");
                partial = true;
                throw new Error("partial write");
            });
            vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
                if (String(args[0]).endsWith(".tmp")) inject("lookup");
                return lstatSync(...args);
            });
            vi.spyOn(fs, "openSync").mockImplementation((...args) => {
                if (args[1] === "wx+") inject("reserve");
                return openSync(...args);
            });
            vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
                inject("before rename");
                renameSync(from, to);
                inject("after rename");
            });
            vi.spyOn(fs, "unlinkSync").mockImplementation(name => {
                if (String(name).endsWith(".held")) inject("before unlink");
                unlinkSync(name);
                if (String(name).endsWith(".held")) inject("after unlink");
            });
            expect(() => store.setSavesDirectory(null)).toThrow(`once ${fault}`);
            expect(failed).toBe(true);
            expect(fs.readFileSync(file)).toEqual(original);
            expect(fs.readdirSync(dir)).toEqual(["settings.json"]);
        },
    );
});

describe("settings custody under contention", () => {
    it("reloads the directory after another writer replaces settings during a theme edit", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.setSavesDirectory(dir);
        const next = path.join(dir, "other");
        const replacement = path.join(dir, "new");
        const data = JSON.stringify({ savesDirectory: next, theme: "light" });
        fs.writeFileSync(replacement, data);
        fs.renameSync(replacement, file);
        expect(() => store.update({ theme: "dark" })).toThrow(SettingsUnconfirmedError);
        expect(store.getSavesDirectory()).toBe(next);
        expect(store.get().theme).toBe("light");
        expect(fs.readFileSync(file, "utf8")).toBe(data);
        expectCustody([]);
    });

    it("releases a moved partial despite a rename error and a new occupant of the temporary name", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.setSavesDirectory(dir);
        const original = fs.readFileSync(file);
        const notify = vi.fn();
        onRetention(notify);
        const { writeFileSync, renameSync } = fs;
        let reclaimed = "";
        let owner = 0;
        vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
            if (typeof args[0] !== "number") return writeFileSync(...args);
            writeFileSync(args[0], "partial");
            throw new Error("partial write");
        });
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            renameSync(from, to);
            if (!String(from).endsWith(".tmp")) return;
            reclaimed = String(from);
            writeFileSync(from, "claimed", { flag: "wx" });
            owner = fs.lstatSync(from).ino;
            throw new Error("late rename failure");
        });
        expect(() => store.setSavesDirectory(null)).toThrow(/late rename failure/);
        expect(reclaimed).toMatch(/\.tmp$/);
        expectCustody([reclaimed]);
        expect(fs.lstatSync(reclaimed)).toMatchObject({ ino: owner, nlink: 1 });
        expect(fs.readFileSync(reclaimed, "utf8")).toBe("claimed");
        expect(fs.readFileSync(file)).toEqual(original);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining(reclaimed));
    });

    it("leaves a linked discard and a replacement of its peer intact", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.setSavesDirectory(dir);
        const original = fs.readFileSync(file);
        const { linkSync, renameSync } = fs;
        const outside = path.join(dir, "external");
        const notify = vi.fn();
        onRetention(notify);
        let discard = "";
        let peer = "";
        let swap = 0;
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === file && String(from).endsWith(".tmp")) throw new Error("publication refused");
            linkSync(from, to);
            if (!String(to).endsWith(".discard")) return;
            peer = String(from);
            discard = String(to);
            linkSync(discard, outside);
            const replacement = path.join(dir, "replacement");
            fs.writeFileSync(replacement, "claimed");
            swap = fs.lstatSync(replacement).ino;
            renameSync(replacement, peer);
        });
        let message = "";
        try { store.setSavesDirectory(null); } catch (error) { message = String(error); }
        expect(discard).toMatch(/\.discard$/);
        expect(fs.readFileSync(file)).toEqual(original);
        expect(fs.lstatSync(discard)).toMatchObject({ ino: fs.lstatSync(outside).ino, nlink: 2 });
        expect(fs.lstatSync(peer)).toMatchObject({ ino: swap, nlink: 1 });
        expect(fs.readFileSync(peer, "utf8")).toBe("claimed");
        for (const name of [peer, discard]) {
            const s = fs.lstatSync(name, { bigint: true });
            const detail = `${name} (dev=${s.dev} ino=${s.ino} size=${s.size} mtimeNs=${s.mtimeNs})`;
            expect(message).toContain(detail);
            expect(notify).toHaveBeenCalledWith(expect.stringContaining(detail));
        }
    });
});

describe("cooperative settings lock", () => {
    it("refuses to publish while another process holds the settings directory lock", () => {
        const file = path.join(dir, "settings.json");
        const store = new SettingsStore(file);
        store.update({ theme: "dark" });
        const before = fs.readFileSync(file);
        fs.writeFileSync(path.join(dir, ".nlplayer-lock"), JSON.stringify({
            pid: 999999, token: "other-writer", startedAt: Date.now(),
        }));
        expect(() => store.update({ theme: "light" })).toThrow(/Another NarraLeaf operation/);
        expect(fs.readFileSync(file)).toEqual(before);
    });
});
