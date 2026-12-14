import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "@narraleaf/player-launcher-i18n";
import type { SaveEvidence, SaveRecovery, SaveRecoveryEntry } from "@narraleaf/player-launcher-protocol";
import { publicationNeedsReview, readRecovery } from "./saveRecovery";
import { SaveNoticeHistory } from "./pages/SettingsPage";
import { Toasts } from "./ui/Toasts";

const evidence: SaveEvidence = {
    owner: null, issues: ["identity"], readable: 13, payloadOnly: 0, damaged: 0, captureIssues: 0,
    validPersistence: 2, invalidPersistence: 0, slotsComplete: true, persistenceComplete: true,
};

describe("save recovery surfaces", () => {
    afterEach(() => vi.unstubAllGlobals());
    it("loads recovery independently of slot availability on supporting hosts", async () => {
        expect(await readRecovery({}, "g")).toBeNull();
        const listSaveRecovery = vi.fn().mockResolvedValueOnce({ ok: true, value: [] })
            .mockResolvedValueOnce({ ok: false, error: { code: "not_found", message: "missing" } })
            .mockRejectedValueOnce(new Error("transport"));
        expect(await readRecovery({ listSaveRecovery }, "g")).toEqual({ ok: true, value: [] });
        expect(listSaveRecovery).toHaveBeenCalledWith("g");
        expect(await readRecovery({ listSaveRecovery }, "g")).toMatchObject({ ok: false, error: { code: "not_found" } });
        expect(await readRecovery({ listSaveRecovery }, "g")).toMatchObject({ ok: false, error: { code: "io_error" } });
    });

    it("keeps the complete ordered history and starts with the oldest phone notice", () => {
        const items = Array.from({ length: 9 }, (_, id) => ({ id, kind: "info" as const, message: `file-${id}` }));
        const history = renderToStaticMarkup(<SaveNoticeHistory snapshot={{ saveRecoveryNotices: items }} />);
        expect(history.match(/file-\d/g)).toEqual(items.map(i => i.message));
        expect(renderToStaticMarkup(<SaveNoticeHistory snapshot={{}} />)).toBe("");
        for (let i = 0; i < items.length; i++) {
            const view = renderToStaticMarkup(<Toasts items={items.slice(i)} placement="bottom" onDismiss={vi.fn()} />);
            expect(view.match(/file-\d/g)).toEqual([`file-${i}`]);
        }
    });

    it("keeps the inspection action outside the scrolling diagnostic", () => {
        const item = { id: 1, kind: "error" as const, message: "details\n".repeat(40), inspectSaves: vi.fn() };
        const view = renderToStaticMarkup(<Toasts items={[item]} onDismiss={vi.fn()} />);
        expect(view).toContain("</p><button");
    });

    it("reviews outstanding records separately from matching completed backups", () => {
        const done: SaveRecoveryEntry = {
            gameId: "g", operationId: "backup", purpose: "BACKUP", phase: "COMPLETE", cleanupPending: false,
            target: { path: "/backup", state: "matches" }, work: { path: "/work", state: "absent" },
        };
        expect(publicationNeedsReview(done)).toBe(false);
        expect(publicationNeedsReview({ ...done, phase: "SWITCHED" })).toBe(true);
        expect(publicationNeedsReview({ ...done, cleanupPending: true })).toBe(true);
        expect(publicationNeedsReview({ ...done, target: { ...done.target, state: "changed" } })).toBe(true);
    });

    it.each(["zh", "en", "ja"] as const)("separates journal state, evidence and restrictions in %s", async locale => {
        vi.stubGlobal("navigator", { languages: [locale] });
        vi.resetModules();
        const { t } = createTranslator(locale);
        const { publicationLines } = await import("./saveRecovery");
        const { saveError, reviewLabel, statusLines, canContinue } = await import("./saveStatus");
        const record: SaveRecoveryEntry = {
            gameId: "g", operationId: "record-1", requestId: "caller-1", related: "import-1", purpose: "BACKUP",
            phase: "RETAINED", recoveredFrom: "VERIFIED", refusal: "PERMISSION", cleanupPending: true,
            target: { path: "/backup", state: "changed", evidence }, work: { path: "/work", state: "absent" },
        };
        const lines = publicationLines(record).join("\n");
        for (const token of ["record-1", "caller-1", "import-1", "/backup", "/work", "13", t("saves.recovery.phase.VERIFIED"),
            t("saves.recovery.reason.PERMISSION"), t("saves.recovery.state.changed"), t("saves.recovery.cleanup")]) {
            expect(lines).toContain(token);
        }
        expect(lines).not.toMatch(/saves\.|undefined|\{\w+\}/);
        const recovery: SaveRecovery = {
            gameId: "g", reason: "save_owner_unknown", phase: "unknown", registryPath: "/registry",
            files: [{ role: "candidate", path: "/new", recordedPath: "/old", status: "inspected", state: "incomplete",
                evidence, operationId: "write-1", phase: "checked", candidateId: "candidate-1", companions: ["/journal"] }],
        };
        const status = { fileState: "incomplete" as const, recovery, evidence };
        const error = saveError({ code: "io_error", reason: "save_owner_unknown", message: "check\n/main", recovery,
            evidence, details: ["/registry", "/extra"] });
        expect(error.message).toBe(t("saves.ownerUnknown"));
        expect(reviewLabel(status)).toBe(error.message);
        expect(error.details).toContain("check\n/main");
        expect(error.details).toContain("/extra");
        for (const token of ["/registry", "/new", "/old", "/journal", "write-1", "candidate-1", "13", t("saves.candidate")]) {
            expect(statusLines(status).join("\n")).toContain(token);
            expect(error.details.join("\n")).toContain(token);
        }
        expect(reviewLabel({ ...status, recovery: { ...recovery, reason: "save_wrong_game" } })).toBe(t("errors.saveWrongGame"));
        expect(canContinue({ latestSaveId: "slot", saveStatus: status })).toBe(true);
        expect(canContinue({ latestSaveId: "slot", saveStatus: { ...status, restrictions: { continue: error.message } } })).toBe(false);
    });
});
