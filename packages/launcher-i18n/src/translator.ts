import { en } from "./en.js";
import { ja } from "./ja.js";
import { zh } from "./zh.js";
import {
    getLocaleMeta,
    normalizeLocale,
    type Locale,
    type LocaleCode,
} from "./locales.js";
import type {
    InterpolationParams,
    LocaleMessages,
    PluralKey,
    TranslationKey,
} from "./types.js";

export const CATALOGS: Record<Locale, LocaleMessages> = {
    en,
    zh,
    ja,
};

export type Translator = {
    locale: Locale;
    t(key: TranslationKey, params?: InterpolationParams): string;
    tn(base: PluralKey, count: number, params?: InterpolationParams): string;
    formatDate(value: number | Date, options?: Intl.DateTimeFormatOptions): string;
    formatNumber(value: number, options?: Intl.NumberFormatOptions): string;
};

/**
 * Build a translator for one locale.
 *
 * A missing translation falls back to English, matching Studio: catalogs can be translated
 * incrementally without turning a label blank. `parity.test.ts` is what keeps the shipped
 * built-in catalogs complete.
 */
export function createTranslator(requested: LocaleCode): Translator {
    const locale = normalizeLocale(requested);
    const messages = CATALOGS[locale];
    const meta = getLocaleMeta(locale);
    const pluralRules = new Intl.PluralRules(meta.intl);

    const t = (key: TranslationKey, params?: InterpolationParams): string => {
        const message = lookup(messages, key) ?? lookup(en, key);
        return interpolate(message ?? key, params);
    };

    const tn = (base: PluralKey, count: number, params?: InterpolationParams): string => {
        const category = pluralRules.select(count);
        const singularFallback = `${base}.one`;
        const pluralFallback = `${base}.other`;
        const message =
            lookup(messages, `${base}.${category}`)
            ?? lookup(messages, pluralFallback)
            ?? lookup(en, `${base}.${category}`)
            ?? lookup(en, pluralFallback)
            ?? lookup(en, singularFallback);
        return interpolate(message ?? base, { ...params, count });
    };

    return {
        locale,
        t,
        tn,
        formatDate: (value, options) =>
            new Intl.DateTimeFormat(meta.intl, options).format(
                value instanceof Date ? value : new Date(value),
            ),
        formatNumber: (value, options) => new Intl.NumberFormat(meta.intl, options).format(value),
    };
}

function lookup(catalog: unknown, key: string): string | undefined {
    let current: unknown = catalog;
    for (const segment of key.split(".")) {
        if (!current || typeof current !== "object") {
            return undefined;
        }
        current = (current as Record<string, unknown>)[segment];
    }
    return typeof current === "string" ? current : undefined;
}

function interpolate(message: string, params: InterpolationParams | undefined): string {
    if (!params) {
        return message;
    }
    return message.replace(/\{(\w+)\}/g, (match, name: string) =>
        params[name] === undefined ? match : String(params[name]));
}
