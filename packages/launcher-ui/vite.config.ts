import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Standalone build for hosts that are not Electron (Android, iOS, browser preview).
 * Electron's build lives in `apps/desktop/electron.vite.config.ts` and reuses this source root.
 */
export default defineConfig({
    base: "./",
    plugins: [react()],
    build: {
        outDir: "dist",
        emptyOutDir: true,
    },
});
