export { en } from "./en.js";
export { zh } from "./zh.js";
export { ja } from "./ja.js";
export { CATALOGS, createTranslator, type Translator } from "./translator.js";
export {
    DEFAULT_LOCALE,
    getLocaleMeta,
    isLocale,
    LOCALE_META,
    normalizeLocale,
    resolveLocale,
    SOURCE_LOCALE,
    SUPPORTED_LOCALES,
    type Locale,
    type LocaleCode,
    type LocaleMeta,
} from "./locales.js";
export type {
    InterpolationParams,
    LocaleMessages,
    Messages,
    PluralKey,
    TranslationKey,
} from "./types.js";
