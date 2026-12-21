import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { dialog } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSave, gameId, slotColumns } from "./save-import-fixtures";
import { AppController } from "./app-controller";
import type { SaveOperation } from "./save-operations";
import { SaveStore, SaveStoreRegistry, type SaveSummary, validateSaveFile } from "./save-store";

vi.mock("electron", () => ({
    app: { getPath: () => os.tmpdir() },
    dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
}));

let root: string;
let backupsDir: string;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nlplayer-backups-"));
    backupsDir = path.join(root, "backups");
    fs.mkdirSync(backupsDir, { recursive: true });
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

/** The summary must come from the import itself. Verify the selected source even on failure. */
function importSave(store: SaveStore, source: string): SaveSummary {
    const original = fs.readFileSync(source);
    try {
        return store.importFrom(source);
    } finally {
        expect(fs.readFileSync(source).equals(original)).toBe(true);
    }
}

describe("desktop import success", () => {
    it("imports a save whose extra column carries a default, and writes to it", () => {
        const candidate = createSave(root, {
            slots: `CREATE TABLE slots (${slotColumns.join(", ")}, extra TEXT NOT NULL DEFAULT 'x')`,
        });
        const store = new SaveStore(gameId, path.join(root, "live.nlsave"), backupsDir, "0.0.0-test");
        store.open();
        try {
            expect(importSave(store, candidate).count).toBe(0);
            store.write({
                id: "slot-1",
                savedGame: { meta: { lastSentence: "Hello" } },
                capture: null,
                metadata: null,
                compatibility: undefined,
                playtimeSeconds: undefined,
            });
            expect(store.listHeaders().map(header => header.id)).toEqual(["slot-1"]);
        } finally {
            store.close();
        }
        const db = new Database(store.filePath, { readonly: true, fileMustExist: true });
        try {
            expect(db.prepare("SELECT extra FROM slots WHERE id = 'slot-1'").pluck().get()).toBe("x");
        } finally {
            db.close();
        }
    });

    it("skips backup only for an absent source and backs up an empty store", () => {
        const candidate = path.join(root, "candidate.nlsave");
        new SaveStore(gameId, candidate, backupsDir, "first").open().close();
        const store = new SaveStore(gameId, path.join(root, "live.nlsave"), backupsDir, "version");
        try {
            expect(importSave(store, candidate).count).toBe(0);
            expect(validateSaveFile(store.filePath, gameId).count).toBe(0);
            expect(fs.readdirSync(backupsDir)).toEqual([]);
            expect(importSave(store, candidate).count).toBe(0);
            const backups = fs.readdirSync(backupsDir);
            expect(backups).toHaveLength(1);
            expect(validateSaveFile(path.join(backupsDir, backups[0]!), gameId).count).toBe(0);
        } finally {
            store.close();
        }
    });

    it("imports an older save and creates its missing persistence table", () => {
        const candidate = createSave(root, {
            version: 0,
            meta: "CREATE TABLE meta (key TEXT UNIQUE, value TEXT NOT NULL)",
            slots: `CREATE TABLE slots (${slotColumns.join(", ").replace("id TEXT PRIMARY KEY", "id TEXT UNIQUE")}, legacy TEXT, "check" TEXT)`,
            persistence: null,
        });
        const store = new SaveStore(gameId, path.join(root, SaveStore.fileNameFor(gameId)), backupsDir, "0.0.0-test").open();
        try {
            expect(validateSaveFile(candidate, gameId).count).toBe(0);
            expect(importSave(store, candidate).count).toBe(0);
            store.write({
                id: "slot-1",
                savedGame: { chapter: 3 },
                capture: null,
                metadata: null,
                compatibility: undefined,
                playtimeSeconds: undefined,
            });
            expect(store.read("slot-1")?.savedGame).toEqual({ chapter: 3 });
            store.setPersistence("chapter", 3);
            expect(store.getPersistence("chapter")).toBe(3);
        } finally {
            store.close();
        }
    });

    it("imports the desktop Player fixture with its slots and persistence", () => {
        const fixtureGameId = "@narraleaf/fixture";
        const candidate = fileURLToPath(new URL("../../../../fixtures/saves/desktop.nlsave", import.meta.url));
        const store = new SaveStore(
            fixtureGameId,
            path.join(root, SaveStore.fileNameFor(fixtureGameId)),
            backupsDir,
            "0.0.0-test",
        ).open();
        try {
            expect(importSave(store, candidate)).toMatchObject({
                count: 2,
                latestSaveId: "@autosave.0",
                latestLine: "Autosaved line",
            });
            store.close();
            expect(store.summary()).toMatchObject({ count: 2, latestSaveId: "@autosave.0", latestLine: "Autosaved line" });
            expect(store.read("slot-1")).toMatchObject({
                metadata: { capture: expect.stringMatching(/^data:image\/png;base64,/) },
                savedGame: { state: { chapter: 2, flags: [true, false] } },
            });
            expect(store.getAllPersistence()).toEqual({ volume: 0.8, seen: { endings: ["a", "b"] } });
        } finally {
            store.close();
        }
    });

    it("backs up an already empty main and publishes the selected progress", () => {
        const file = path.join(root, "selected.nlsave");
        const source = new SaveStore(gameId, file, backupsDir, "test");
        try { source.setPersistence("level", 4); } finally { source.close(); }
        const store = new SaveStore(gameId, path.join(root, "live.nlsave"), backupsDir, "test").open();
        try {
            expect(importSave(store, file).count).toBe(0);
            store.close();
            expect(store.getPersistence("level")).toBe(4);
            const backups = fs.readdirSync(backupsDir);
            expect(backups).toHaveLength(1);
            const backup = path.join(backupsDir, backups[0]!);
            expect(validateSaveFile(backup, gameId).count).toBe(0);
            expect(new SaveStore(gameId, backup, backupsDir, "test").getAllPersistence()).toEqual({});
        } finally {
            store.close();
        }
    });

    it("preserves the previous progress in a verified backup linked to the imported candidate", () => {
        const directory = path.join(root, "private");
        const saves = path.join(root, "saves");
        fs.mkdirSync(saves);
        const start = () => new SaveStoreRegistry(saves, "test", directory, () => "first");
        const registry = start();
        const store = registry.get(gameId);
        const main = store.filePath;
        const file = path.join(root, "selected.nlsave");
        const digest = (name: string) => createHash("sha256").update(fs.readFileSync(name)).digest("hex");
        try {
            store.setPersistence("progress", 1);
            store.exportTo(file);
            store.setPersistence("progress", 2);
            store.close();
            const before = digest(main);
            expect(importSave(store, file).count).toBe(0);
            store.close();
            expect(digest(main)).not.toEqual(before);
            const db = new Database(path.join(directory, "operations.sqlite"), { readonly: true, fileMustExist: true });
            try {
                const rows = db.prepare("SELECT record FROM operations ORDER BY rowid").pluck().all()
                    .map(row => JSON.parse(String(row)) as SaveOperation);
                const [creation, snapshot, candidate, backup] = rows;
                expect(creation?.version.fileId).toBeNull();
                expect(candidate).toMatchObject({ kind: "candidate", id: expect.any(String) });
                expect(snapshot?.sourceManifest).toEqual(candidate?.proof?.manifest);
                expect(candidate?.source?.sha256).toEqual(digest(file));
                expect(backup).toMatchObject({ kind: "backup", phase: "checked", candidateId: candidate!.id,
                    version: { installation: "first", main, commits: 2 }, proof: { manifest: backup?.sourceManifest } });
                expect(backup?.proof?.sha256).toEqual(digest(backup!.target));
                expect(backup?.proof?.manifest).not.toEqual(snapshot?.proof?.manifest);
                expect(new SaveStore(gameId, backup!.target, backupsDir, "test").getPersistence("progress")).toBe(2);
            } finally {
                db.close();
            }
        } finally {
            registry.closeAll();
        }
        const restarted = start();
        try { expect(restarted.get(gameId).getPersistence("progress")).toBe(1); } finally { restarted.closeAll(); }
    });

    it("reports the published slot count and refreshes the library after import", async () => {
        const id = "@narraleaf/fixture";
        const file = fileURLToPath(new URL("../../../../fixtures/saves/desktop.nlsave", import.meta.url));
        const saves = new SaveStoreRegistry(root, "test", path.join(root, "private"), () => "first");
        const notifyLibraryChanged = vi.fn();
        const controller: AppController = Object.assign(Object.create(AppController.prototype), {
            saves, library: { get: () => ({ gameId: id }) }, running: new Map(), notifyLibraryChanged,
        });
        vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
        try {
            expect(await controller.importSave(id)).toEqual({ ok: true, value: { imported: true, slotCount: 2 } });
            expect(notifyLibraryChanged).toHaveBeenCalledExactlyOnceWith(true);
            saves.closeAll();
            expect(saves.get(id).summary()).toMatchObject({ count: 2, latestSaveId: "@autosave.0" });
        } finally {
            saves.closeAll();
        }
    });
});
