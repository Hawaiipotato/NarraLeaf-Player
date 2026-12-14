import type {
    LauncherApi, LauncherError, LauncherSnapshot, LibraryGame, Result, SaveBackup, SaveEvidence,
    SaveExport, SaveImport, SaveRecovery, SaveSnapshot, SaveStatus,
} from "@narraleaf/player-launcher-protocol";
import { t, tn } from "./i18n";

/** The document picker switches saves. The desktop picker ends after source and target checks. */
export function importMode({ features, platform }: Pick<LauncherSnapshot, "features" | "platform">) {
    if (features.saveImport) return features.saveImport;
    switch (platform) {
        case "android": return "switch";
        case "windows": case "macos": case "linux": return "check";
        case "ios": return "unavailable";
    }
}

export function needsReview(status: SaveStatus) {
    return status.fileState === "unknown" || status.fileState === "incomplete"
        || (status.recovery !== undefined && status.recovery.phase !== "verified");
}

export function canContinue(game: Pick<LibraryGame, "latestSaveId" | "saveStatus">) {
    return !!game.latestSaveId && game.saveStatus?.restrictions?.continue === undefined;
}

function pendingBackup(recovery?: SaveRecovery) {
    return recovery && recovery.phase !== "verified" && recovery.files.length > 0
        && recovery.files.every(file => file.role === "backup");
}

export function saveActions(status: SaveStatus | null, running: boolean, mode: ReturnType<typeof importMode>) {
    const recovery = status?.recovery;
    const ready = status && status.fileState !== "incomplete" && status.fileState !== "unknown";
    // A separate backup can hold up import while the verified main file remains usable.
    const backupPending = pendingBackup(recovery);
    const limits = status?.restrictions;
    return {
        export: !!ready && status.fileState !== "absent" && limits?.export === undefined,
        import: !running && !backupPending && limits?.import === undefined
            && (mode === "check" || (mode === "switch" && !!ready)),
        delete: !!ready && !running && status.fileState === "slots" && limits?.delete === undefined,
    };
}

const issueKeys = {
    identity: "saves.ownerUnknown", format: "saves.formatIssue", metadata: "saves.metadataIssue",
    version: "errors.saveVersion", index: "saves.indexIssue", integrity: "saves.integrityIssue",
    structure: "saves.structureIssue", slots: "saves.slotsIssue", persistence: "saves.persistenceIssue",
} as const;

export function evidenceLines(e: SaveEvidence): string[] {
    const { readable, payloadOnly, damaged, captureIssues, validPersistence, invalidPersistence } = e;
    const lines = e.owner ? [t("saves.owner", { owner: e.owner })] : [];
    for (const issue of e.issues) {
        lines.push(t(issue === "identity" && e.owner ? "saves.ownerOther" : issueKeys[issue]));
    }
    if (!e.owner && !e.issues.includes("identity")) lines.push(t("saves.ownerUnknown"));
    lines.push(!e.slotsComplete && !readable && !payloadOnly && !damaged ? t("saves.slotsUnchecked")
        : t(e.slotsComplete ? "saves.slotResults" : "saves.partialSlots", { readable, payloadOnly, damaged }));
    if (captureIssues) lines.push(t(e.slotsComplete ? "saves.captureIssues" : "saves.partialCapture", { captureIssues }));
    lines.push(!e.persistenceComplete && !validPersistence && !invalidPersistence ? t("saves.keysUnchecked")
        : t(e.persistenceComplete ? "saves.keyResults" : "saves.partialKeys", { validPersistence, invalidPersistence }));
    return lines;
}

const phases = {
    busy: "errors.saveBusy", unknown: "saves.phaseUnknown", switched: "saves.phaseSwitched",
    retained: "saves.phaseRetained", verified: "saves.phaseVerified",
} as const;
const states = {
    absent: "saves.fileAbsent", unknown: "saves.fileUnknown", incomplete: "saves.checkRequired",
    slots: "saves.fileSlots", persistence: "saves.persistenceFound", empty: "saves.fileEmpty",
} as const;

export function recoveryLines(recovery: SaveRecovery): string[] {
    const lines = [[t(phases[recovery.phase]), recovery.gameId, recovery.operationId].filter(Boolean).join(" · ")];
    if (recovery.reason) lines.push(recovery.reason);
    for (const file of recovery.files) {
        lines.push(`${t(`saves.${file.role}`)} · ${t(states[file.state])}`, file.path);
        if (file.bytes !== undefined) lines.push(t("saves.bytes", { bytes: file.bytes }));
        if (file.companions?.length) lines.push(t("saves.companions"), ...file.companions);
        if (file.evidence) lines.push(...evidenceLines(file.evidence));
    }
    return lines;
}

export function statusLines(status: SaveStatus): string[] {
    const lines: string[] = [];
    if (status.fileState === "incomplete") lines.push(t("saves.incomplete"));
    if (status.fileState === "unknown") lines.push(t("saves.fileUnknown"));
    if (status.evidence) lines.push(...evidenceLines(status.evidence));
    if (status.recovery) lines.push(...recoveryLines(status.recovery));
    if (status.fileState === "unknown" || status.fileState === "incomplete") lines.push(t("saves.checkBeforeWrite"));
    if (pendingBackup(status.recovery) && !status.restrictions?.import) lines.push(t("saves.pendingImport"));
    for (const action of ["import", "export", "delete", "continue"] as const) {
        const reason = status.restrictions?.[action];
        if (reason) lines.push(`${t(`saves.${action}Action`)} · ${reason}`);
    }
    return lines;
}

function snapshotLines(snapshot: SaveSnapshot): string[] {
    const lines = [snapshot.path];
    if (snapshot.snapshotAt) lines.push(t("saves.snapshotTime", { time: snapshot.snapshotAt }));
    if (snapshot.evidence) lines.push(...evidenceLines(snapshot.evidence));
    return lines;
}

function backupLines(backup?: SaveBackup): string[] {
    if (!backup) return [];
    switch (backup.state) {
        case "created": return [t("saves.backupCreated"), ...snapshotLines(backup)];
        case "skipped": return [t("saves.backupSkipped")];
        case "pending": case "failed": return [t(backup.state === "pending" ? "saves.backupPending" : "errors.saveBackupFailed"),
            ...(backup.path ? [backup.path] : [])];
    }
}

export type SaveNotice = { kind: "error" | "success" | "info"; message: string; details: string[]; review?: boolean };

export function saveError(error: LauncherError): SaveNotice {
    let message = error.message;
    if (error.code === "unsupported") {
        if (error.reason === "save_import_atomic_create_unavailable") message = t("errors.importAtomicCreateUnavailable");
        if (error.reason === "save_import_exclusive_replace_unavailable") message = t("errors.importExclusiveReplaceUnavailable");
    } else if (error.code === "busy") {
        message = t("errors.saveBusy");
    }
    const details = backupLines(error.backup);
    if (error.mainUnchanged) details.push(t("saves.mainUnchanged"));
    if (error.recovery) details.push(...recoveryLines(error.recovery));
    if (error.message && message !== error.message && (error.code === "busy" || error.message.includes("\n"))) {
        details.unshift(error.message);
    }
    const review = error.backup?.state === "pending"
        || (!!error.recovery && error.recovery.phase !== "verified" && error.recovery.phase !== "busy");
    return { kind: "error", message, details, ...(review ? { review } : {}) };
}

export function unknownOutcome(): SaveNotice {
    return { kind: "error", message: t("saves.outcomeUnknown"), details: [], review: true };
}

export function importNotice(result: Result<SaveImport | null>): SaveNotice | null {
    if (!result.ok) return saveError(result.error);
    if (result.value === null) return null;
    const { imported, slotCount, backup } = result.value;
    if (imported !== true || !Number.isSafeInteger(slotCount) || slotCount < 0
        || backup?.state === "pending" || backup?.state === "failed") {
        return { ...unknownOutcome(), details: backupLines(backup) };
    }
    return { kind: "success", message: slotCount ? tn("saves.imported", slotCount) : t("saves.importedEmpty"),
        details: backupLines(backup) };
}

export function exportNotice(result: Result<SaveExport | null>): SaveNotice | null {
    if (!result.ok) return saveError(result.error);
    if (result.value === null) return null;
    const limited = result.value.durability === "limited";
    return { kind: limited ? "info" : "success", message: t(limited ? "saves.limitedDurability" : "saves.exported"),
        details: snapshotLines(result.value) };
}

export function removalNotice(result: Awaited<ReturnType<LauncherApi["removeGame"]>>, title: string): SaveNotice | null {
    if (!result.ok) return saveError(result.error);
    if (!result.value.removed) return null;
    return result.value.retained ? { kind: "info", message: t("errors.saveCleanupRetained"), details: [] }
        : { kind: "success", message: t("launcher.remove.removed", { title }), details: [] };
}
