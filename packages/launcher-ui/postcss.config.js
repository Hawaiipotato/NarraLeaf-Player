import { fileURLToPath } from "node:url";
import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";

/**
 * The config path is spelled out because electron-vite runs from `apps/desktop`, where Tailwind's
 * own lookup (the working directory) would find nothing.
 */
export default {
    plugins: [
        tailwindcss({ config: fileURLToPath(new URL("./tailwind.config.js", import.meta.url)) }),
        autoprefixer(),
    ],
};
