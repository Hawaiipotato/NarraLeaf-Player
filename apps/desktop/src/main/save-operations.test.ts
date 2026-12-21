import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dialog } from "electron";
import { AppController } from "./app-controller";
import { saveManifest } from "./save-manifest";
import { SaveOperations, type SaveOperation, type SaveVersion } from "./save-operations";
import { SaveStoreError, SaveStoreRegistry } from "./save-store";

vi.mock("electron", () => ({ dialog: { showOpenDialog: vi.fn() } }));

const game = "@a/b";
let root: string;
let saves: string;
let directory: string;
let main: string;
let registry: SaveStoreRegistry;
let installation: string;

function start() {
    return new SaveStoreRegistry(saves, "test", directory, () => installation);
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "save-operations-"));
    saves = path.join(root, "saves");
    fs.mkdirSync(saves);
    directory = path.join(root, "private");
    installation = "first";
    registry = start();
    main = registry.filePathFor(game);
});

afterEach(() => {
    vi.restoreAllMocks();
    registry.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
});

function withRecords<T>(run: (db: Database.Database) => T): T {
    const db = new Database(path.join(directory, "operations.sqlite"), { fileMustExist: true });
    try { return run(db); } finally { db.close(); }
}

function records(): SaveOperation[] {
    return withRecords(db => db.prepare("SELECT record FROM operations ORDER BY rowid").pluck().all()
        .map(row => JSON.parse(String(row)) as SaveOperation));
}

function digest(file: string) {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

it("consumes selections once and invalidates earlier dialogs and committed writes", () => {
    const store = registry.get(game);
    store.setPersistence("progress", 1);
    const earlier = store.select("import");
    const latest = store.select("import");
    expect(earlier).toThrow(SaveStoreError);
    expect(latest()).toBe(store);
    expect(latest).toThrow(SaveStoreError);
    const remove = registry.removalDecision(game);
    store.setPersistence("progress", 2);
    expect(() => remove(true)).toThrow(SaveStoreError);
    const selected = store.select("import");
    store.setPersistence("progress", 3);
    expect(selected).toThrow(SaveStoreError);
    const exportNow = store.select("export");
    store.setPersistence("progress", 4);
    exportNow().exportTo(path.join(root, "export.nlsave"));
    expect(records().at(-1)?.version.commits).toBe(4);
});

it("rejects stale operations across reinstall, start and stop and a round trip between roots", () => {
    const stale = registry.get(game);
    const selected = stale.select("import");
    installation = "second";
    expect(selected).toThrow(SaveStoreError);
    registry.lifecycleChanged(game);
    const remove = registry.removalDecision(game);
    const relocate = registry.locationDecision();
    registry.setRunning(game, true);
    expect(() => registry.get(game).select("import")).toThrow(SaveStoreError);
    registry.setRunning(game, false);
    expect(relocate).toThrow(SaveStoreError);
    expect(() => remove(false)).toThrow(SaveStoreError);
    const previous = registry.get(game);
    const choose = previous.select("import");
    registry.setDirectory(root);
    registry.setDirectory(saves);
    expect(choose).toThrow(SaveStoreError);
    expect(() => previous.open()).toThrow(SaveStoreError);
    expect(fs.existsSync(main)).toBe(false);
});

// Recreate the durable state left by an earlier desktop build, independently of import support.
function objectId(file: string) {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
}

function historicalCopy(source: string, target: string, version: SaveVersion, phase: "synced" | "checked", candidateId?: string) {
    const parent = objectId(path.dirname(target));
    const db = new Database(source, { readonly: true, fileMustExist: true });
    const manifest = (() => {
        try { return db.transaction(() => saveManifest(db, game))(); } finally { db.close(); }
    })();
    const operation = new SaveOperations(directory).begin({
        ...(candidateId ? { kind: "backup", candidateId } : { kind: "candidate" }),
        version, target, parent, sourceManifest: manifest,
    });
    operation.writing();
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    operation.written(objectId(target), manifest);
    operation.synced();
    if (phase === "checked") {
        const stat = fs.statSync(target, { bigint: true });
        operation.checked({
            identity: `${objectId(target)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
            directory: parent, sha256: digest(target), manifest,
        });
    }
    return operation.id;
}

function historicalPair(source: string, commits: number, phase: "synced" | "checked" = "checked") {
    registry.closeAll();
    const version = { ...records()[1]!.version, commits };
    const candidate = historicalCopy(source, path.join(directory, ".import-abc123.tmp"), version, "checked");
    fs.mkdirSync(registry.backupsDirectory);
    historicalCopy(main, path.join(registry.backupsDirectory, "a__b-20261201.nlsave"), version, phase, candidate);
}

it("reports an interrupted backup before import while the main stays readable", () => {
    const store = registry.get(game);
    store.setPersistence("progress", 1);
    const file = path.join(root, "selected.nlsave");
    store.exportTo(file);
    store.setPersistence("progress", 2);
    historicalPair(file, 2, "synced");
    const before = records();
    const backup = before[3]!;
    const bytes = digest(backup.target);
    registry = start();
    expect(() => registry.get(game).importFrom(file)).toThrowError(expect.objectContaining({
        code: "conflict", details: expect.arrayContaining([backup.target]),
    }));
    expect(records()).toEqual(before);
    expect(digest(backup.target)).toBe(bytes);
    expect(registry.get(game).getPersistence("progress")).toBe(2);
});

it("holds one read view across the manifest and snapshot while a second writer tries to commit", () => {
    const store = registry.get(game);
    store.setPersistence("progress", 1);
    const begin = SaveOperations.prototype.begin;
    const writer = new Database(main, { timeout: 0 });
    const update = writer.prepare("UPDATE meta SET value = 'later' WHERE key = 'lastPlayerVersion'");
    let attempted = false;
    vi.spyOn(SaveOperations.prototype, "begin").mockImplementationOnce(function (this: SaveOperations, intent) {
        attempted = true;
        expect(() => update.run()).toThrowError(expect.objectContaining({ code: "SQLITE_BUSY" }));
        return begin.call(this, intent);
    });
    try {
        store.exportTo(path.join(root, "export.nlsave"));
        expect(attempted).toBe(true);
        expect(update.run().changes).toBe(1);
        expect(records()[1]?.proof?.manifest).toEqual(records()[0]?.proof?.manifest);
    } finally { writer.close(); }
});

it("preserves the first committed transaction when recording completion fails", () => {
    new SaveOperations(directory).initialize();
    withRecords(db => db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON operations
        WHEN NEW.phase='checked' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`));
    expect(() => registry.get(game).setPersistence("progress", 7)).toThrow();
    registry.closeAll();
    const before = digest(main);
    expect(records()[0]).toMatchObject({ phase: "synced", target: main });
    registry = start();
    expect(() => registry.get(game).setPersistence("progress", 8)).toThrow(SaveStoreError);
    expect(() => registry.prepareRemoval(game)).toThrow(SaveStoreError);
    expect(() => registry.checkRelocation(root)).toThrow(SaveStoreError);
    expect(digest(main)).toEqual(before);
    expect(records()).toHaveLength(1);
});

it.each(["a__b.nlsave.old-previous", ".import-previous.tmp", "a__b.nlsave-journal", "a__b.nlsave-wal"])(
    "keeps %s in place during startup, launch checks and first write", name => {
        const leftover = path.join(saves, name);
        fs.writeFileSync(leftover, "pending");
        registry = start();
        const store = registry.get(game);
        expect(() => store.listForLauncher()).toThrowError(expect.objectContaining({ details: expect.arrayContaining([leftover]) }));
        expect(() => store.open()).toThrow(SaveStoreError);
        expect(() => registry.checkRelocation(root)).toThrow(SaveStoreError);
        expect(fs.readFileSync(leftover, "utf8")).toBe("pending");
        expect(fs.existsSync(main)).toBe(false);
    });

it("keeps a private orphan separate from normal gameplay and refuses to resume import", () => {
    const store = registry.get(game);
    store.setPersistence("progress", 5);
    const source = path.join(root, "external.nlsave");
    store.exportTo(source);
    const orphan = path.join(directory, ".import-interrupted.tmp");
    fs.writeFileSync(orphan, "unknown");
    registry.closeAll();
    registry = start();
    expect(() => registry.get(game).importFrom(source)).toThrow(SaveStoreError);
    expect(registry.get(game).getPersistence("progress")).toBe(5);
    expect(fs.readFileSync(orphan, "utf8")).toBe("unknown");
});

it("locates both the verified backup and its candidate when the main goes missing", () => {
    const store = registry.get(game);
    store.setPersistence("progress", 1);
    const selected = path.join(root, "source.nlsave");
    store.exportTo(selected);
    store.setPersistence("progress", 2);
    historicalPair(selected, 2);
    const history = records();
    const [, , candidate, backup] = history;
    registry = start();
    expect(registry.get(game).select("import")().prepareImport(selected).current?.persistence).toBe(1);
    expect(registry.get(game).getPersistence("progress")).toBe(2);
    expect(records()).toEqual(history);
    expect(fs.readdirSync(registry.backupsDirectory)).toEqual([path.basename(backup!.target)]);
    registry.closeAll();
    fs.renameSync(main, path.join(root, "moved.nlsave"));
    for (let i = 0; i < 2; i++) {
        registry = start();
        expect(() => registry.listForLauncher(game)).toThrowError(expect.objectContaining({
            details: expect.arrayContaining([main, backup!.target, candidate!.target]),
        }));
        expect(() => registry.get(game).setPersistence("progress", 0)).toThrow(SaveStoreError);
        expect(fs.existsSync(main)).toBe(false);
        expect(digest(backup!.target)).toBe(backup!.proof?.sha256);
        expect(digest(candidate!.target)).toBe(candidate!.proof?.sha256);
        registry.closeAll();
    }
});

it("does not mistake a completed uninstall for an interrupted import on reinstall", () => {
    const store = registry.get(game);
    store.open();
    const source = path.join(root, "source.nlsave");
    store.exportTo(source);
    historicalPair(source, 0);
    registry.removalDecision(game)(true);
    const clean = registry.prepareRemoval(game);
    registry.lifecycleChanged(game);
    clean();
    expect(fs.existsSync(main)).toBe(false);
    installation = "second";
    registry.lifecycleChanged(game);
    registry.get(game).setPersistence("progress", 1);
    expect(registry.get(game).getPersistence("progress")).toBe(1);
});

it("invalidates deletion when the main was updated outside the prompt", () => {
    registry.get(game).setPersistence("progress", 1);
    registry.closeAll();
    const confirm = registry.removalDecision(game);
    const writer = new Database(main, { fileMustExist: true });
    try { writer.prepare("UPDATE persistence SET value_json = '21'").run(); } finally { writer.close(); }
    expect(() => confirm(true)).toThrow(SaveStoreError);
    expect(registry.get(game).getPersistence("progress")).toBe(21);
});

it("protects an interrupted candidate even when the installation has no current save", () => {
    const selected = path.join(root, "external.nlsave");
    const other = new SaveStoreRegistry(root, "test", path.join(root, "other"));
    other.get(game).setPersistence("progress", 1);
    other.closeAll();
    fs.renameSync(other.filePathFor(game), selected);
    new SaveOperations(directory).initialize();
    historicalCopy(selected, path.join(directory, ".import-abc123.tmp"), {
        gameId: game, installation, lifecycle: 0, root: saves, rootId: objectId(saves), rootGeneration: 0,
        main, fileId: null, commits: 0,
    }, "synced");
    const [pending] = records();
    expect(pending).toMatchObject({ kind: "candidate", phase: "synced" });
    registry.closeAll();
    registry = start();
    expect(() => registry.get(game).importFrom(selected)).toThrowError(expect.objectContaining({
        code: "conflict", details: expect.arrayContaining([main, pending!.target]),
    }));
    expect(records()).toEqual([pending]);
    expect(() => registry.listForLauncher(game)).toThrowError(expect.objectContaining({
        details: expect.arrayContaining([main, pending!.target]),
    }));
    expect(() => registry.get(game).open()).toThrow(SaveStoreError);
    expect(() => registry.prepareRemoval(game)).toThrow(SaveStoreError);
    expect(() => registry.checkRelocation(root)).toThrow(SaveStoreError);
    expect(fs.existsSync(main)).toBe(false);
    expect(digest(pending!.target)).toBe(digest(selected));
});

function controllerFor(saves: SaveStoreRegistry, defaultDir: string) {
    const settings = vi.fn();
    const remove = vi.fn();
    const close = vi.fn();
    const prompt = vi.fn().mockResolvedValue({ response: 1 });
    const controller: AppController = Object.assign(Object.create(AppController.prototype), {
        library: { get: () => ({ gameId: game, manifest: { title: "test", hostApi: 1, capabilities: {} } }), remove },
        saves, running: new Map(), paths: { savesDir: defaultDir, gamesDir: path.join(root, "games") },
        settingsStore: { setSavesDirectory: settings }, showMessage: prompt, closeGameWindow: close,
        notifyLibraryChanged: vi.fn(),
    });
    return { controller, settings, remove, close, prompt };
}

function selectFolder(dir?: string) {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: !dir, filePaths: dir ? [dir] : [] });
}

function missingMain() {
    const original = registry.get(game);
    original.setPersistence("progress", 1);
    const selected = path.join(root, "selected.nlsave");
    original.exportTo(selected);
    original.setPersistence("progress", 2);
    historicalPair(selected, 2);
    fs.renameSync(main, path.join(root, "away.nlsave"));
    return { selected, candidate: records()[2]!, backup: records()[3]! };
}

it("keeps the checked group together across relocation, reset, deletion and a cold first write", async () => {
    const { selected, candidate, backup } = missingMain();
    const archive = path.join(root, "archive");
    fs.mkdirSync(archive);
    const defaults = path.join(root, "default");
    const receipt = path.join(directory, "operations.sqlite");
    const files = [receipt, candidate.target, backup.target, selected];
    const before = files.map(digest);
    const expected = { ok: false, error: { reason: "save_recovery_required", code: "conflict",
        recovery: { gameId: game, registryPath: receipt, operationId: candidate.id, files: expect.arrayContaining([
            expect.objectContaining({ path: main, role: "main", status: "missing" }),
            expect.objectContaining({ path: candidate.target, operationId: candidate.id, phase: "checked",
                role: "candidate", evidence: expect.objectContaining({ validPersistence: 1 }) }),
            expect.objectContaining({ path: backup.target, candidateId: candidate.id, operationId: backup.id,
                role: "backup", evidence: expect.objectContaining({ validPersistence: 1 }) }),
        ]) } } };
    for (let cold = 0; cold < 2; cold++) {
        registry = start();
        const { controller, settings, remove, close, prompt } = controllerFor(registry, defaults);
        expect(controller.listSaves(game)).toMatchObject(expected);
        selectFolder();
        expect(await controller.chooseSaveLocation()).toEqual({ ok: true, value: null });
        prompt.mockResolvedValueOnce({ response: 2 });
        expect(await controller.removeGame(game)).toMatchObject({ ok: true, value: { removed: false } });
        const writes = vi.spyOn(fs, "writeFileSync");
        selectFolder(archive);
        expect(await controller.chooseSaveLocation()).toMatchObject(expected);
        expect(writes).not.toHaveBeenCalled();
        writes.mockRestore();
        expect(await controller.resetSaveLocation()).toMatchObject(expected);
        expect(fs.existsSync(defaults)).toBe(false);
        expect(() => registry.setDirectory(archive)).toThrow(SaveStoreError);
        expect(registry.directory).toBe(saves);
        expect(await controller.removeGame(game)).toMatchObject(expected);
        expect(() => registry.prepareRemoval(game)).toThrow(SaveStoreError);
        for (const spy of [settings, remove, close]) expect(spy).not.toHaveBeenCalled();
        for (const mode of ["start", "continue"] as const) {
            expect(await controller.launchGame({ gameId: game, mode })).toMatchObject(expected);
        }
        expect(await controller.exportSave(game)).toMatchObject(expected);
        expect(await controller.importSave(game)).toMatchObject(expected);
        expect(controller.deleteSave(game, "slot")).toMatchObject(expected);
        expect(controller.readSavePreview(game, "slot")).toMatchObject(expected);
        const store = registry.get(game);
        for (const attempt of [() => store.open(), () => store.setPersistence("new", 0), () => store.clearAll(),
            () => store.importFrom(selected), () => store.exportTo(path.join(root, "out.nlsave"))]) {
            expect(attempt).toThrowError(expect.objectContaining({ reason: "save_recovery_required" }));
        }
        expect(fs.existsSync(main)).toBe(false);
        expect(fs.readdirSync(archive)).toEqual([]);
        expect(files.map(digest)).toEqual(before);
        registry.closeAll();
    }
    const unrelated = registry.get("@a/unrelated");
    unrelated.setPersistence("new", 3);
    expect(unrelated.getPersistence("new")).toBe(3);
    expect(() => registry.get(game).open()).toThrow(SaveStoreError);
});

it("checks a destination group before moving even a healthy source", async () => {
    const { backup } = missingMain();
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    registry = new SaveStoreRegistry(other, "test", directory);
    registry.get(game).setPersistence("current", 5);
    const { controller, settings } = controllerFor(registry, saves);
    selectFolder(saves);
    for (const action of [() => controller.chooseSaveLocation(), () => controller.resetSaveLocation()]) {
        expect(await action()).toMatchObject({ ok: false, error: { reason: "save_recovery_required",
            details: expect.arrayContaining([main, backup.target]) } });
    }
    expect(settings).not.toHaveBeenCalled();
    expect(registry.get(game).getPersistence("current")).toBe(5);
    expect(fs.existsSync(main)).toBe(false);
});

it("recognizes a previously separated backup with a collision suffix after restart", () => {
    const { backup, candidate } = missingMain();
    const archive = path.join(root, "archive");
    fs.mkdirSync(path.join(archive, "backups"), { recursive: true });
    const actual = path.join(archive, "backups", "a__b-20261201-2.nlsave");
    fs.renameSync(backup.target, actual);
    registry = new SaveStoreRegistry(archive, "test", directory);
    expect(controllerFor(registry, saves).controller.listSaves(game)).toMatchObject({ ok: false, error: {
        recovery: { files: expect.arrayContaining([expect.objectContaining({ path: actual, recordedPath: backup.target,
            candidateId: candidate.id })]) } } });
    expect(() => registry.get(game).open()).toThrow(SaveStoreError);
    expect(() => registry.prepareRemoval(game)).toThrow(SaveStoreError);
});

it("moves a healthy main with its historical backup and restores the default directory", async () => {
    const { backup } = missingMain();
    fs.renameSync(path.join(root, "away.nlsave"), main);
    const archive = path.join(root, "archive");
    fs.mkdirSync(archive);
    const { controller, settings } = controllerFor(registry, saves);
    selectFolder(archive);
    expect(await controller.chooseSaveLocation()).toMatchObject({ ok: true, value: { moved: 1 } });
    expect(registry.get(game).getPersistence("progress")).toBe(2);
    expect(await controller.resetSaveLocation()).toMatchObject({ ok: true, value: { moved: 1 } });
    expect(settings.mock.calls.map(call => [call[0]])).toEqual([[archive], [null]]);
    expect(settings.mock.calls.every(call => typeof call[1] === "function")).toBe(true);
    expect(digest(backup.target)).toBe(backup.proof!.sha256);
    expect(registry.get(game).getPersistence("progress")).toBe(2);
});

it("allows an independent same-name backup in another root while the registered pair stays put", () => {
    const { selected, backup } = missingMain();
    const other = path.join(root, "independent");
    const actual = path.join(other, "backups", path.basename(backup.target));
    fs.mkdirSync(path.dirname(actual), { recursive: true });
    fs.copyFileSync(selected, actual);
    expect(digest(actual)).not.toBe(digest(backup.target));
    const second = new SaveStoreRegistry(other, "test", directory);
    expect(second.listForLauncher(game)).toEqual({ headers: [], fileState: "absent" });
    expect(() => registry.get(game).open()).toThrow(SaveStoreError);
});

it("keeps both healthy progress files when the user cancels a conflict or a missing-drive switch", async () => {
    const archive = path.join(root, "archive");
    fs.mkdirSync(archive);
    registry.get(game).setPersistence("progress", 3);
    registry.closeAll();
    const other = new SaveStoreRegistry(archive, "test", directory);
    other.get(game).setPersistence("progress", 9);
    other.closeAll();
    const target = other.filePathFor(game);
    const before = [main, target].map(digest);
    const { controller, settings, prompt } = controllerFor(registry, saves);
    prompt.mockResolvedValueOnce({ response: 2 });
    selectFolder(archive);
    expect(await controller.chooseSaveLocation()).toEqual({ ok: true, value: null });
    const detached = path.join(root, "detached");
    fs.renameSync(saves, detached);
    selectFolder(archive);
    expect(await controller.chooseSaveLocation()).toEqual({ ok: true, value: null });
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(settings).not.toHaveBeenCalled();
    expect(fs.existsSync(saves)).toBe(false);
    expect([path.join(detached, path.basename(main)), target].map(digest)).toEqual(before);
});
