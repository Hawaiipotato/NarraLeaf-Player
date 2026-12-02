import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
    resolve: {
        alias: {
            // Tests read the sibling package's source rather than requiring a build first. The
            // published package still resolves through node_modules.
            "@narraleaf/player-protocol": fileURLToPath(
                new URL("../host-protocol/src/index.ts", import.meta.url),
            ),
        },
    },
});
