import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dialog } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppController } from "./app-controller";
import { SaveStoreRegistry } from "./save-store";
import { t } from "./i18n";
import { createSave } from "./save-import-fixtures";

vi.mock("electron", () => ({
    app: { getPath: () => os.tmpdir() },
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
}));

const game = "@a/b";
let root: string;
let main: string;
let copy: string;
let saves: SaveStoreRegistry;
let controller: AppController;
let installation: string | null;
let activateVersion: ReturnType<typeof vi.fn<(gameId: string, installId: string) => { version: string } | null>>;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "controller-saves-"));
    const dir = path.join(root, "saves");
    fs.mkdirSync(dir);
    installation = "first";
    saves = new SaveStoreRegistry(dir, "test", path.join(root, "private"), () => installation);
    activateVersion = vi.fn(() => null);
    controller = Object.assign(Object.create(AppController.prototype), {
        saves,
        notifyLibraryChanged: vi.fn(),
        library: { get: () => installation && { gameId: game }, activateVersion },
        running: new Map(),
    });
    main = saves.filePathFor(game);
    copy = path.join(root, "snapshot.nlsave");
});

afterEach(() => {
    vi.clearAllMocks();
    saves.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
});

it("invalidates the native save dialog when the installation changes", async () => {
    saves.get(game).setPersistence("level", 1);
    vi.mocked(dialog.showSaveDialog).mockImplementationOnce(async () => {
        installation = "second";
        return { canceled: false, filePath: copy };
    });
    expect(await controller.exportSave(game)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(fs.existsSync(copy)).toBe(false);
});

it("refreshes the cached save store after activating an installed game version", () => {
    saves.get(game).setPersistence("level", 1);
    const cached = saves.get(game);
    activateVersion.mockImplementationOnce((_gameId, installId) => {
        if (installId !== "second") return null;
        installation = "second";
        return { version: "1.0.0" };
    });

    expect(controller.activateGameVersion(game, "second")).toEqual({ ok: true, value: { version: "1.0.0" } });
    expect(activateVersion).toHaveBeenCalledWith(game, "second");

    const refreshed = saves.get(game);
    expect(refreshed).not.toBe(cached);
    expect(() => refreshed.checkLaunch()).not.toThrow();
    expect(refreshed.getPersistence("level")).toBe(1);
    expect(refreshed.listForLauncher()).toMatchObject({ fileState: "persistence" });
    expect(controller.notifyLibraryChanged).toHaveBeenCalledWith(true);
});

it("rejects import after a complete game session during selection", async () => {
    vi.mocked(dialog.showOpenDialog).mockImplementationOnce(async () => {
        saves.setRunning(game, true);
        saves.setRunning(game, false);
        return { canceled: false, filePaths: [copy] };
    });
    expect(await controller.importSave(game)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(fs.existsSync(main)).toBe(false);
});

it("returns a cancellation without creating a main or operations directory", async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await controller.importSave(game)).toEqual({ ok: true, value: null });
    expect(fs.readdirSync(root, { recursive: true })).toEqual(["saves"]);
});

it("defaults to cancel when reviewing creation and leaves the file system untouched", async () => {
    const file = createSave(root);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    expect(await controller.importSave(game)).toEqual({ ok: true, value: null });
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        defaultId: 1, cancelId: 1, buttons: [t("common.import"), t("common.cancel")],
        message: expect.stringContaining(game), detail: expect.stringContaining(t("saves.fileAbsent")),
    }));
    expect(fs.existsSync(main)).toBe(false);
    expect(fs.existsSync(path.join(root, "private"))).toBe(false);
    expect(fs.existsSync(saves.backupsDirectory)).toBe(false);
});

it("shows both versions before replacement and leaves the current game usable on cancel", async () => {
    saves.get(game).setPersistence("level", 1);
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: copy });
    expect(await controller.exportSave(game)).toEqual({ ok: true, value: { path: copy } });
    saves.get(game).setPersistence("level", 2);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [copy] });
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    expect(await controller.importSave(game)).toEqual({ ok: true, value: null });
    const options = vi.mocked(dialog.showMessageBox).mock.calls[0]![0];
    expect(options).toMatchObject({ defaultId: 1, cancelId: 1, message: expect.stringContaining(game),
        buttons: [t("saves.dialog.replace"), t("common.cancel")] });
    const detail = options.detail!;
    expect(detail).toContain(copy);
    expect(detail).toContain(main);
    expect(detail.split(t("saves.dialog.contents", { slots: 0, keys: 1 }))).toHaveLength(3);
    expect(new Set(detail.match(/[a-f0-9]{16}/g)).size).toBe(2);
    expect(fs.existsSync(saves.backupsDirectory)).toBe(false);
    expect(saves.get(game).getPersistence("level")).toBe(2);
    saves.get(game).setPersistence("level", 3);
    expect(saves.get(game).getPersistence("level")).toBe(3);
});

it("shows progress in an old main and leaves an import with a journal untouched", () => {
    saves.get(game).setPersistence("level", 3);
    saves.closeAll();
    const old = main + ".old-previous";
    const tmp = path.join(saves.directory, ".import-previous.tmp");
    fs.renameSync(main, old);
    fs.copyFileSync(old, tmp);
    fs.writeFileSync(tmp + "-journal", "pending");
    const result = controller.listSaves(game);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected recovery details");
    expect(result.error.message).toContain(old);
    expect(result.error.message).toContain(tmp + "-journal");
    expect(result.error.message).toContain(t("saves.keyResults", { validPersistence: 1, invalidPersistence: 0 }));
    expect(fs.readFileSync(tmp + "-journal", "utf8")).toBe("pending");
    expect(fs.existsSync(main)).toBe(false);
});

it("replaces the reviewed main and preserves its previous bytes in an independent backup", async () => {
    saves.get(game).setPersistence("level", 1);
    const previous = fs.readFileSync(main);
    const file = createSave(root);
    const incoming = fs.readFileSync(file);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    expect(await controller.importSave(game)).toEqual({ ok: true, value: { imported: true, slotCount: 0 } });
    expect(controller.notifyLibraryChanged).toHaveBeenCalledExactlyOnceWith(true);
    expect(fs.readFileSync(main)).toEqual(incoming);
    expect(fs.readFileSync(file)).toEqual(incoming);
    const backups = fs.readdirSync(saves.backupsDirectory);
    expect(backups).toHaveLength(1);
    const backup = path.join(saves.backupsDirectory, backups[0]!);
    expect(fs.statSync(backup).nlink).toBe(1);
    expect(fs.readFileSync(backup)).toEqual(previous);
    saves.closeAll();
    expect(saves.get(game).getAllPersistence()).toEqual({});
});

it.each(["installation", "source", "main", "session"])("rejects confirmation after a change to the %s", async change => {
    const store = saves.get(game);
    store.setPersistence("level", 1);
    const file = createSave(root);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
    vi.mocked(dialog.showMessageBox).mockImplementationOnce(async () => {
        if (change === "installation") installation = "second";
        if (change === "source") {
            fs.copyFileSync(file, copy);
            fs.renameSync(copy, file);
        }
        if (change === "main") store.setPersistence("level", 2);
        if (change === "session") {
            saves.setRunning(game, true);
            saves.setRunning(game, false);
        }
        return { response: 0, checkboxChecked: false };
    });
    expect(await controller.importSave(game)).toMatchObject({ ok: false });
    expect(dialog.showMessageBox).toHaveBeenCalledOnce();
    expect(controller.notifyLibraryChanged).not.toHaveBeenCalled();
    expect(fs.existsSync(saves.backupsDirectory)).toBe(false);
    saves.closeAll();
    expect(saves.get(game).getPersistence("level")).toBe(change === "main" ? 2 : 1);
});
