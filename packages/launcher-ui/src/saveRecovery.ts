import type {
    LauncherApi, Result, SaveObservation, SaveRecoveryEntry,
} from "@narraleaf/player-launcher-protocol";
import { t } from "./i18n";
import { evidenceLines } from "./saveStatus";

export async function readRecovery(api: Pick<LauncherApi, "listSaveRecovery">, gameId: string) {
    if (!api.listSaveRecovery) return null;
    try {
        return await api.listSaveRecovery(gameId);
    } catch {
        return { ok: false, error: { code: "io_error", message: t("saves.recovery.readError") } } satisfies Result<SaveRecoveryEntry[]>;
    }
}

function observationLines(role: "work" | "target", file: SaveObservation) {
    return [
        t(`saves.recovery.${role}`), file.path, t(`saves.recovery.state.${file.state}`),
        ...(file.evidence ? evidenceLines(file.evidence) : []),
    ];
}

function refusalReason(reason: string) {
    switch (reason) {
        case "PERMISSION": case "UNSUPPORTED": case "OCCUPIED": case "REJECTED":
            return t(`saves.recovery.reason.${reason}`);
        default: return reason;
    }
}

export function publicationNeedsReview(entry: SaveRecoveryEntry) {
    return entry.phase !== "COMPLETE" || entry.cleanupPending || entry.target.state !== "matches" || !!entry.refusal;
}

export function publicationLines(entry: SaveRecoveryEntry) {
    const lines = [
        `${t(`saves.recovery.purpose.${entry.purpose}`)} · ${t(`saves.recovery.phase.${entry.phase}`)}`,
        t("saves.recovery.record", { id: entry.operationId }),
    ];
    if (entry.requestId) lines.push(t("saves.recovery.request", { id: entry.requestId }));
    if (entry.related) lines.push(t("saves.recovery.related", { id: entry.related }));
    if (entry.recoveredFrom) lines.push(t("saves.recovery.previous", { phase: t(`saves.recovery.phase.${entry.recoveredFrom}`) }));
    if (entry.refusal) lines.push(t("saves.recovery.refusal", { reason: refusalReason(entry.refusal) }));
    if (entry.cleanupPending) lines.push(t("saves.recovery.cleanup"));
    return [...lines, "", ...observationLines("target", entry.target), "", ...observationLines("work", entry.work)];
}
