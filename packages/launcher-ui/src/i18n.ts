import {
    createTranslator,
    getLocaleMeta,
    resolveLocale,
} from "@narraleaf/player-launcher-i18n";

/**
 * One translator for the whole launcher page.
 *
 * The locale is resolved from the browser's ordered language list, the same input Studio uses for
 * a reader who has not chosen a language. There is no live switch yet: P2 has no language setting,
 * and a locale change would mean reloading the window rather than re-rendering in place.
 */
const tags = typeof navigator === "undefined"
    ? []
    : [...(navigator.languages ?? []), navigator.language].filter(
        (tag): tag is string => typeof tag === "string" && tag.length > 0,
    );

const translator = createTranslator(resolveLocale(tags));

if (typeof document !== "undefined") {
    document.documentElement.lang = getLocaleMeta(translator.locale).intl;
}

export const { t, tn, locale, formatDate, formatNumber } = translator;
