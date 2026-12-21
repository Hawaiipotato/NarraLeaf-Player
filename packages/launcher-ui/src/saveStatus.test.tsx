import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "@narraleaf/player-launcher-i18n";
import type { SaveEvidence, SaveStatus } from "@narraleaf/player-launcher-protocol";
import { SaveDiagnostics } from "./components/SaveManager";
import { t } from "./i18n";
import {
    canContinue, continueRequest, evidenceLines, exportNotice, importMode, importNotice, listContinueRestriction,
    needsReview, removalNotice,
    saveActions, saveError, statusLines, unknownOutcome,
} from "./saveStatus";

const evidence: SaveEvidence = {
    owner: null, issues: ["identity", "slots"], readable: 2, payloadOnly: 1, damaged: 0, captureIssues: 1,
    validPersistence: 0, invalidPersistence: 0, slotsComplete: false, persistenceComplete: false,
};
const partial: SaveStatus = { fileState: "incomplete", evidence };
const backup: SaveStatus & { recovery: NonNullable<SaveStatus["recovery"]> } = {
    fileState: "slots",
    recovery: { gameId: "g", operationId: "write-8", phase: "unknown", files: [
        { role: "backup", path: "/backup", state: "unknown", bytes: 0, companions: ["/backup-journal"], evidence },
    ] },
};

describe("save inspection", () => {
    it("distinguishes partial slots and overlapping captures from unread persistence", () => {
        const lines = statusLines(partial);
        expect(lines).toContain(t("saves.ownerUnknown"));
        expect(lines).toContain(t("saves.partialSlots", { readable: 2, payloadOnly: 1, damaged: 0 }));
        expect(lines).toContain(t("saves.partialCapture", { captureIssues: 1 }));
        expect(lines).toContain(t("saves.keysUnchecked"));
        expect(lines).not.toContain(t("saves.fileEmpty"));
    });
    it("uses each table's completion flag independently", () => {
        const lines = evidenceLines({ ...evidence, readable: 0, payloadOnly: 0, captureIssues: 0, persistenceComplete: true });
        expect(lines).toContain(t("saves.slotsUnchecked"));
        expect(lines).toContain(t("saves.keyResults", { validPersistence: 0, invalidPersistence: 0 }));
        const other = evidenceLines({ ...evidence, slotsComplete: true, invalidPersistence: 1 });
        expect(other).toContain(t("saves.partialKeys", { validPersistence: 0, invalidPersistence: 1 }));
        expect(other).toContain(t("saves.slotResults", { readable: 2, payloadOnly: 1, damaged: 0 }));
    });
    it("renders unresolved file details as selectable diagnostics", () => {
        const html = renderToStaticMarkup(<SaveDiagnostics lines={statusLines(backup)} warning />);
        for (const text of ["write-8", "/backup-journal", t("saves.backup"), t("saves.phaseUnknown"),
            t("saves.pendingImport"), t("saves.bytes", { bytes: 0 }), t("saves.keysUnchecked")]) expect(html).toContain(text);
        expect(html).not.toContain("<button");
    });
    it("keeps running export and independent main operations available", () => {
        expect(saveActions(backup, false, "switch")).toEqual({ import: false, export: true, delete: true });
        expect(saveActions({ fileState: "slots" }, true, "switch")).toEqual({ import: false, export: true, delete: false });
        expect(saveActions({ fileState: "absent" }, false, "switch")).toEqual({ import: true, export: false, delete: false });
        for (const fileState of ["empty", "persistence"] as const) expect(saveActions({ fileState }, false, "switch").export).toBe(true);
    });
    it("respects list restrictions until a successful recheck without overriding summary restrictions", () => {
        const game = { gameId: "@studio/story", latestSaveId: "slot-2" };
        const blocked = listContinueRestriction({ ok: true, value: [], ...partial, restrictions: { continue: "check" } });
        expect(blocked).toBe("check");
        expect(continueRequest(game, blocked)).toBeNull();
        expect(continueRequest(game, blocked, "slot-1")).toBeNull();
        expect(listContinueRestriction(null, blocked)).toBe(blocked);
        expect(listContinueRestriction({ ok: false, error: { code: "io_error", message: "busy" } }, blocked)).toBe(blocked);
        const cleared = listContinueRestriction({ ok: true, value: [], ...backup }, blocked);
        expect(cleared).toBeUndefined();
        const restricted = { ...game, saveStatus: { ...partial, restrictions: { continue: "changed" } } };
        expect(continueRequest(restricted, cleared)).toBeNull();
        expect(continueRequest(restricted, cleared, "slot-1")).toBeNull();
        expect(continueRequest({ ...game, latestSaveId: null }, cleared)).toBeNull();
        expect(continueRequest(game, cleared)).toEqual({ gameId: game.gameId, mode: "continue", saveId: "slot-2" });
        expect(continueRequest(game, cleared, "slot-1")).toEqual({ gameId: game.gameId, mode: "continue", saveId: "slot-1" });
    });
    it("honors individual restrictions and retains a verified continue target", () => {
        const status: SaveStatus = { fileState: "slots", restrictions: { export: "offline", continue: "changed" } };
        expect(saveActions(status, false, "switch")).toEqual({ import: true, export: false, delete: true });
        expect(statusLines(status).join(" ")).toContain("offline");
        expect(canContinue({ latestSaveId: "s", saveStatus: status })).toBe(false);
        expect(canContinue({ latestSaveId: "s", saveStatus: { ...partial, evidence: { ...evidence, owner: "g", issues: ["slots"] } } })).toBe(true);
        expect(canContinue({ latestSaveId: null })).toBe(false);
    });
    it("allows desktop diagnosis without enabling writes to incomplete data", () => {
        expect(saveActions(partial, false, "switch")).toEqual({ import: false, export: false, delete: false });
        expect(saveActions(partial, false, "check").import).toBe(true);
        expect(saveActions({ fileState: "unknown" }, false, "switch").import).toBe(false);
        expect(needsReview(backup)).toBe(true);
    });
    it("uses the host's stated import capability and the shipped picker contracts", () => {
        const features = { revealInFileManager: true, dragAndDrop: true };
        expect(importMode({ platform: "macos", features })).toBe("check");
        expect(importMode({ platform: "android", features })).toBe("switch");
        expect(importMode({ platform: "android", features: { ...features, saveImport: "unavailable" } })).toBe("unavailable");
    });
});

describe("publication results", () => {
    afterEach(() => vi.unstubAllGlobals());
    it.each(["zh", "en", "ja"] as const)("localizes both pre-write refusals in %s", async locale => {
        vi.stubGlobal("navigator", { languages: [locale] });
        vi.resetModules();
        const { importNotice } = await import("./saveStatus");
        const tr = createTranslator(locale);
        const localized = await import("./saveStatus");
        const foreign = localized.evidenceLines({ ...evidence, owner: "@other/game" });
        expect(foreign).toContain(tr.t("saves.ownerOther"));
        expect(foreign).not.toContain(tr.t("saves.ownerUnknown"));
        expect(localized.evidenceLines(evidence)).toContain(tr.t("saves.ownerUnknown"));
        for (const [reason, key] of [
            ["save_import_atomic_create_unavailable", "errors.importAtomicCreateUnavailable"],
            ["save_import_exclusive_replace_unavailable", "errors.importExclusiveReplaceUnavailable"],
        ] as const) {
            const notice = importNotice(structuredClone({ ok: false, error: { code: "unsupported", reason, message: "generic" } } as const));
            expect(notice).toEqual({ kind: "error", message: tr.t(key), reason, details: ["generic"] });
            const diagnostic = localized.saveError({ code: "unsupported", reason, message: "generic", details: ["generic", "/source"],
                mainUnchanged: true, recovery: backup.recovery, evidence });
            expect(diagnostic.reason).toBe(reason);
            expect(diagnostic.message).toBe(tr.t(key));
            expect(diagnostic.details.filter(line => line === "generic")).toEqual(["generic"]);
            for (const text of ["/source", "/backup", "write-8", tr.t("saves.mainUnchanged"), tr.t("saves.ownerUnknown")]) {
                expect(diagnostic.details.join("\n")).toContain(text);
            }
            expect(notice?.message).not.toBe(key);
        }
    });
    it("preserves launch diagnostics and the current listing as separate observations", () => {
        const paths = "/save/g.nlsave.old-1\n/save/g.nlsave-journal";
        const notice = saveError(structuredClone({ code: "conflict", message: "review\n" + paths,
            recovery: { ...backup.recovery, phase: "switched", reason: "readback pending" } } as const));
        const html = renderToStaticMarkup(<SaveDiagnostics lines={[notice.message, ...notice.details]} warning />);
        for (const text of [paths, "readback pending", "write-8", "/backup", t("saves.phaseSwitched"),
            t("saves.partialSlots", { readable: 2, payloadOnly: 1, damaged: 0 })]) expect(html).toContain(text);
        expect(saveError({ code: "io_error", message: "launch failed" }).details).toEqual([]);
    });
    it("preserves unrelated errors, cancellation and busy details", () => {
        expect(saveError({ code: "unsupported", message: "other" }).message).toBe("other");
        expect(saveError({ code: "conflict", reason: "save_import_atomic_create_unavailable", message: "changed" }).message).toBe("changed");
        expect(saveError({ code: "busy", message: "queue" })).toMatchObject({ message: t("errors.saveBusy"), details: ["queue"] });
        expect(importNotice({ ok: true, value: null })).toBeNull();
        expect(exportNotice({ ok: true, value: null })).toBeNull();
    });
    it("keeps the backup outcome separate from a failed import", () => {
        const notice = importNotice({ ok: false, error: {
            code: "conflict", message: "changed", mainUnchanged: true,
            backup: { state: "created", path: "/copy", snapshotAt: "13:10", evidence },
        } });
        expect(notice?.kind).toBe("error");
        expect(notice?.details).toEqual(expect.arrayContaining([t("saves.backupCreated"), "/copy", t("saves.mainUnchanged"),
            t("saves.snapshotTime", { time: "13:10" }), t("saves.keysUnchecked")]));
    });
    it("reports lost replies and pending backups for review", () => {
        const notice = saveError({ code: "io_error", message: "interrupted", backup: { state: "pending" }, recovery: backup.recovery });
        expect(notice).toMatchObject({ kind: "error", review: true });
        expect(notice.details).toContain(t("saves.backupPending"));
        expect(notice.details).toContain("/backup-journal");
        expect(unknownOutcome()).toMatchObject({ kind: "error", review: true });
    });
    it("distinguishes a document name from limited durability evidence", () => {
        expect(exportNotice({ ok: true, value: { path: "doc.nlsave" } })?.details).toEqual(["doc.nlsave"]);
        const notice = exportNotice({ ok: true, value: { path: "/copy", durability: "limited" } });
        expect(notice).toMatchObject({ kind: "info", message: t("saves.limitedDurability"), details: ["/copy"] });
        expect(notice?.message).not.toBe(t("saves.exported"));
        expect(notice?.message).toBe(t("saves.limitedDurability"));
    });
    it("reports retained files only after removal", () => {
        const value = { removed: true, savesDeleted: true, retained: true };
        expect(removalNotice({ ok: true, value }, "g")).toMatchObject({ kind: "info", message: t("errors.saveCleanupRetained") });
        expect(removalNotice({ ok: true, value: { ...value, removed: false } }, "g")).toBeNull();
    });
});
