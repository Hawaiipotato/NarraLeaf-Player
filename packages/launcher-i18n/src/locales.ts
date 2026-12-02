export const SUPPORTED_LOCALES = ["en", "zh", "ja"] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];
export type LocaleCode = string;

export const DEFAULT_LOCALE: Locale = "en";
export const SOURCE_LOCALE: Locale = "en";

export type LocaleMeta = {
    nativeName: string;
    englishName: string;
    /** BCP-47 tag handed to Intl. */
    intl: string;
    dir: "ltr" | "rtl";
};

export const LOCALE_META: Record<Locale, LocaleMeta> = {
    en: { nativeName: "English", englishName: "English", intl: "en-US", dir: "ltr" },
    zh: { nativeName: "中文", englishName: "Chinese (Simplified)", intl: "zh-CN", dir: "ltr" },
    ja: { nativeName: "日本語", englishName: "Japanese", intl: "ja-JP", dir: "ltr" },
};

export function isLocale(value: unknown): value is Locale {
    return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/** Coerce a stored or environment locale tag to a built-in locale. Region tags match on the primary subtag. */
export function normalizeLocale(value: unknown): Locale {
    if (isLocale(value)) {
        return value;
    }
    if (typeof value === "string") {
        const primary = value.toLowerCase().split(/[-_]/)[0];
        if (isLocale(primary)) {
            return primary;
        }
    }
    return DEFAULT_LOCALE;
}

/** Pick the first supported locale from an ordered preference list. */
export function resolveLocale(tags: readonly string[]): Locale {
    for (const tag of tags) {
        if (typeof tag !== "string") {
            continue;
        }
        const primary = tag.toLowerCase().split(/[-_]/)[0];
        if (isLocale(primary)) {
            return primary;
        }
    }
    return DEFAULT_LOCALE;
}

export function getLocaleMeta(locale: LocaleCode): LocaleMeta {
    return isLocale(locale) ? LOCALE_META[locale] : LOCALE_META[DEFAULT_LOCALE];
}
