import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dialog, nativeTheme } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppController } from "./app-controller";
import { initMainI18n } from "./i18n";
import { closeCustody, createCustody, custodyName } from "./custody";
import { SaveStore } from "./save-store";
import { SettingsStore, SettingsUnconfirmedError } from "./state";

const { choose, confirm } = vi.hoisted(() => ({ choose: vi.fn(), confirm: vi.fn() }));
vi.mock("electron", () => ({
    dialog: { showErrorBox: vi.fn(), showOpenDialog: choose, showMessageBox: confirm },
    nativeTheme: { on: vi.fn() },
}));
vi.mock("./paths", () => ({
    getPlayerPaths: () => ({
        savesDir: target,
        gamesDir: path.join(root, "games"),
        settingsFile: settings,
        libraryStateFile: path.join(root, "library.json"),
        progressDir: path.join(root, "progress"),
    }),
}));

let root: string;
let source: string;
let target: string;
let settings: string;
let original: Buffer;
let controller: AppController;
const first = "a.nlsave";
const second = "b.nlsave";
const mine = Buffer.from([0, 255, 1]);
const theirs = Buffer.from([128, 0, 2]);

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nlplayer-move-"));
    source = path.join(root, "old");
    target = path.join(root, "default");
    settings = path.join(root, "settings.json");
    fs.mkdirSync(source);
    fs.mkdirSync(target);
    new SettingsStore(settings).setSavesDirectory(source);
    original = fs.readFileSync(settings);
    choose.mockResolvedValue({ filePaths: [target], canceled: false });
    confirm.mockResolvedValue({ response: 0 });
    controller = new AppController("test");
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

function expectUnchanged(sourceExists = true): void {
    expect(controller.saves.directory).toBe(source);
    expect(controller["settingsStore"].getSavesDirectory()).toBe(source);
    expect(fs.readFileSync(settings)).toEqual(original);
    expect(new SettingsStore(settings).getSavesDirectory()).toBe(source);
    expect(fs.readdirSync(root).sort()).toEqual(sourceExists ? ["default", "old", "settings.json"] : ["default", "settings.json"]);
}

function seedConflict(): void {
    fs.writeFileSync(path.join(source, first), mine);
    fs.writeFileSync(path.join(source, second), theirs);
    fs.writeFileSync(path.join(target, first), theirs);
    confirm.mockResolvedValue({ response: 1 });
}

function expectRestored(message?: string): void {
    expectUnchanged();
    expect(fs.readdirSync(source).sort()).toEqual([first, second]);
    expect(fs.readFileSync(path.join(source, first))).toEqual(mine);
    expect(fs.readFileSync(path.join(source, second))).toEqual(theirs);
    if (message) {
        const folders = fs.readdirSync(target).filter(name => name !== first);
        expect(folders).toEqual([expect.stringMatching(/^Recovered rolled back saves-/)]);
        const folder = path.join(target, folders[0]!);
        expect(fs.readdirSync(folder).sort()).toEqual([`${first}.recovery`, `${second}.recovery`]);
        for (const name of [first, second]) {
            const file = path.join(folder, `${name}.recovery`);
            expect(fs.readFileSync(file)).toEqual(name === first ? mine : theirs);
            expect(message).toContain(file);
        }
    } else expect(fs.readdirSync(target)).toEqual([first]);
    expect(fs.readFileSync(path.join(target, first))).toEqual(theirs);
}

describe("settings rollback notices", () => {
    afterEach(() => initMainI18n(["en"]));

    function failedSave(): string[] {
        vi.mocked(dialog.showErrorBox).mockClear();
        let message = "";
        try { controller.setSettings({ theme: "light" }); } catch (error) {
            expect(error).toBeInstanceOf(SettingsUnconfirmedError);
            message = (error as Error).message;
        }
        expect(message).not.toBe("");
        expect(dialog.showErrorBox).toHaveBeenCalledTimes(1);
        const popup = vi.mocked(dialog.showErrorBox).mock.calls[0]![1];
        expect(message).toContain(popup.slice(popup.indexOf("\n") + 1));
        return [message, popup];
    }

    function identityAt(file: string): string {
        const { dev, ino, size, mtimeNs } = fs.lstatSync(file, { bigint: true });
        return `dev=${dev} ino=${ino} size=${size} mtimeNs=${mtimeNs}`;
    }

    function keepPrior(): string {
        const { linkSync, lstatSync } = fs;
        const before = identityAt(settings);
        let prior = "";
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === settings && String(from).endsWith(".tmp")) throw new Error("publish refused");
            linkSync(from, to);
            if (to === settings && String(from).endsWith(".prior")) prior = String(from);
        });
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if (prior && args[0] === settings) throw new Error("restore lookup failed");
            return lstatSync(...args);
        });
        for (const text of failedSave()) {
            expect(text.indexOf("publish refused")).toBeGreaterThanOrEqual(0);
            expect(text.indexOf("restore lookup failed")).toBeGreaterThan(text.indexOf("publish refused"));
            expect(text).toContain(`${settings} (Current identity unknown; Identity before saving ${before}; Error: restore lookup failed)`);
            expect(text).toContain("Current file location unknown");
            expect(text).toContain(`${prior} (${before})`);
            expect(text).not.toContain("Same file as");
        }
        vi.restoreAllMocks();
        expect(identityAt(prior)).toBe(identityAt(settings));
        controller = new AppController("reopened");
        return prior;
    }

    it.each([
        ["en", "Same file as the settings file"],
        ["zh", "与设置文件是同一文件"],
        ["ja", "設定ファイルと同じファイル"],
    ])("identifies the verified prior on both blocked saves in %s", (locale, relation) => {
        const prior = keepPrior();
        initMainI18n([locale]);
        const identity = identityAt(settings);
        for (let attempt = 0; attempt < 2; attempt++) {
            for (const text of failedSave()) {
                expect(text.match(/Outside link to/g)).toHaveLength(1);
                expect(text).toContain(`${settings} (${identity})`);
                expect(text).toContain(`${prior} (${identity}) ${relation}`);
                expect(text).not.toContain(".held");
            }
            expect(fs.readFileSync(settings)).toEqual(original);
            expect(identityAt(prior)).toBe(identity);
            expect(fs.lstatSync(settings).nlink).toBe(2);
            expect(fs.readdirSync(root).filter(name => name.startsWith(".cleanup-"))).toEqual([path.basename(path.dirname(prior))]);
        }
    });

    it("identifies both current names after a failed prior release", () => {
        const { linkSync, unlinkSync } = fs;
        let prior = "";
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === settings && String(from).endsWith(".tmp")) throw new Error("publish refused");
            linkSync(from, to);
            if (to === settings && String(from).endsWith(".prior")) prior = String(from);
        });
        vi.spyOn(fs, "unlinkSync").mockImplementation(name => {
            if (String(name).endsWith(".prior")) throw new Error("release refused");
            unlinkSync(name);
        });
        for (const text of failedSave()) {
            expect(text.match(/publish refused/g)).toHaveLength(1);
            expect(text.indexOf("release refused")).toBeGreaterThan(text.indexOf("publish refused"));
            expect(text).toContain(`${settings} (${identityAt(settings)})`);
            expect(text).toContain(`${prior} (${identityAt(settings)}) Same file as the settings file`);
            expect(text).not.toContain(".held");
        }
        expect(identityAt(prior)).toBe(identityAt(settings));
        expect(fs.readFileSync(settings)).toEqual(original);
    });

    it("leaves the alias unknown on persistent prior lookup failure", () => {
        const prior = keepPrior();
        const { lstatSync } = fs;
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if (args[0] === prior) throw new Error("prior lookup failed");
            return lstatSync(...args);
        });
        for (const text of failedSave()) {
            expect(text).toContain(`${settings} (${identityAt(settings)})`);
            expect(text).toContain("Location of an additional hard link unknown");
            expect(text).toContain(`Unverified link to settings ${prior} (Current identity unknown; Error: prior lookup failed)`);
            expect(text).not.toContain(`${prior} (dev=`);
            expect(text).not.toContain("Last known");
            expect(text).not.toContain("Same file as");
            expect(text).not.toContain(".held");
        }
    });

    it("reports only the original name after releasing an unused reservation", () => {
        const { renameSync } = fs;
        let slot = "";
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (from !== settings) return renameSync(from, to);
            slot = String(to);
            throw new Error("rename refused");
        });
        for (const text of failedSave()) {
            expect(text.match(/rename refused/g)).toHaveLength(1);
            expect(text).toContain(`${settings} (${identityAt(settings)})`);
            expect(text).not.toContain(slot);
        }
        expect(slot).toMatch(/\.held$/);
        expect(fs.existsSync(slot)).toBe(false);
        expect(fs.readFileSync(settings)).toEqual(original);
    });

    it("does not inspect unregistered directories for additional names", () => {
        const dir = fs.mkdtempSync(path.join(root, ".cleanup-"));
        const external = custodyName(dir, ".prior");
        fs.linkSync(settings, external);
        const list = vi.spyOn(fs, "readdirSync");
        const lookup = vi.spyOn(fs, "lstatSync");
        for (const text of failedSave()) {
            expect(text).toContain(`Outside link to ${settings}`);
            expect(text).toContain(`${settings} (${identityAt(settings)})`);
            expect(text).toContain("Location of an additional hard link unknown");
            expect(text).not.toContain(dir);
            expect(text).not.toContain("Same file as");
            expect(text).not.toContain(".held");
        }
        expect(list.mock.calls.some(([name]) => name === dir)).toBe(false);
        expect(lookup.mock.calls.some(([name]) => name === external)).toBe(false);
        expect(fs.readFileSync(settings)).toEqual(original);
    });

    it("reports a retained reservation separately from unrelated hard links", () => {
        const external = path.join(source, "backup");
        fs.linkSync(settings, external);
        const dir = createCustody(root, "other recovery");
        const unrelated = custodyName(dir, ".prior");
        fs.writeFileSync(unrelated, original);
        closeCustody(dir, "other recovery");
        const { unlinkSync } = fs;
        let slot = "";
        vi.spyOn(fs, "unlinkSync").mockImplementation(name => {
            if (!slot && String(name).endsWith(".held")) slot = String(name);
            if (name === slot) throw new Error("release refused");
            unlinkSync(name);
        });
        const list = vi.spyOn(fs, "readdirSync");
        const lookup = vi.spyOn(fs, "lstatSync");
        for (const text of failedSave()) {
            expect(text).toContain(`Outside link to ${settings}; release refused`);
            expect(text).toContain(`${slot} (${identityAt(slot)})`);
            expect(text).toContain(`${settings} (${identityAt(settings)})`);
            expect(text).toContain("Location of an additional hard link unknown");
            expect(text).not.toContain("Same file as");
            expect(text).not.toContain(external);
            expect(text).not.toContain(unrelated);
        }
        expect(list.mock.calls.some(([name]) => name === source)).toBe(false);
        expect(lookup.mock.calls.some(([name]) => name === external)).toBe(false);
        expect(fs.lstatSync(slot).size).toBe(0);
        expect(fs.readFileSync(settings)).toEqual(original);
    });

    it.each([
        ["compound", "en", "Files kept for recovery", "", ""],
        ["persistent", "zh", "已保留文件以便恢复", "当前身份未知", "链接源最后已知身份"],
        ["primary", "ja", "復旧用にファイルを保持した", "現在の識別情報は不明", "最後に確認した識別情報"],
        ["unconfirmed link", "en", "Files kept for recovery", "Current identity unknown", "Last known link source identity"],
    ])("reports faults and identity for %s", async (fault, locale, title, unknown, history) => {
        initMainI18n([locale]);
        fs.writeFileSync(path.join(source, first), mine);
        const { linkSync, lstatSync } = fs;
        const failures: string[] = [];
        let temporary = "", discard = "", held = "";
        let lookups = 0;
        let owner: fs.BigIntStats | undefined;
        function fail(code: string, stage: string): never {
            failures.push(`injected ${code} ${stage}`);
            throw Object.assign(new Error(failures.at(-1)), { code });
        }
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === settings && String(from).endsWith(".tmp")) {
                temporary = String(from);
                owner = lstatSync(from, { bigint: true });
                fail("EACCES", "install");
            }
            linkSync(from, to);
            if (!String(to).endsWith(".discard")) return;
            held = String(from);
            discard = String(to);
            if (fault === "compound" || fault === "unconfirmed link") fail("EIO", "link-after");
        });
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if (temporary && args[0] === temporary && fault === "primary") fail("EIO", `tmp-query-${++lookups}`);
            if (discard && args[0] === discard && (++lookups === 1 || fault !== "compound")) fail("EIO", `lookup-${lookups}`);
            return lstatSync(...args);
        });
        const result = await controller.resetSaveLocation();
        expect(result).toMatchObject({ ok: false, error: { code: "io_error" } });
        if (result.ok || !owner) throw new Error("Expected settings publication to fail");
        expect(fs.readFileSync(settings)).toEqual(original);
        expect(fs.readFileSync(path.join(source, first))).toEqual(mine);
        expect(controller.saves.directory).toBe(source);
        expect(failures[0]).toContain("EACCES install");
        expect(lookups).toBeGreaterThan(1);
        if (fault === "compound" || fault === "unconfirmed link") expect(failures[1]).toContain("EIO link-after");
        if (fault !== "primary") expect(failures).toContain("injected EIO lookup-1");
        else expect(failures).toContain("injected EIO tmp-query-1");
        const file = fault === "primary" ? temporary : discard;
        const { dev, ino, size, mtimeNs } = owner;
        const identity = `dev=${dev} ino=${ino} size=${size} mtimeNs=${mtimeNs}`;
        expect(lstatSync(file, { bigint: true })).toMatchObject({ dev, ino, size, mtimeNs });
        const marker = JSON.parse(fs.readFileSync(path.join(path.dirname(file), "marker.json"), "utf8"));
        expect(marker.purpose).toBe("preserved");
        expect(Object.keys(marker.entries)).toHaveLength(1);
        const popup = vi.mocked(dialog.showErrorBox).mock.calls.find(([heading, text]) => heading === title && text.includes(file));
        if (!popup) throw new Error(`Missing ${title} for ${file}`);
        for (const text of [result.error.message, popup[1]]) {
            for (const failure of failures) expect(text).toContain(failure);
            if (fault === "compound") {
                for (const name of [held, discard]) expect(text).toContain(`${name} (${identity})`);
            } else {
                const line = text.split("\n").find(line => line.startsWith(`${file} (`));
                expect(line).toContain(unknown);
                expect(line).toContain(`${history} ${identity}`);
                expect(line).not.toContain(`${file} (${identity})`);
            }
        }
        vi.restoreAllMocks();
        expect((await controller.resetSaveLocation()).ok).toBe(true);
        expect(new SettingsStore(settings).getSavesDirectory()).toBeNull();
        expect(lstatSync(file, { bigint: true })).toMatchObject({ dev, ino, size, mtimeNs });
    });

    it.each([false, true])("keeps an edited discard at its published name (temporary reclaimed: %s)", async reclaimed => {
        const { linkSync } = fs;
        let temporary = "", discard = "", held = "";
        let owner = 0, claimant = 0;
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === settings && String(from).endsWith(".tmp")) {
                temporary = String(from);
                throw new Error("install refused");
            }
            linkSync(from, to);
            if (!String(to).endsWith(".discard")) return;
            held = String(from);
            discard = String(to);
            owner = fs.lstatSync(discard).ino;
            execFileSync(process.execPath, ["-e", `
                const fs = require("node:fs");
                const [name, alias] = process.argv.slice(1);
                fs.linkSync(name, alias);
                fs.unlinkSync(name);
                fs.renameSync(alias, name);
                fs.writeFileSync(name, "external edit");
            `, discard, path.join(root, "external")]);
            if (reclaimed) {
                fs.writeFileSync(temporary, "claimed", { flag: "wx" });
                claimant = fs.lstatSync(temporary).ino;
            }
            throw Object.assign(new Error("EIO link-after"), { code: "EIO" });
        });
        const result = await controller.resetSaveLocation();
        if (result.ok) throw new Error("Expected rollback");
        expect(result.error.message).toContain("EIO link-after");
        expect(dialog.showErrorBox).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("EIO link-after"));
        expect(fs.readFileSync(settings)).toEqual(original);
        function checkNames() {
            for (const name of [discard, held]) {
                expect(fs.lstatSync(name)).toMatchObject({ ino: owner, nlink: 2 });
                expect(fs.readFileSync(name, "utf8")).toBe("external edit");
            }
            if (reclaimed) {
                expect(fs.lstatSync(temporary).ino).toBe(claimant);
                expect(fs.readFileSync(temporary, "utf8")).toBe("claimed");
            } else expect(fs.existsSync(temporary)).toBe(false);
        }
        checkNames();
        for (const name of [discard, held, ...(reclaimed ? [temporary] : [])]) {
            const { dev, ino, size, mtimeNs } = fs.lstatSync(name, { bigint: true });
            const detail = `${name} (dev=${dev} ino=${ino} size=${size} mtimeNs=${mtimeNs})`;
            expect(result.error.message).toContain(detail);
            expect(dialog.showErrorBox).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(detail));
        }
        vi.restoreAllMocks();
        expect((await controller.resetSaveLocation()).ok).toBe(true);
        expect(new SettingsStore(settings).getSavesDirectory()).toBeNull();
        checkNames();
    });
});

describe("renderer crash recovery", () => {
    it("retries with the original launch mode and save id", async () => {
        const entry = {
            gameId: "@test/crash",
            game: { gameId: "@test/crash", manifest: { title: "Crash" } },
            window: { destroy: vi.fn(), isDestroyed: vi.fn(() => false) },
            context: { launchOptions: { mode: "continue", saveId: "slot-7" } },
            webContentsId: 42,
        };
        const running = controller["running"];
        running.clear();
        running.set(entry.gameId, entry as never);
        const showMessage = vi.fn().mockResolvedValue({ response: 0 });
        const openGameWindow = vi.fn();
        const finalizeRunning = vi.fn(() => running.delete(entry.gameId));
        Object.assign(controller, { showMessage, openGameWindow, finalizeRunning });

        controller["handleRenderProcessGone"](entry as never, "crashed");
        await vi.waitFor(() => expect(openGameWindow).toHaveBeenCalledTimes(1));

        expect(showMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: "warning",
            buttons: [expect.any(String), expect.any(String)],
        }), entry.window);
        expect(finalizeRunning).toHaveBeenCalledWith(entry);
        expect(entry.window.destroy).toHaveBeenCalledTimes(1);
        expect(openGameWindow).toHaveBeenCalledWith(entry.game, "continue", "slot-7");
    });
});

describe("save directory changes", () => {
    it("keeps the known save directory writable when only a theme commit is uncertain", () => {
        const { linkSync, readFileSync, openSync, statSync, lstatSync } = fs;
        let attempted = false;
        function check(file: unknown): void {
            if (attempted && file === settings) throw new Error("EIO");
        }
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            linkSync(from, to);
            if (to !== settings || !String(from).endsWith(".tmp")) return;
            attempted = true;
            check(to);
        });
        vi.spyOn(fs, "readFileSync").mockImplementation((...args) => { check(args[0]); return readFileSync(...args); });
        vi.spyOn(fs, "openSync").mockImplementation((...args) => { check(args[0]); return openSync(...args); });
        vi.spyOn(fs, "statSync").mockImplementation((...args) => { check(args[0]); return statSync(...args); });
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => { check(args[0]); return lstatSync(...args); });
        expect(() => controller["settingsStore"].update({ theme: "dark" })).toThrow(/unconfirmed/);
        expect(controller.saves.directory).toBe(source);
        expect(controller.saves.isAvailable()).toBe(true);
    });

    it.each(["installed", "stat failure", "refused", "unknown", "unknown refusal"])("preserves saves when settings reads fail after a %s commit", async mode => {
        const store = controller["settingsStore"];
        store.update({ theme: "dark" });
        const booth = store.setBoothSettings({ ...store.getBoothSettings(), idleTimeoutSeconds: 60 });
        store.setBoothPin("1234");
        const pin = JSON.parse(fs.readFileSync(settings, "utf8")).boothPin;
        fs.writeFileSync(path.join(source, first), mine);
        const { linkSync, readFileSync, openSync, lstatSync, statSync } = fs;
        let attempted = false;
        const faults: string[] = [];
        function fail(operation: string): never {
            faults.push(operation);
            throw new Error(`${operation} EIO`);
        }
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to !== settings || !String(from).endsWith(".tmp")) return linkSync(from, to);
            if (mode !== "refused" && mode !== "unknown refusal") linkSync(from, to);
            attempted = true;
            fail("link");
        });
        vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
            if (attempted && args[0] === settings) fail("read");
            return readFileSync(...args);
        });
        vi.spyOn(fs, "openSync").mockImplementation((...args) => {
            if (attempted && args[0] === settings) fail("open");
            return openSync(...args);
        });
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if (attempted && args[0] === settings && mode !== "stat failure") fail("lstat");
            return lstatSync(...args);
        });
        vi.spyOn(fs, "statSync").mockImplementation((...args) => {
            if (attempted && args[0] === settings && (mode.startsWith("unknown") || mode === "stat failure")) fail("stat");
            return statSync(...args);
        });
        const result = await controller.resetSaveLocation();
        const refused = mode === "refused" || mode === "unknown refusal";
        const active = refused ? source : target;
        const rebuilt = new AppController("rebuilt");
        if (mode.startsWith("unknown") || refused) {
            expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining("paused") } });
            for (const current of [controller, rebuilt]) {
                expect(current.saves.isAvailable()).toBe(false);
                expect(() => current.saves.get("@test/story")).toThrow(/paused/);
                expect(current.setSettings({ theme: "light" })).toMatchObject({ ok: false });
                expect(await current.resetSaveLocation()).toMatchObject({ ok: false });
            }
        } else {
            expect(controller.saves.isAvailable()).toBe(true);
        }
        vi.restoreAllMocks();
        for (const current of [controller, rebuilt]) {
            expect(current.saves.isAvailable()).toBe(true);
            expect(current.saves.directory).toBe(active);
            expect(current["settingsStore"].verifyBoothPin("1234")).toBe(true);
        }
        if (mode === "stat failure") {
            expect(faults.slice(0, 6)).toEqual(["link", "read", "read", "read", "open", "stat"]);
        } else {
            expect(faults.slice(0, 6)).toEqual(["link", "lstat", "read", "read", "read", "open"]);
        }
        expect(result).toMatchObject({ ok: false, error: { code: "io_error" } });
        if (result.ok) throw new Error("Expected a settings error");
        expect(result.error.message).toContain(settings);
        expect(fs.readFileSync(path.join(target, first))).toEqual(mine);
        if (mode === "installed" || mode === "stat failure") {
            expect(controller.saves.directory).toBe(target);
            expect(controller["settingsStore"].getSavesDirectory()).toBeNull();
            expect(new SettingsStore(settings).getSavesDirectory()).toBeNull();
            expect(fs.readdirSync(source)).toEqual([]);
            const retained = fs.readdirSync(root).filter(name => name.startsWith(".cleanup-"));
            expect(retained).toHaveLength(mode === "installed" ? 1 : 0);
            expect(fs.readdirSync(root).sort()).toEqual([...retained, "default", "old", "settings.json"]);
            for (const name of retained) {
                const dir = path.join(root, name);
                const names = fs.readdirSync(dir).sort();
                expect(names).toHaveLength(3);
                expect(names).toContain("marker.json");
                const temp = path.join(dir, names.find(entry => entry.endsWith(".tmp"))!);
                const prior = path.join(dir, names.find(entry => entry.endsWith(".prior"))!);
                expect(fs.lstatSync(temp)).toMatchObject({ ino: fs.lstatSync(settings).ino, nlink: 2 });
                expect(JSON.parse(fs.readFileSync(prior, "utf8"))).toMatchObject({ savesDirectory: source, boothPin: pin });
                expect(result.error.message).toContain(temp);
                expect(result.error.message).toContain(prior);
            }
        } else {
            if (mode === "unknown") expect(faults).toContain("stat");
            expect(result.error.message).toContain("unconfirmed");
            expect(result.error.message).toContain(source);
            expect(result.error.message).toContain(target);
            expect(fs.readFileSync(path.join(source, first))).toEqual(mine);
            expect(new SettingsStore(settings).getSavesDirectory()).toBe(refused ? source : null);
        }
        const restarted = new AppController("restart");
        expect(restarted.saves.directory).toBe(active);
        expect(fs.readFileSync(path.join(restarted.saves.directory, first))).toEqual(mine);
        expect(JSON.parse(fs.readFileSync(settings, "utf8")).boothPin).toEqual(pin);
        for (const current of [store, restarted["settingsStore"]]) {
            expect(current.get().theme).toBe("dark");
            expect(current.getBoothSettings()).toEqual(booth);
            expect(current.verifyBoothPin("1234")).toBe(true);
        }
    });

    it.each([
        ["source", "EIO"], ["source", "EACCES"], ["source", "ENOTDIR"],
        ["target", "EIO"], ["target", "EACCES"], ["target", "ENOTDIR"],
        ["source backups", "EIO"], ["target backups", "EACCES"],
    ])("stops on unreadable %s (%s)", async (side, code) => {
        seedConflict();
        const directory = side.startsWith("source") ? source : target;
        const blocked = side.endsWith("backups") ? path.join(directory, "backups") : directory;
        const read = fs.readdirSync;
        vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
            if (args[0] === blocked) throw Object.assign(new Error(code), { code });
            return read(...args);
        });
        const result = await controller.resetSaveLocation();
        vi.restoreAllMocks();
        expect(result).toMatchObject({ ok: false, error: { code: "io_error", message: expect.stringContaining(code) } });
        expect(confirm).not.toHaveBeenCalled();
        expectRestored();
    });

    it("rejects a regular file in place of the current directory", async () => {
        fs.rmdirSync(source);
        fs.writeFileSync(source, mine);
        expect(await controller.resetSaveLocation()).toMatchObject({ ok: false, error: { code: "io_error" } });
        expect(confirm).not.toHaveBeenCalled();
        expect(fs.readFileSync(source)).toEqual(mine);
        expectUnchanged();
    });

    it("requires confirmation for a missing source and can reset to the default", async () => {
        fs.rmdirSync(source);
        confirm.mockResolvedValueOnce({ response: 1 });
        expect(await controller.resetSaveLocation()).toEqual({ ok: true, value: null });
        expectUnchanged(false);
        expect(await controller.resetSaveLocation()).toEqual({ ok: true, value: { path: target, moved: 0, conflicts: 0 } });
        expect(confirm).toHaveBeenCalledTimes(2);
        expect(controller.saves.directory).toBe(target);
        expect(controller["settingsStore"].getSavesDirectory()).toBeNull();
        expect(new SettingsStore(settings).getSavesDirectory()).toBeNull();
    });

    it("aborts if the selected folder disappears during missing-source confirmation", async () => {
        fs.rmdirSync(source);
        confirm.mockImplementationOnce(async () => {
            fs.rmdirSync(target);
            return { response: 0 };
        });
        expect(await controller.chooseSaveLocation()).toMatchObject({ ok: false, error: { code: "io_error" } });
        expect(controller.saves.directory).toBe(source);
        expect(controller["settingsStore"].getSavesDirectory()).toBe(source);
        expect(fs.readFileSync(settings)).toEqual(original);
        expect(fs.readdirSync(root)).toEqual(["settings.json"]);
    });

    it("preserves a new conflict that arrives during confirmation", async () => {
        seedConflict();
        confirm.mockImplementationOnce(async () => {
            fs.writeFileSync(path.join(target, second), mine);
            return { response: 1 };
        });
        expect(await controller.chooseSaveLocation()).toMatchObject({ ok: false, error: { code: "io_error" } });
        expectUnchanged();
        expect(fs.readFileSync(path.join(source, first))).toEqual(mine);
        expect(fs.readFileSync(path.join(source, second))).toEqual(theirs);
        expect(fs.readFileSync(path.join(target, first))).toEqual(theirs);
        expect(fs.readFileSync(path.join(target, second))).toEqual(mine);
        const folders = fs.readdirSync(target).filter(name => name !== first && name !== second);
        expect(folders).toEqual([expect.stringMatching(/^Recovered rolled back saves-/)]);
        const folder = path.join(target, folders[0]!);
        expect(fs.readdirSync(folder)).toEqual([`${first}.recovery`]);
        expect(fs.readFileSync(path.join(folder, `${first}.recovery`))).toEqual(mine);
    });

    it.each(["refused", "noop", "applied", "reset"])("reports the active path after settings publication (%s)", async fault => {
        const applied = fault === "applied" || fault === "reset";
        const destination = fault === "reset" ? target : path.join(root, "chosen");
        const active = applied ? destination : source;
        const expected = fault === "reset" ? null : active;
        fs.mkdirSync(destination, { recursive: true });
        fs.writeFileSync(path.join(source, first), mine);
        choose.mockResolvedValueOnce({ filePaths: [destination], canceled: false });
        const notify = vi.spyOn(controller, "notifyLibraryChanged");
        const { linkSync, readFileSync } = fs;
        let attempted = false;
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to !== settings || !String(from).endsWith(".tmp")) return linkSync(from, to);
            attempted = true;
            if (fault === "noop") return;
            if (applied) linkSync(from, to);
            throw Object.assign(new Error("link EIO"), { code: "EIO" });
        });
        vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
            if (attempted && args[0] === settings) throw new Error("read EIO");
            return readFileSync(...args);
        });
        const result = await (fault === "reset" ? controller.resetSaveLocation() : controller.chooseSaveLocation());
        expect(attempted).toBe(true);
        expect(result).toMatchObject({ ok: false, error: { code: "io_error" } });
        if (result.ok) throw new Error("Expected settings failure");
        expect(result.error.message).toContain(active);
        if (fault !== "noop") expect(result.error.message).toContain("link EIO");
        expect(notify).toHaveBeenCalledTimes(applied ? 1 : 0);
        vi.restoreAllMocks();
        expect(controller.saves.directory).toBe(active);
        expect(controller["settingsStore"].getSavesDirectory()).toBe(expected);
        expect(JSON.parse(fs.readFileSync(settings, "utf8")).savesDirectory ?? null).toBe(expected);
        expect(new AppController("restart").saves.directory).toBe(active);
        expect(fs.readFileSync(path.join(active, first))).toEqual(mine);
        expect(fs.readdirSync(root).filter(name => name.startsWith(".cleanup-") || name.endsWith(".tmp"))).toEqual([]);
    });

    it("preserves a foreign settings temporary on publication failure", async () => {
        fs.writeFileSync(path.join(source, first), mine);
        const link = fs.linkSync;
        let foreign = "";
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to !== settings || !String(from).endsWith(".tmp")) return link(from, to);
            foreign = String(from);
            fs.unlinkSync(from);
            fs.writeFileSync(from, theirs, { flag: "wx" });
            throw new Error("publication refused");
        });
        const result = await controller.resetSaveLocation();
        expect(result).toMatchObject({ ok: false, error: { code: "io_error", message: expect.stringContaining("publication refused") } });
        expect(fs.readFileSync(foreign)).toEqual(theirs);
        expect(fs.readFileSync(settings)).toEqual(original);
        expect(new AppController("restart").saves.directory).toBe(source);
        expect(fs.readFileSync(path.join(source, first))).toEqual(mine);
    });

    it.each(["lstat", "written fstat"])("cleans up when settings %s fails", async operation => {
        seedConflict();
        const { openSync, lstatSync, fstatSync } = fs;
        let temporary = -1;
        vi.spyOn(fs, "openSync").mockImplementation((...args) => {
            const fd = openSync(...args);
            if (String(args[0]).endsWith(".tmp")) temporary = fd;
            return fd;
        });
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if (operation === "lstat" && String(args[0]).endsWith(".tmp")) {
                vi.mocked(fs.lstatSync).mockRestore();
                throw new Error("lstat failed");
            }
            return lstatSync(...args);
        });
        vi.spyOn(fs, "fstatSync").mockImplementation((...args) => {
            if (operation === "written fstat" && args[0] === temporary && fstatSync(temporary).size > 0) {
                vi.mocked(fs.fstatSync).mockRestore();
                throw new Error("written fstat failed");
            }
            return fstatSync(...args);
        });
        const result = await controller.resetSaveLocation();
        expect(result).toMatchObject({
            ok: false, error: { code: "io_error", message: expect.stringContaining(`${operation} failed`) },
        });
        if (!result.ok) expectRestored(result.error.message);
    });

    it.each(["write", "partial", "link"])("rolls back when settings %s fails", async operation => {
        seedConflict();
        const notify = vi.spyOn(controller, "notifyLibraryChanged");
        const write = fs.writeFileSync;
        const link = fs.linkSync;
        vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
            if (operation !== "link" && typeof args[0] === "number" && typeof args[1] === "string") {
                write(args[0], operation === "partial" ? "partial" : args[1].slice(0, 7));
                throw new Error(`${operation} failed`);
            }
            write(...args);
        });
        vi.spyOn(fs, "linkSync").mockImplementation((...args) => {
            if (operation === "link" && args[1] === settings && String(args[0]).endsWith(".tmp")) throw new Error("link failed");
            link(...args);
        });
        const result = await controller.resetSaveLocation();
        expect(result).toMatchObject({
            ok: false, error: { code: "io_error", message: expect.stringContaining(`${operation} failed`) },
        });
        if (!result.ok) expectRestored(result.error.message);
        expect(notify).not.toHaveBeenCalled();
    });

    it.each(["destination", "source"])("retains writes through the old %s handle on settings failure", async side => {
        const old = path.join(source, first);
        const active = path.join(target, first);
        fs.writeFileSync(old, mine);
        const notify = vi.spyOn(controller, "notifyLibraryChanged");
        const { renameSync, linkSync } = fs;
        let fd = side === "source" ? fs.openSync(old, "r+") : -1;
        let copies = 0;
        let writes = 0;
        try {
            vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
                if (fd >= 0 && [source, target].includes(path.dirname(String(from))) && String(from).endsWith(".recovery") &&
                    fs.statSync(from).ino === fs.fstatSync(fd).ino) {
                    writes++;
                    fs.writeSync(fd, theirs, 0, theirs.length, 0);
                    fs.fsyncSync(fd);
                }
                renameSync(from, to);
            });
            vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
                if (to === settings && String(from).endsWith(".tmp")) {
                    if (side === "destination") fd = fs.openSync(active, "r+");
                    throw new Error("settings denied");
                }
                if (side === "source" && to === old) {
                    copies++;
                    throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
                }
                linkSync(from, to);
            });
            const result = await controller.resetSaveLocation();
            expect(writes).toBe(1);
            expect(copies).toBe(side === "source" ? 1 : 0);
            expect(notify).not.toHaveBeenCalled();
            expectUnchanged();
            expect(fs.readdirSync(source)).toEqual([first]);
            expect(fs.readFileSync(old)).toEqual(mine);
            expect(fs.existsSync(active)).toBe(false);
            const writer = fs.fstatSync(fd);
            const files = fs.readdirSync(target, { recursive: true }).map(name => path.join(target, String(name)));
            const saved = files.find(file => fs.statSync(file).ino === writer.ino);
            expect(saved).toBeDefined();
            expect(fs.statSync(saved!)).toMatchObject({ dev: writer.dev, ino: writer.ino });
            expect(fs.readFileSync(saved!)).toEqual(theirs);
            expect(result).toMatchObject({ ok: false, error: { code: "io_error", message: expect.stringContaining(saved!) } });
            if (!result.ok) expect(result.error.message).toContain("settings denied");
        } finally {
            if (fd >= 0) fs.closeSync(fd);
        }
    });

    it("retains writes to a published handle when source removal fails and the previous target returns", async () => {
        const old = path.join(source, first);
        const active = path.join(target, first);
        fs.writeFileSync(old, mine);
        fs.writeFileSync(active, theirs);
        confirm.mockResolvedValue({ response: 1 });
        const notify = vi.spyOn(controller, "notifyLibraryChanged");
        const rename = fs.renameSync;
        let fd = -1;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (from === old) {
                fd = fs.openSync(active, "r+");
                throw Object.assign(new Error("source removal denied"), { code: "EACCES" });
            }
            rename(from, to);
        });
        try {
            const result = await controller.resetSaveLocation();
            expect(result).toMatchObject({ ok: false, error: { code: "io_error" } });
            if (result.ok) throw new Error("Expected source removal failure");
            expect(result.error.message).toContain("source removal denied");
            expect(notify).not.toHaveBeenCalled();
            const writer = fs.fstatSync(fd);
            execFileSync(process.execPath, ["-e", `
                const fs = require("node:fs");
                fs.writeSync(3, "new", 0);
                fs.fsyncSync(3);
            `], { stdio: ["ignore", "ignore", "pipe", fd] });
            fs.closeSync(fd);
            fd = -1;
            expectUnchanged();
            expect(fs.readdirSync(source)).toEqual([first]);
            expect(fs.readFileSync(old)).toEqual(mine);
            expect(fs.readFileSync(active)).toEqual(theirs);
            const folders = fs.readdirSync(target).filter(name => name !== first);
            expect(folders).toEqual([expect.stringMatching(/^Recovered rolled back saves-/)]);
            const saved = path.join(target, folders[0]!, `${first}.recovery`);
            expect(result.error.message).toContain(saved);
            expect(fs.statSync(saved)).toMatchObject({ dev: writer.dev, ino: writer.ino });
            expect(fs.readFileSync(saved, "utf8")).toBe("new");
        } finally {
            if (fd >= 0) fs.closeSync(fd);
        }
    });

    it("keeps settings and saves together when switching the registry fails", async () => {
        seedConflict();
        vi.spyOn(controller.saves, "setDirectory").mockImplementationOnce(() => {
            throw new Error("registry unavailable");
        });
        const result = await controller.resetSaveLocation();
        expect(result).toMatchObject({
            ok: false, error: { code: "io_error", message: expect.stringContaining("registry unavailable") },
        });
        if (!result.ok) expectRestored(result.error.message);
    });

    it.each(["before", "after"])("restores sources on an error %s the second deletion", async when => {
        seedConflict();
        const rename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args) => {
            if (args[0] === path.join(source, second)) {
                if (when === "after") rename(...args);
                throw new Error("busy source");
            }
            rename(...args);
        });
        const result = await controller.resetSaveLocation();
        expect(result).toMatchObject({
            ok: false, error: { code: "io_error", message: expect.stringContaining("busy source") },
        });
        if (!result.ok) expectRestored(result.error.message);
    });

    it("checks published bytes again before committing the settings file", async () => {
        fs.writeFileSync(path.join(source, first), mine);
        const write = fs.writeFileSync;
        vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
            write(...args);
            if (typeof args[0] === "number" && typeof args[1] === "string") write(path.join(target, first), theirs);
        });
        expect(await controller.resetSaveLocation()).toMatchObject({ ok: false, error: { code: "io_error" } });
        expectUnchanged();
        expect(fs.readFileSync(path.join(source, first))).toEqual(mine);
        expect(fs.readFileSync(path.join(target, first))).toEqual(theirs);
    });

    it.each(["error", "noop"])("reports the committed path on a recovery cleanup %s", async fault => {
        fs.writeFileSync(path.join(source, first), mine);
        const notify = vi.spyOn(controller, "notifyLibraryChanged");
        const remove = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((...args) => {
            if (path.dirname(String(args[0])) === source && String(args[0]).endsWith(".recovery")) {
                if (fault === "error") throw new Error("EIO");
                return;
            }
            remove(...args);
        });
        const result = await controller.resetSaveLocation();
        expect(result).toMatchObject({ ok: false, error: { code: "io_error" } });
        if (result.ok) throw new Error("Expected cleanup failure");
        expect(result.error.message).toContain("Save location changed");
        expect(result.error.message).toContain(target);
        if (fault === "error") expect(result.error.message).toContain("EIO");
        expect(notify).toHaveBeenCalledWith(true);
        expect(controller.saves.directory).toBe(target);
        expect(controller["settingsStore"].getSavesDirectory()).toBeNull();
        expect(new SettingsStore(settings).getSavesDirectory()).toBeNull();
        expect(fs.readdirSync(root).sort()).toEqual(["default", "old", "settings.json"]);
        expect(fs.readFileSync(path.join(target, first))).toEqual(mine);
        const files = fs.readdirSync(source);
        expect(files).toEqual([expect.stringMatching(/\.recovery$/)]);
        const retained = path.join(source, files[0]!);
        expect(result.error.message).toContain(retained);
        expect(fs.readFileSync(retained)).toEqual(mine);
    });

    it("switches the registry and persisted path together and retains the losing bytes", async () => {
        seedConflict();
        const custom = path.join(root, "custom");
        fs.renameSync(target, custom);
        choose.mockResolvedValueOnce({ filePaths: [custom], canceled: false });
        expect(await controller.chooseSaveLocation()).toEqual({ ok: true, value: { path: custom, moved: 2, conflicts: 1 } });
        expect(controller.saves.directory).toBe(custom);
        expect(controller["settingsStore"].getSavesDirectory()).toBe(custom);
        expect(new SettingsStore(settings).getSavesDirectory()).toBe(custom);
        expect(fs.readdirSync(source)).toEqual([]);
        expect(fs.readFileSync(path.join(custom, first))).toEqual(mine);
        expect(fs.readFileSync(path.join(custom, second))).toEqual(theirs);
        const backups = path.join(custom, "backups");
        const names = fs.readdirSync(backups);
        expect(names).toEqual([expect.stringMatching(/^a-replaced-\d{8}-\d{6}\.nlsave$/)]);
        expect(fs.readFileSync(path.join(backups, names[0]!))).toEqual(theirs);
    });
});

describe("changes during the final save location switch", () => {
    function archived(directory = target): string {
        const folder = fs.readdirSync(directory).find(name => name.startsWith("Recovered saves-"));
        expect(folder).toBeDefined();
        return path.join(directory, folder!, `${first}.recovery`);
    }

    function expectCommittedError(result: Awaited<ReturnType<AppController["resetSaveLocation"]>>, file: string): void {
        expect(result).toMatchObject({ ok: false, error: { code: "io_error" } });
        if (result.ok) throw new Error("Expected a relocation error");
        expect(result.error.message).toContain("Save location changed");
        expect(result.error.message).toContain(target);
        expect(result.error.message).toContain(file);
        expect(controller.saves.directory).toBe(target);
        expect(controller["settingsStore"].getSavesDirectory()).toBeNull();
        expect(new SettingsStore(settings).getSavesDirectory()).toBeNull();
        expect(fs.readdirSync(root).sort()).toEqual(["default", "old", "settings.json"]);
    }

    it.each(["handle", "overwrite", "unlink"])("retains the original during cleanup with %s", async action => {
        const old = path.join(source, first);
        const active = path.join(target, first);
        fs.writeFileSync(old, mine);
        const fd = fs.openSync(old, "r+");
        try {
            let hits = 0;
            const remove = fs.renameSync;
            vi.spyOn(fs, "renameSync").mockImplementation((file, slot) => {
                if (path.dirname(String(file)) === source && String(file).endsWith(".recovery")) {
                    hits++;
                    if (action === "handle") {
                        fs.writeSync(fd, theirs, 0, theirs.length, 0);
                        fs.fsyncSync(fd);
                    } else if (action === "overwrite") fs.writeFileSync(active, theirs);
                    else fs.unlinkSync(active);
                }
                remove(file, slot);
            });
            const result = await controller.resetSaveLocation();
            expect(hits).toBe(1);
            if (action === "unlink") expect(fs.existsSync(active)).toBe(false);
            else expect(fs.readFileSync(active)).toEqual(action === "overwrite" ? theirs : mine);
            const saved = archived();
            expect(fs.statSync(saved).ino).toBe(fs.fstatSync(fd).ino);
            expect(fs.readFileSync(saved)).toEqual(action === "handle" ? theirs : mine);
            expectCommittedError(result, saved);
        } finally {
            fs.closeSync(fd);
        }
    });

    it.each(["new", "recreate", "backup", "empty"])("reports a source addition at settings publication (%s)", async kind => {
        if (kind !== "empty") fs.writeFileSync(path.join(source, first), mine);
        const added = kind === "backup" ? path.join(source, "backups", "new.dat")
            : path.join(source, kind === "recreate" ? first : second);
        let hits = 0;
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to === settings && String(from).endsWith(".tmp")) {
                fs.mkdirSync(path.dirname(added), { recursive: true });
                fs.writeFileSync(added, theirs, { flag: "wx" });
                hits++;
            }
            link(from, to);
        });
        const result = await controller.resetSaveLocation();
        expect(hits).toBe(1);
        expect(fs.readFileSync(added)).toEqual(theirs);
        if (kind !== "empty") expect(fs.readFileSync(path.join(target, first))).toEqual(mine);
        expectCommittedError(result, added);
    });

    it.each(["local", "EXDEV"])("preserves a late write through a pre-existing descriptor (%s)", async volume => {
        const old = path.join(source, first);
        fs.writeFileSync(old, mine);
        const fd = fs.openSync(old, "r+");
        try {
            let hits = 0;
            const link = fs.linkSync;
            vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
                if (String(from).endsWith(".recovery") && path.dirname(String(from)) === source &&
                    path.dirname(path.dirname(String(to))) === target) {
                    hits++;
                    if (volume === "EXDEV") throw Object.assign(new Error("different volume"), { code: volume });
                }
                link(from, to);
            });
            expect(await controller.resetSaveLocation()).toMatchObject({ ok: true });
            fs.writeSync(fd, theirs, 0, theirs.length, 0);
            fs.fsyncSync(fd);
            expect(fs.existsSync(old)).toBe(false);
            expect(fs.readFileSync(path.join(target, first))).toEqual(mine);
            expect(hits).toBe(1);
            const saved = archived(volume === "EXDEV" ? source : target);
            expect(fs.readFileSync(saved)).toEqual(theirs);
            expect(fs.statSync(saved).ino).toBe(fs.fstatSync(fd).ino);
            for (const directory of [source, target]) {
                expect(fs.readdirSync(directory).filter(name => name.startsWith("."))).toEqual([]);
            }
        } finally {
            fs.closeSync(fd);
        }
    });

    it("reports the surviving original if archive creation fails", async () => {
        fs.writeFileSync(path.join(source, first), mine);
        let held = "";
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (String(from).endsWith(".recovery") && path.dirname(String(from)) === source) {
                held = String(from);
                throw new Error("archive failed");
            }
            link(from, to);
        });
        const result = await controller.resetSaveLocation();
        expect(held).toBeTruthy();
        expect(fs.readFileSync(held)).toEqual(mine);
        expect(fs.readFileSync(path.join(target, first))).toEqual(mine);
        expect(fs.readdirSync(target).sort()).toEqual([first, "backups"]);
        expectCommittedError(result, held);
        if (!result.ok) expect(result.error.message).toContain("archive failed");
    });
});

describe("booth and launcher preferences during relocation", () => {
    it.each(["success", "rejected", "applied then threw"])("preserves preferences and PIN on %s", async outcome => {
        const store = controller["settingsStore"];
        store.update({ theme: "dark" });
        const initial = store.getBoothSettings();
        const booth = store.setBoothSettings({
            ...initial, idleTimeoutSeconds: 60, clearSaves: !initial.clearSaves,
            audio: { ...initial.audio, alwaysMuted: !initial.audio.alwaysMuted },
        });
        store.setBoothPin("1234");
        const before = fs.readFileSync(settings);
        const pin = JSON.parse(before.toString()).boothPin;
        fs.writeFileSync(path.join(source, first), mine);
        const link = fs.linkSync;
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to !== settings || !String(from).endsWith(".tmp") || outcome === "success") return link(from, to);
            if (outcome === "applied then threw") link(from, to);
            throw new Error("settings link failed");
        });
        const result = await controller.resetSaveLocation();
        expect(result.ok).toBe(outcome === "success");
        const rejected = outcome === "rejected";
        if (rejected) expect(fs.readFileSync(settings)).toEqual(before);
        expect(fs.readFileSync(path.join(rejected ? source : target, first))).toEqual(mine);
        expect(fs.existsSync(path.join(rejected ? target : source, first))).toBe(false);
        expect(JSON.parse(fs.readFileSync(settings, "utf8")).boothPin).toEqual(pin);
        for (const current of [store, new SettingsStore(settings)]) {
            expect(current.getSavesDirectory()).toBe(rejected ? source : null);
            expect(current.get().theme).toBe("dark");
            expect(current.getBoothSettings()).toEqual(booth);
            expect(current.verifyBoothPin("1234")).toBe(true);
        }
    });

    it("keeps all four settings fields unchanged when persistence fails", () => {
        const store = controller["settingsStore"];
        const booth = store.getBoothSettings();
        const launcher = store.get();
        vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("publication refused"); });
        expect(() => store.update({ theme: "dark" })).toThrow("publication refused");
        expect(() => store.setBoothPin("1234")).toThrow("publication refused");
        expect(() => store.setBoothSettings({ ...booth, clearSaves: !booth.clearSaves })).toThrow("publication refused");
        expect(() => store.setSavesDirectory(null)).toThrow("publication refused");
        expect(fs.readFileSync(settings)).toEqual(original);
        for (const current of [store, new SettingsStore(settings)]) {
            expect(current.get()).toEqual(launcher);
            expect(current.getBoothSettings()).toEqual(booth);
            expect(current.hasBoothPin()).toBe(false);
            expect(current.getSavesDirectory()).toBe(source);
        }
    });
});

describe("booth settings recovery", () => {
    const gameId = "@test/story";

    beforeEach(() => {
        const game = path.join(root, "games", "test__story");
        const version = path.join(game, "versions", "sample");
        fs.mkdirSync(version, { recursive: true });
        const metadata = { schemaVersion: 1, gameId, version: "1.0.0" };
        fs.writeFileSync(path.join(game, "current.json"), JSON.stringify({
            ...metadata, installId: "sample", installedAt: "2026-01-01T00:00:00Z",
        }));
        fs.writeFileSync(path.join(version, "manifest.json"), JSON.stringify({
            ...metadata, title: "Story", author: "Test", hostApi: 1, capabilities: { quickStart: true }, entry: "index.html",
        }));
        controller.setSettings({ theme: "dark" });
        controller.setBoothSettings({ idleTimeoutSeconds: 60, keepScreenAwake: false, audio: { alwaysMuted: true } });
        controller.setBoothPin("1234");
    });

    afterEach(() => controller.quit());

    function interrupt(phase: "installed" | "refused" | "startup") {
        const { linkSync, readFileSync, openSync, statSync, lstatSync } = fs;
        let blocked = phase === "startup";
        function check(file: unknown): void {
            if (blocked && file === settings) throw new Error("EIO");
        }
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            if (to !== settings || !String(from).endsWith(".tmp") || phase === "installed") linkSync(from, to);
            if (to === settings && String(from).endsWith(".tmp")) {
                blocked = true;
                throw new Error("link EIO");
            }
        });
        vi.spyOn(fs, "readFileSync").mockImplementation((...args) => { check(args[0]); return readFileSync(...args); });
        vi.spyOn(fs, "openSync").mockImplementation((...args) => { check(args[0]); return openSync(...args); });
        vi.spyOn(fs, "statSync").mockImplementation((...args) => { check(args[0]); return statSync(...args); });
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => { check(args[0]); return lstatSync(...args); });
    }

    it.each(["installed", "refused"] as const)("reconciles a PIN clear (%s) before another write", phase => {
        Object.assign(controller, { openGameWindow: vi.fn() });
        interrupt(phase);
        expect(() => controller.setBoothPin(null)).toThrow(/unconfirmed/);
        expect(controller.saves.isAvailable()).toBe(true);
        expect(controller.startBooth(gameId)).toMatchObject({ ok: false, error: { code: "io_error" } });
        expect(controller.setSettings({ liveTiles: false })).toMatchObject({ ok: false, error: { code: "io_error" } });
        vi.restoreAllMocks();
        expect(controller.setSettings({ liveTiles: false }).ok).toBe(true);
        const configured = phase === "refused";
        expect(controller.snapshot().booth?.pinConfigured).toBe(configured);
        expect(new SettingsStore(settings).verifyBoothPin("1234")).toBe(configured);
        expect(controller.startBooth(gameId).ok).toBe(configured);
    });

    it.each(["installed", "refused"] as const)("merges a partial booth patch with the persisted timeout (%s)", phase => {
        interrupt(phase);
        expect(() => controller.setBoothSettings({ idleTimeoutSeconds: 120 })).toThrow(/unconfirmed/);
        vi.restoreAllMocks();
        const expected = { idleTimeoutSeconds: phase === "installed" ? 120 : 60, clearSaves: false, audio: { alwaysMuted: true } };
        expect(controller.setBoothSettings({ clearSaves: false })).toMatchObject({ ok: true, value: expected });
        expect(new SettingsStore(settings).getBoothSettings()).toMatchObject(expected);
    });

    it.each(["start", "snapshot"])("uses the recovered PIN and theme on the first %s", action => {
        interrupt("startup");
        controller = new AppController("test");
        Object.assign(controller, { openGameWindow: vi.fn() });
        expect(controller.snapshot().saveLocation.available).toBe(false);
        vi.restoreAllMocks();
        if (action === "start") expect(controller.startBooth(gameId).ok).toBe(true);
        expect(controller.snapshot()).toMatchObject({
            settings: { theme: "dark" }, booth: { pinConfigured: true, settings: { idleTimeoutSeconds: 60 } },
            saveLocation: { available: true, path: source },
        });
        expect(nativeTheme.themeSource).toBe("dark");
    });

    it("applies the installed theme even when publication reports an error", () => {
        const { linkSync } = fs;
        vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
            linkSync(from, to);
            if (to === settings && String(from).endsWith(".tmp")) throw new Error("link EIO");
        });
        expect(() => controller.setSettings({ theme: "light" })).toThrow(/link EIO/);
        expect(controller.snapshot().settings).toEqual(new SettingsStore(settings).get());
        expect(nativeTheme.themeSource).toBe("light");
    });
});

it("pauses saves on a missing settings name before sweeping an interrupted transaction", () => {
    const dir = fs.mkdtempSync(path.join(root, ".cleanup-"));
    const prior = path.join(dir, "saved.prior");
    fs.renameSync(settings, prior);
    const marker = path.join(dir, "marker.json");
    fs.writeFileSync(marker, JSON.stringify({
        createdAt: 0, createdAtISO: new Date(0).toISOString(), reason: "publishing", purpose: "transient", entries: {},
    }));
    if (process.platform !== "win32") fs.chmodSync(dir, 0o300);
    const restarted = new AppController("cold");
    expect(restarted.saves.isAvailable()).toBe(false);
    expect(() => restarted.saves.get("@test/story")).toThrow(/paused/);
    const result = restarted.setSettings({ theme: "dark" });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(prior) } });
    expect(fs.existsSync(settings)).toBe(false);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(fs.readFileSync(prior)).toEqual(original);
    expect(JSON.parse(fs.readFileSync(marker, "utf8")).purpose).toBe("preserved");
    if (process.platform !== "win32") expect(fs.lstatSync(dir).mode & 0o777).toBe(0o700);
    const stat = fs.lstatSync(prior, { bigint: true });
    const identity = `${prior} (dev=${stat.dev} ino=${stat.ino} size=${stat.size} mtimeNs=${stat.mtimeNs})`;
    expect(dialog.showErrorBox).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(identity));
    fs.writeFileSync(settings, original, { flag: "wx" });
    expect(restarted.saves.isAvailable()).toBe(true);
    expect(restarted.saves.directory).toBe(source);
    expect(fs.readFileSync(prior)).toEqual(original);
});

describe("removeGame saves cleanup", () => {
    it.each(["saves", "backups"] as const)("refuses to remove the game while another process holds the %s lock", async directory => {
        const gameId = "@test/remove";
        const file = path.join(source, SaveStore.fileNameFor(gameId));
        const backups = path.join(source, "backups");
        const store = new SaveStore(gameId, file, backups, "test");
        store.write({
            id: "slot-1",
            savedGame: { chapter: 1 },
            capture: null,
            metadata: null,
            compatibility: undefined,
            playtimeSeconds: undefined,
        });
        const backup = path.join(backups, "test__remove-2026-12-20_00-00-00-000-abcdef.nlsave");
        fs.mkdirSync(backups, { recursive: true });
        fs.copyFileSync(file, backup);
        const locked = directory === "saves" ? source : backups;
        const lockFile = path.join(locked, ".nlplayer-lock");
        fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: "other-writer", startedAt: Date.now() }));
        const remove = vi.spyOn(controller["library"], "remove").mockReturnValue(undefined as never);
        vi.spyOn(controller["library"], "get").mockReturnValue({ gameId, manifest: { title: "Test" } } as never);
        Object.assign(controller, { showMessage: vi.fn().mockResolvedValue({ response: 1 }) });

        expect(await controller.removeGame(gameId)).toMatchObject({
            ok: false, error: { code: "io_error", message: expect.stringContaining("Another NarraLeaf operation") },
        });
        expect(remove).not.toHaveBeenCalled();
        expect(fs.readFileSync(file).length).toBeGreaterThan(0);
        expect(fs.readFileSync(backup).length).toBeGreaterThan(0);
        expect(fs.existsSync(path.join(source, ".nlplayer-lock"))).toBe(directory === "saves");
        expect(fs.existsSync(lockFile)).toBe(true);

        fs.unlinkSync(lockFile);
        expect(await controller.removeGame(gameId)).toMatchObject({
            ok: true, value: { removed: true, savesDeleted: true },
        });
        expect(remove).toHaveBeenCalledWith(gameId);
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(backup)).toBe(false);
        expect(fs.existsSync(path.join(source, ".nlplayer-lock"))).toBe(false);
        expect(fs.existsSync(path.join(backups, ".nlplayer-lock"))).toBe(false);
    });
});
