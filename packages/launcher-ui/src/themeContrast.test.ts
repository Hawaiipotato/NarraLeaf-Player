import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Button, dialogFooterButtonClass } from "./ui/controls";

type Rgb = [number, number, number];
type ThemeTokens = Record<string, Rgb>;

const css = readFileSync(fileURLToPath(new URL("./styles.css", import.meta.url)), "utf8");
const lightStart = css.indexOf("@media (prefers-color-scheme: light)");
if (lightStart < 0) {
    throw new Error("styles.css is missing the light theme block");
}

function readTokens(source: string): ThemeTokens {
    const tokens: ThemeTokens = {};
    const pattern = /--nl-([a-z0-9-]+):\s*(\d+)\s+(\d+)\s+(\d+)\s*;/g;
    for (const match of source.matchAll(pattern)) {
        tokens[match[1]!] = [Number(match[2]), Number(match[3]), Number(match[4])];
    }
    return tokens;
}

const darkBase = readTokens(css.slice(0, lightStart));
const themes: Record<"dark" | "light", ThemeTokens> = {
    dark: darkBase,
    light: { ...darkBase, ...readTokens(css.slice(lightStart)) },
};

function parseHex(value: string): Rgb {
    const hex = value.replace("#", "");
    return [0, 2, 4].map(index => Number.parseInt(hex.slice(index, index + 2), 16)) as Rgb;
}

function blend(foreground: Rgb, background: Rgb, alpha: number): Rgb {
    return foreground.map((channel, index) => Math.round(channel * alpha + background[index]! * (1 - alpha))) as Rgb;
}

function brighten(color: Rgb, factor: number): Rgb {
    return color.map(channel => Math.min(255, Math.round(channel * factor))) as Rgb;
}

function luminance(color: Rgb): number {
    const linear = color.map(channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(a: Rgb, b: Rgb): number {
    const first = luminance(a);
    const second = luminance(b);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function expectContrast(label: string, foreground: Rgb, background: Rgb, minimum: number): void {
    expect(contrast(foreground, background), `${label}: ${contrast(foreground, background).toFixed(2)}:1`).toBeGreaterThanOrEqual(minimum);
}

describe.each(["dark", "light"] as const)("%s theme contrast", themeName => {
    const theme = themes[themeName];
    const surfaceNames = ["surface", "surface-raised", "surface-overlay"] as const;
    const fillSubtle: Rgb = themeName === "dark"
        ? blend([255, 255, 255], theme.surface!, 0.05)
        : blend([15, 23, 42], theme.surface!, 0.04);
    const fill: Rgb = themeName === "dark"
        ? blend([255, 255, 255], theme["surface-raised"]!, 0.10)
        : blend([15, 23, 42], theme.surface!, 0.08);

    it("keeps primary and danger button labels at AA in rest and hover states", () => {
        expectContrast("primary", theme["on-primary"]!, theme.primary!, 4.5);
        expectContrast("primary hover", theme["on-primary"]!, brighten(theme.primary!, 1.10), 4.5);
        expectContrast("danger", theme["on-danger"]!, theme["danger-solid"]!, 4.5);
        expectContrast("danger hover", theme["on-danger"]!, brighten(theme["danger-solid"]!, 1.10), 4.5);
    });

    it("keeps subtle and muted text at AA on launcher surfaces and subtle fills", () => {
        for (const name of surfaceNames) {
            const background = theme[name]!;
            expectContrast(`subtle on ${name}`, theme["fg-subtle"]!, background, 4.5);
            expectContrast(`muted on ${name}`, theme["fg-muted"]!, background, 4.5);
        }
        expectContrast("subtle on fill-subtle", theme["fg-subtle"]!, fillSubtle, 4.5);
        expectContrast("muted on fill", theme["fg-muted"]!, fill, 4.5);
    });

    it("keeps accent and status text at AA on every launcher surface", () => {
        for (const name of surfaceNames) {
            const background = theme[name]!;
            expectContrast(`primary ink on ${name}`, theme["primary-ink"]!, background, 4.5);
            expectContrast(`danger text on ${name}`, theme.danger!, background, 4.5);
            expectContrast(`focus ring on ${name}`, theme["primary-ink"]!, background, 3);
        }
    });
});

describe("contrast-sensitive component usage", () => {
    it("uses the dedicated solid danger tokens for filled buttons", () => {
        const danger = renderToStaticMarkup(createElement(Button, { variant: "danger" }, "Remove"));
        const primary = renderToStaticMarkup(createElement(Button, { variant: "primary" }, "Import"));
        expect(primary).toContain("text-on-primary");
        expect(danger).toContain("bg-danger-solid");
        expect(danger).toContain("text-on-danger");
        expect(dialogFooterButtonClass({ variant: "danger" })).toContain("bg-danger-solid");
        expect(dialogFooterButtonClass({ variant: "danger" })).toContain("text-on-danger");
    });

    it("draws keyboard focus with the readable primary-ink token", () => {
        const focusRule = css.match(/\.nl-focus-ring:focus-visible\s*\{[^}]*\}/)?.[0] ?? "";
        expect(focusRule).toContain("rgb(var(--nl-primary-ink))");
        expect(focusRule).not.toContain("rgb(var(--nl-primary))");
        expect(css.match(/box-shadow:\s*0 0 0 2px rgb\(var\(--nl-primary-ink\)\) !important/g)).toHaveLength(2);
    });
});

describe("booth overlay contrast", () => {
    const source = readFileSync(
        fileURLToPath(new URL("../../../apps/desktop/src/preload/game.ts", import.meta.url)),
        "utf8",
    );
    const overlayCss = source.match(/const OVERLAY_CSS = `([\s\S]*?)`;/)?.[1] ?? "";

    const rule = (selector: string): string => {
        const marker = `\n${selector} {`;
        const start = overlayCss.indexOf(marker);
        if (start < 0) {
            return "";
        }
        const end = overlayCss.indexOf("}", start);
        return overlayCss.slice(start + marker.length, end);
    };

    it("uses AA foregrounds on the dark overlay panel, input and error surfaces", () => {
        const panel = parseHex("#22242a");
        const primaryRule = rule("button.primary");
        const primaryColors = primaryRule.match(/#[0-9a-f]{6}/gi) ?? [];
        expect(primaryColors).toHaveLength(2);
        expectContrast("overlay primary", parseHex(primaryColors[1]!), brighten(parseHex(primaryColors[0]!), 1.08), 4.5);

        const hintColor = rule(".hint").match(/#[0-9a-f]{6}/i)?.[0];
        expect(hintColor).toBeDefined();
        expectContrast("overlay hint", parseHex(hintColor!), panel, 4.5);

        const placeholderColor = rule("input::placeholder").match(/#[0-9a-f]{6}/i)?.[0];
        expect(placeholderColor).toBeDefined();
        expectContrast("overlay placeholder", parseHex(placeholderColor!), blend([255, 255, 255], panel, 0.05), 4.5);

        const errorColor = rule(".error").match(/#[0-9a-f]{6}/i)?.[0];
        expect(errorColor).toBeDefined();
        expectContrast("overlay error", parseHex(errorColor!), blend([218, 105, 88], panel, 0.10), 4.5);
    });
});
