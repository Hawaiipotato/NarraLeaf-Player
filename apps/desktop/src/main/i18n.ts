import {
    createTranslator,
    resolveLocale,
    type InterpolationParams,
    type PluralKey,
    type TranslationKey,
} from "@narraleaf/player-launcher-i18n";

/**
 * Main-process translator for dialogs and errors.
 *
 * The locale comes from the operating system's preferred languages at startup, the same ordered
 * list the renderer's `navigator.languages` reflects. Both sides therefore resolve the same
 * language without an IPC round trip.
 */
let translator = createTranslator("en");

export function initMainI18n(tags: readonly string[]): void {
    translator = createTranslator(resolveLocale(tags));
}

export function t(key: TranslationKey, params?: InterpolationParams): string {
    return translator.t(key, params);
}

export function tn(key: PluralKey, count: number, params?: InterpolationParams): string {
    return translator.tn(key, count, params);
}

export function migrationLinkNotice(): string {
    switch (translator.locale) {
        case "zh": return "下列 .recovery 名称符合迁移保留格式，与各自前面的主库或备份是同一文件的硬链接。操作已暂停，请保留全部名称并核对位置。";
        case "ja": return "以下の .recovery は移行時の保存形式に一致し、それぞれの前にあるセーブファイルまたはバックアップのハードリンクです。操作を一時停止しました。すべての名前を残して場所を確認してください。";
        case "en": return "Each listed .recovery name matches the migration format and is a hard link to the save or backup that precedes it. The operation is paused. Keep all names and check their locations.";
    }
}
