import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

const projectRoot = __dirname;
const launcherUiRoot = resolve(projectRoot, "../../packages/launcher-ui");
const bundledWorkspacePackages = [
    "@narraleaf/player-protocol",
    "@narraleaf/player-format",
    "@narraleaf/player-launcher-protocol",
    "@narraleaf/player-launcher-i18n",
];

/**
 * One build produces all three Electron pieces. The renderer is the shared `launcher-ui` package,
 * so Android and iOS can build the same source without Electron.
 *
 * The workspace protocol packages are ESM and published as source contracts; Electron's main and
 * preload output is CJS, so they are bundled rather than left as runtime `require` calls.
 */
export default defineConfig({
    main: {
        build: {
            outDir: "out/main",
            externalizeDeps: { exclude: bundledWorkspacePackages },
            rollupOptions: {
                input: resolve(projectRoot, "src/main/index.ts"),
                external: ["electron", "better-sqlite3"],
            },
        },
    },
    preload: {
        build: {
            outDir: "out/preload",
            externalizeDeps: { exclude: bundledWorkspacePackages },
            rollupOptions: {
                input: {
                    launcher: resolve(projectRoot, "src/preload/launcher.ts"),
                    game: resolve(projectRoot, "src/preload/game.ts"),
                },
                external: ["electron"],
                output: {
                    entryFileNames: "[name].js",
                    format: "cjs",
                },
            },
        },
    },
    renderer: {
        root: launcherUiRoot,
        base: "./",
        build: {
            outDir: resolve(projectRoot, "out/renderer"),
            emptyOutDir: true,
            rollupOptions: {
                input: resolve(launcherUiRoot, "index.html"),
            },
        },
        // The launcher's PostCSS (Tailwind) config sits beside its sources, not in this app.
        css: {
            postcss: launcherUiRoot,
        },
        plugins: [react()],
    },
});
