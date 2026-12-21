/**
 * The launcher's Tailwind theme.
 *
 * Copied from NarraLeaf Studio's `tailwind.config.js` and trimmed to what the launcher draws, so a
 * class written here means the same pixels it means in Studio: `bg-surface-raised`, `text-fg-muted`,
 * `border-edge`, `bg-fill`, `text-2xs`, `font-normal` (300) and the toast/fade/scale animations.
 * Token values live in `src/styles.css`; see `docs/design-system.md`.
 *
 * `relative: true` because electron-vite builds this package from `apps/desktop`, and content globs
 * are otherwise resolved against the process working directory.
 *
 * @type {import('tailwindcss').Config}
 */
import plugin from "tailwindcss/plugin";

export default {
    content: {
        relative: true,
        files: ["./index.html", "./src/**/*.{ts,tsx}", "!./src/**/*.test.{ts,tsx}"],
    },
    darkMode: "media",
    theme: {
        extend: {
            colors: {
                primary: "rgb(var(--nl-primary) / <alpha-value>)",
                "on-primary": "rgb(var(--nl-on-primary) / <alpha-value>)",
                surface: {
                    DEFAULT: "rgb(var(--nl-surface) / <alpha-value>)",
                    canvas: "rgb(var(--nl-surface-canvas) / <alpha-value>)",
                    sunken: "rgb(var(--nl-surface-sunken) / <alpha-value>)",
                    raised: "rgb(var(--nl-surface-raised) / <alpha-value>)",
                    overlay: "rgb(var(--nl-surface-overlay) / <alpha-value>)",
                },
                fg: {
                    DEFAULT: "rgb(var(--nl-fg) / <alpha-value>)",
                    muted: "rgb(var(--nl-fg-muted) / <alpha-value>)",
                    subtle: "rgb(var(--nl-fg-subtle) / <alpha-value>)",
                },
                edge: {
                    DEFAULT: "var(--nl-edge)",
                    subtle: "var(--nl-edge-subtle)",
                    strong: "var(--nl-edge-strong)",
                },
                fill: {
                    DEFAULT: "var(--nl-fill)",
                    subtle: "var(--nl-fill-subtle)",
                    strong: "var(--nl-fill-strong)",
                },
                binding: "rgb(var(--nl-binding) / <alpha-value>)",
                danger: "rgb(var(--nl-danger) / <alpha-value>)",
                "danger-solid": "rgb(var(--nl-danger-solid) / <alpha-value>)",
                "on-danger": "rgb(var(--nl-on-danger) / <alpha-value>)",
                success: "rgb(var(--nl-success) / <alpha-value>)",
                warning: "rgb(var(--nl-warning) / <alpha-value>)",
            },
            // The accent drawn as a glyph or hairline must stay readable, so these three read the
            // ink variant; fills, rings and outlines keep the anchor. Same split as Studio.
            textColor: {
                primary: "rgb(var(--nl-primary-ink) / <alpha-value>)",
            },
            borderColor: {
                primary: "rgb(var(--nl-primary-ink) / <alpha-value>)",
            },
            textDecorationColor: {
                primary: "rgb(var(--nl-primary-ink) / <alpha-value>)",
            },
            fontSize: {
                "2xs": ["0.6875rem", { lineHeight: "1rem" }],
            },
            fontWeight: {
                normal: "300",
            },
            keyframes: {
                "toast-in": {
                    "0%": { transform: "translateX(12px)", opacity: "0" },
                    "100%": { transform: "translateX(0)", opacity: "1" },
                },
                "fade-in": {
                    "0%": { opacity: "0" },
                    "100%": { opacity: "1" },
                },
                "scale-in": {
                    "0%": { transform: "scale(0.95)", opacity: "0" },
                    "100%": { transform: "scale(1)", opacity: "1" },
                },
                "sheet-in": {
                    "0%": { transform: "translateY(100%)" },
                    "100%": { transform: "translateY(0)" },
                },
                "page-in": {
                    "0%": { transform: "translateX(24px)", opacity: "0" },
                    "100%": { transform: "translateX(0)", opacity: "1" },
                },
                "snackbar-in": {
                    "0%": { transform: "translateY(12px)", opacity: "0" },
                    "100%": { transform: "translateY(0)", opacity: "1" },
                },
            },
            animation: {
                "toast-in": "toast-in 0.18s ease-out",
                "fade-in": "fade-in 0.2s ease-out",
                "scale-in": "scale-in 0.2s ease-out",
                "sheet-in": "sheet-in 0.25s cubic-bezier(0.2, 0.8, 0.2, 1)",
                "page-in": "page-in 0.22s cubic-bezier(0.2, 0.8, 0.2, 1)",
                "snackbar-in": "snackbar-in 0.2s ease-out",
            },
        },
    },
    plugins: [
        // `touch:` styles apply where the primary pointer cannot hover (phones, tablets), so controls
        // that otherwise appear on hover are always shown there.
        plugin(({ addVariant }) => {
            addVariant("touch", "@media (hover: none)");
        }),
    ],
};
