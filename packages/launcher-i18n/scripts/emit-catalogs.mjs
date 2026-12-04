// Writes dist/catalogs.json, the message catalogs as plain JSON, for hosts that do not run this
// package's JavaScript (the Android shell's dialogs and errors). Run after `tsc`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOGS } from "../dist/index.js";

const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "catalogs.json");
fs.writeFileSync(target, `${JSON.stringify(CATALOGS)}\n`);
