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
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
}));

const game = "@a/b";
let root: string;
let main: string;
let copy: string;
let saves: SaveStoreRegistry;
let controller: AppController;
let installation: string | null;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "controller-saves-"));
    const dir = path.join(root, "saves");
    fs.mkdirSync(dir);
    installation = "first";
    saves = new SaveStoreRegistry(dir, "test", path.join(root, "private"), () => installation);
    controller = Object.assign(Object.create(AppController.prototype), {
        saves, library: { get: () => installation && { gameId: game } }, running: new Map(),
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

it("distinguishes unavailable atomic creation from replacement in the launcher result", async () => {
    const file = createSave(root);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
    expect(await controller.importSave(game)).toEqual({ ok: false, error: {
        code: "unsupported", reason: "save_import_atomic_create_unavailable", message: t("errors.importFailed"),
    } });
    expect(fs.existsSync(main)).toBe(false);
    expect(fs.existsSync(path.join(root, "private"))).toBe(false);
    expect(fs.existsSync(saves.backupsDirectory)).toBe(false);
});

it("reports unavailable exclusive replacement and leaves the current game usable", async () => {
    saves.get(game).setPersistence("level", 1);
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: copy });
    expect(await controller.exportSave(game)).toEqual({ ok: true, value: { path: copy } });
    saves.get(game).setPersistence("level", 2);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [copy] });
    const result = await controller.importSave(game);
    expect(result).toEqual({ ok: false, error: {
        code: "unsupported", reason: "save_import_exclusive_replace_unavailable", message: t("errors.importFailed"),
    } });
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
