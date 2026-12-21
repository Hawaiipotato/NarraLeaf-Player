#!/usr/bin/env node
/**
 * Release size budget for the desktop app.
 *
 * The Player sells itself as small and quick to open, so its release artifacts get a measured
 * budget instead of a vibe. Run after `yarn dist:desktop` (or the CI package job):
 *
 *     node scripts/measure-release.mjs            # check against the budgets
 *     node scripts/measure-release.mjs --json     # machine-readable output
 *
 * Sizes are the packaged zip/dmg/exe and the unpacked app directory. A missing artifact is
 * skipped rather than failed, so the same script works on a machine that only built one target.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const releaseDir = path.resolve(here, "../apps/desktop/release");

/** Budgets in MiB. A build over budget fails unless `--warn` is passed. */
const BUDGETS = {
    archive: 100,
    // Electron's x64 Windows/Linux distributions are larger than the arm64 macOS app.
    unpacked: {
        mac: 250,
        win: 300,
        linux: 300,
    },
};

const ARTIFACT = /\.(dmg|zip|exe|AppImage)$/;

function sizeMiB(bytes) {
    return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function directorySize(directory) {
    let total = 0;
    const stack = [directory];
    while (stack.length > 0) {
        const current = stack.pop();
        let entries;
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const target = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(target);
            } else if (entry.isFile()) {
                try {
                    total += fs.statSync(target).size;
                } catch {
                    // A file that vanished between readdir and stat adds nothing.
                }
            }
        }
    }
    return total;
}

function measure() {
    const artifacts = [];
    const unpacked = [];
    if (fs.existsSync(releaseDir)) {
        for (const entry of fs.readdirSync(releaseDir, { withFileTypes: true })) {
            const target = path.join(releaseDir, entry.name);
            if (entry.isFile() && ARTIFACT.test(entry.name) && !entry.name.endsWith(".blockmap")) {
                artifacts.push({ name: entry.name, bytes: fs.statSync(target).size });
            } else if (entry.isDirectory() && (entry.name.startsWith("mac") || entry.name.startsWith("win") || entry.name.startsWith("linux"))) {
                unpacked.push({ name: entry.name, bytes: directorySize(target) });
            }
        }
    }
    return { artifacts, unpacked };
}

const { artifacts, unpacked } = measure();
if (artifacts.length === 0 && unpacked.length === 0) {
    console.error(`No release artifacts in ${releaseDir}. Run yarn dist:desktop first.`);
    process.exit(1);
}

const json = process.argv.includes("--json");
const warnOnly = process.argv.includes("--warn");
const rows = [
    ...artifacts.map(item => ({ kind: "archive", ...item })),
    ...unpacked.map(item => ({ kind: "unpacked", ...item })),
];

function budgetFor(row) {
    if (row.kind === "archive") return BUDGETS.archive;
    if (row.kind === "unpacked") return BUDGETS.unpacked[row.name.split("-")[0]];
    return undefined;
}

const failures = [];
for (const row of rows) {
    const budget = budgetFor(row);
    const size = sizeMiB(row.bytes);
    const over = budget !== undefined && size > budget;
    if (over) {
        failures.push(row);
    }
    if (!json) {
        const verdict = budget === undefined ? "" : over ? `  over ${budget} MiB` : `  within ${budget} MiB`;
        console.log(`${row.kind.padEnd(9)} ${String(size).padStart(6)} MiB  ${row.name}${verdict}`);
    }
}

if (json) {
    console.log(JSON.stringify({ budgets: BUDGETS, rows, failures }, null, 2));
}

if (failures.length > 0) {
    console.error(`\n${failures.length} artifact(s) over budget.`);
    if (!warnOnly) {
        process.exit(1);
    }
}
