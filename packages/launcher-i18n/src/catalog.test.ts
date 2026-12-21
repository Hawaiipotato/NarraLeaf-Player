import { describe, expect, it } from "vitest";
import { en } from "./en.js";
import { ja } from "./ja.js";
import { zh } from "./zh.js";
import { CATALOGS, createTranslator } from "./translator.js";
import { resolveLocale } from "./locales.js";

const enKeys = new Set(flattenCatalog(en).keys());

describe("catalog parity", () => {
    for (const locale of Object.keys(CATALOGS).filter(code => code !== "en")) {
        const keys = new Set(flattenCatalog(CATALOGS[locale as keyof typeof CATALOGS]).keys());
        it(`translates every English key in ${locale}`, () => {
            const missing = [...enKeys].filter(key => !keys.has(key) && !isEnglishOnlyPluralForm(key));
            expect(missing).toEqual([]);
        });
        it(`defines no stray keys in ${locale}`, () => {
            const stray = [...keys].filter(key => !enKeys.has(key));
            expect(stray).toEqual([]);
        });
    }
});

describe("interface copy", () => {
    it("uses no em dash in any language", () => {
        for (const catalog of [en, zh, ja]) {
            expect(collect(catalog, /[—―]/)).toEqual([]);
        }
    });

    it("ends no Chinese interface string with a full stop", () => {
        const offenders = [...flattenCatalog(zh).entries()]
            .filter(([, value]) => value.trimEnd().endsWith("。"))
            .map(([key]) => key);
        expect(offenders).toEqual([]);
    });

    // Studio's help system §3c: the interface states facts and does not address the player
    // politely, so Japanese is plain form throughout.
    it("writes Japanese in plain form, not です・ます", () => {
        expect(collect(ja, /(です|ます|ません|ましょう|ください)(?![\p{L}])/u)).toEqual([]);
    });

    it("ends no Japanese interface string with a full stop", () => {
        const offenders = [...flattenCatalog(ja).entries()]
            .filter(([, value]) => value.trimEnd().endsWith("。"))
            .map(([key]) => key);
        expect(offenders).toEqual([]);
    });

    it("fits the Japanese quick-start label in two lines at 360px", () => {
        // 360px viewport - 32px sheet padding - 16px gaps = three 104px buttons; px-1 leaves 96px
        // of text width, or six 14px full-width glyphs per line.
        const length = Array.from(ja.launcher.menu.quickStart).length;
        expect(length).toBeGreaterThan(6);
        expect(length).toBeLessThanOrEqual(12);
    });
});

describe("translator", () => {
    it("resolves region tags and falls back to English", () => {
        expect(resolveLocale(["zh-Hans-CN", "en-US"])).toBe("zh");
        expect(resolveLocale(["ja-JP"])).toBe("ja");
        expect(resolveLocale(["fr-FR"])).toBe("en");
    });

    it("interpolates and pluralizes", () => {
        const zhTranslator = createTranslator("zh");
        expect(zhTranslator.t("saves.slot.autoSave", { index: 2 })).toBe("自动存档 2");
        expect(zhTranslator.tn("launcher.tile.saveCount", 3)).toBe("3 个存档");
        const enTranslator = createTranslator("en");
        expect(enTranslator.tn("saves.count", 1)).toBe("1 save");
        expect(enTranslator.tn("saves.count", 4)).toBe("4 saves");
    });
});

function isEnglishOnlyPluralForm(key: string): boolean {
    if (!key.endsWith(".one")) {
        return false;
    }
    const base = key.slice(0, -".one".length);
    return enKeys.has(`${base}.other`);
}

function collect(value: unknown, pattern: RegExp): string[] {
    const out: string[] = [];
    for (const [key, text] of flattenCatalog(value)) {
        if (pattern.test(text)) {
            out.push(key);
        }
    }
    return out;
}

function flattenCatalog(value: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
    if (typeof value === "string") {
        out.set(prefix, value);
        return out;
    }
    if (!value || typeof value !== "object") {
        return out;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        flattenCatalog(child, prefix ? `${prefix}.${key}` : key, out);
    }
    return out;
}
