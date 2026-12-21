import type { LauncherError, SaveEvidence, SaveFileState } from "@narraleaf/player-launcher-protocol";
import type { SaveOperation } from "./save-operations";
import { t } from "./i18n";

const failures = {
    save_recovery_required: ["conflict", "saves.checkRequired"],
    save_owner_unknown: ["corrupt", "saves.ownerUnknown"],
    save_wrong_game: ["conflict", "errors.saveWrongGame"],
    save_changed: ["conflict", "errors.saveReadFailed"],
    save_cleanup_changed: ["conflict", "errors.saveCleanupChanged"],
    save_choose_new: ["conflict", "errors.saveChooseNew"],
    save_busy: ["busy", "errors.saveBusy"],
    save_corrupt: ["corrupt", "errors.saveCorrupt"],
    save_not_save: ["corrupt", "errors.saveNotSave"],
    save_newer: ["unsupported", "errors.saveNewer"],
    save_version: ["unsupported", "errors.saveVersion"],
    save_read_failed: ["io", "errors.saveReadFailed"],
    save_location_unavailable: ["io", "errors.saveLocationUnavailable"],
    save_move_failed: ["io", "errors.saveLocationMoveFailed"],
    save_slot_missing: ["io", "saves.recovery.slotMissing"],
    save_missing: ["io", "errors.saveMissing"],
    save_import_atomic_create_unavailable: ["unsupported", "errors.importFailed"],
    save_import_exclusive_replace_unavailable: ["unsupported", "errors.importFailed"],
} as const;

export type SaveReason = keyof typeof failures;
export type SaveStoreErrorCode = typeof failures[SaveReason][0];
export type RecoveryFile = {
    path: string;
    role: "main" | "backup" | "candidate" | "original" | "companion" | "registry" | "temporary" | "export";
    bytes?: number;
    companions?: string[];
    status: "missing" | "unchecked" | "inspected";
    evidence?: SaveEvidence;
    reason?: SaveReason;
    operationId?: string;
    phase?: SaveOperation["phase"];
    candidateId?: string;
    recordedPath?: string;
};

export class SaveStoreError extends Error {
    readonly code: SaveStoreErrorCode;
    constructor(readonly reason: SaveReason, readonly details: string[] = [], readonly evidence?: SaveEvidence,
        readonly recovery?: { gameId?: string; files: RecoveryFile[] }) {
        const [code, key] = failures[reason];
        super(t(key));
        this.code = code;
        this.name = "SaveStoreError";
    }
}

export class SaveImportUnavailableError extends SaveStoreError {
    constructor(reason: "save_import_atomic_create_unavailable" | "save_import_exclusive_replace_unavailable") {
        super(reason);
    }
}

export function storeError(error: unknown, file?: string): SaveStoreError {
    if (error instanceof SaveStoreError) {
        if (!file || error.details.length || error instanceof SaveImportUnavailableError) return error;
        return new SaveStoreError(error.reason, [file], error.evidence, error.recovery);
    }
    const code = (error as { code?: unknown } | null)?.code;
    const details = file ? [file] : [];
    if (typeof code === "string") {
        if (/^SQLITE_(BUSY|LOCKED)/.test(code)) return new SaveStoreError("save_busy", details);
        if (/^SQLITE_(CORRUPT|NOTADB)/.test(code)) return new SaveStoreError("save_corrupt", details);
    }
    return new SaveStoreError("save_read_failed", details);
}

function describe(e: SaveEvidence, reason: SaveReason): string[] {
    return [...(e.owner ? [e.owner] : reason === "save_owner_unknown" ? [] : [t("saves.ownerUnknown")]),
        t(e.slotsComplete ? "saves.slotResults" : "saves.partialSlots",
            { readable: e.readable, payloadOnly: e.payloadOnly, damaged: e.damaged }),
        t(e.persistenceComplete ? "saves.keyResults" : "saves.partialKeys",
            { validPersistence: e.validPersistence, invalidPersistence: e.invalidPersistence }),
        ...(e.captureIssues ? [t("saves.captureIssues", { captureIssues: e.captureIssues })] : [])];
}

/** Only the launcher receives paths and diagnostic counts. Game errors keep the short message. */
export function saveError(error: unknown, explanation?: string) {
    const { code, reason, message, details, recovery, evidence } = storeError(error);
    const lines = [message];
    if (explanation) lines.push(explanation);
    if (recovery) {
        for (const file of recovery.files) {
            lines.push(file.path);
            if (file.reason && file.reason !== reason) lines.push(t(failures[file.reason][1]));
            if (file.evidence) lines.push(...describe(file.evidence, file.reason ?? reason));
        }
    } else {
        lines.push(...details);
        if (evidence) lines.push(...describe(evidence, reason));
    }
    const launcherCode = code === "conflict" || code === "unsupported" || code === "busy" ? code : "io_error";
    const files = recovery?.files.flatMap(file => {
        const { role } = file;
        if (role === "registry" || role === "companion") return [];
        return [{ ...file, role, state: fileState(file) }];
    });
    const operationId = files?.find(file => file.candidateId)?.candidateId ?? files?.find(file => file.operationId)?.operationId;
    const registryPath = recovery?.files.find(file => file.role === "registry")?.path;
    const phase: "busy" | "retained" | "unknown" = code === "busy" ? "busy" : reason === "save_recovery_required" ? "retained" : "unknown";
    return {
        code: launcherCode as LauncherError["code"], reason, message: lines.join("\n"),
        ...(details.length ? { details } : {}), ...(evidence ? { evidence } : {}),
        ...(recovery?.gameId && files && { recovery: {
            gameId: recovery.gameId, phase, reason: explanation ?? reason, ...(operationId && { operationId }), ...(registryPath && { registryPath }),
            files,
        } }),
    };
}

function fileState(file: RecoveryFile): SaveFileState | "unknown" {
    if (file.status === "missing") return "absent";
    const e = file.evidence;
    if (!e) return "unknown";
    if (e.issues.length) return "incomplete";
    return e.readable ? "slots" : e.validPersistence ? "persistence" : "empty";
}

export function restrictedStatus(error: ReturnType<typeof saveError>, canContinue = false) {
    const { reason, recovery, evidence } = error;
    const explanation = t(failures[reason][1]);
    const fileState = recovery?.files.find(f => f.role === "main")?.state ?? "unknown";
    return {
        fileState, ...(evidence && { evidence }), ...(recovery && { recovery }),
        restrictions: { import: explanation, export: explanation, delete: explanation, ...(!canContinue && { continue: explanation }) },
    };
}
