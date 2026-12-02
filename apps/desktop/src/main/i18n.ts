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
