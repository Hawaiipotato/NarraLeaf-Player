import type { LibraryGame, SaveSlotSummary } from "@narraleaf/player-launcher-protocol";
import { formatDate as formatIntlDate, t, tn } from "./i18n";

const DEFAULT_ACCENT = "rgb(var(--nl-primary))";

export function accentOf(game: LibraryGame): string {
    return /^#[0-9a-fA-F]{6}$/.test(game.accentColor ?? "") ? game.accentColor as string : DEFAULT_ACCENT;
}

export function initialOf(title: string): string {
    return Array.from(title.trim())[0] ?? "?";
}

export function formatDate(iso: string | null | undefined): string {
    if (!iso) {
        return t("common.never");
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return t("common.never");
    }
    return formatIntlDate(date, { dateStyle: "medium", timeStyle: "short" });
}

export function formatRelative(iso: string | null | undefined): string {
    if (!iso) {
        return t("common.never");
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return t("common.never");
    }
    const diff = Date.now() - date.getTime();
    if (diff < 60_000) {
        return t("common.justNow");
    }
    if (diff < 3_600_000) {
        return t("common.minutesAgo", { count: Math.floor(diff / 60_000) });
    }
    if (diff < 86_400_000) {
        return t("common.hoursAgo", { count: Math.floor(diff / 3_600_000) });
    }
    if (diff < 7 * 86_400_000) {
        return t("common.daysAgo", { count: Math.floor(diff / 86_400_000) });
    }
    return formatIntlDate(date, { dateStyle: "medium" });
}

export function formatPlaytime(seconds: number | undefined): string | null {
    if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
        return null;
    }
    const total = Math.floor(seconds);
    if (total < 60) {
        return t("saves.playtime.lessThanMinute");
    }
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours > 0) {
        return t("saves.playtime.hours", { hours, minutes });
    }
    return t("saves.playtime.minutes", { minutes });
}

export function saveSlotTitle(slot: SaveSlotSummary): string {
    if (slot.autoSaveIndex !== null) {
        return t("saves.slot.autoSave", { index: slot.autoSaveIndex + 1 });
    }
    if (slot.id === "@locale.restart") {
        return t("saves.slot.localeRestart");
    }
    if (slot.reserved) {
        return t("saves.slot.reserved", { id: slot.id });
    }
    return t("saves.slot.player", { id: slot.id });
}

export function saveCountLabel(count: number): string {
    return tn("launcher.tile.saveCount", count);
}

export function joinClasses(...values: Array<string | false | null | undefined>): string {
    return values.filter(Boolean).join(" ");
}
