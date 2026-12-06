import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isBackupOfGame, SaveStore, SaveStoreError } from "./save-store";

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

/** A store that wrote one slot, so its file carries the gameId the backup check reads. */
function writeSave(gameId: string): void {
    const store = new SaveStore(gameId, path.join(root, SaveStore.fileNameFor(gameId)), backupsDir, "0.0.0-test");
    store.open();
    store.write({
        id: "slot-1",
        savedGame: { meta: { lastSentence: "Hello", lastSpeaker: "Alice" } },
        capture: null,
        metadata: null,
        compatibility: undefined,
        playtimeSeconds: undefined,
    });
    store.close();
}

describe("isBackupOfGame", () => {
    it("recognises a game's own backup", () => {
        writeSave("@a/b");
        const backup = path.join(backupsDir, "a__b-2026-12-05_00-00-00-000-abc123.nlsave");
        fs.copyFileSync(path.join(root, SaveStore.fileNameFor("@a/b")), backup);
        expect(isBackupOfGame(backup, "@a/b")).toBe(true);
    });

    it("keeps a backup whose name only shares the prefix", () => {
        writeSave("@a/b");
        writeSave("@a/b-extra");
        const other = path.join(backupsDir, "a__b-extra-2026-12-05_00-00-00-000-def456.nlsave");
        fs.copyFileSync(path.join(root, SaveStore.fileNameFor("@a/b-extra")), other);
        expect(isBackupOfGame(other, "@a/b")).toBe(false);
        expect(isBackupOfGame(other, "@a/b-extra")).toBe(true);
    });

    it("claims nothing for a file that is not a save", () => {
        const stray = path.join(backupsDir, "notes.txt");
        fs.writeFileSync(stray, "not a save");
        expect(isBackupOfGame(stray, "@a/b")).toBe(false);
        expect(isBackupOfGame(path.join(backupsDir, "missing.nlsave"), "@a/b")).toBe(false);
    });
});

describe("exportTo", () => {
    it("refuses to export over another game's save file", () => {
        writeSave("@a/b");
        writeSave("@a/b-extra");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const victim = path.join(root, SaveStore.fileNameFor("@a/b-extra"));
        const before = fs.readFileSync(victim);
        expect(() => store.exportTo(victim)).toThrow(SaveStoreError);
        expect(fs.readFileSync(victim).equals(before)).toBe(true);
        store.close();
    });

    it("exports over its own earlier export", () => {
        writeSave("@a/b");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const destination = path.join(root, "export.nlsave");
        store.exportTo(destination);
        expect(() => store.exportTo(destination)).not.toThrow();
        expect(isBackupOfGame(destination, "@a/b")).toBe(true);
        store.close();
    });

    it("exports over a file that is not a save", () => {
        writeSave("@a/b");
        const store = new SaveStore("@a/b", path.join(root, SaveStore.fileNameFor("@a/b")), backupsDir, "0.0.0-test");
        store.open();
        const destination = path.join(root, "notes.txt");
        fs.writeFileSync(destination, "not a save");
        expect(() => store.exportTo(destination)).not.toThrow();
        expect(isBackupOfGame(destination, "@a/b")).toBe(true);
        store.close();
    });
});
