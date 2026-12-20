#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const failures = [];
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function readJson(file) {
    return JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
}

function collectPackageManifests() {
    const manifests = ["package.json", "apps/desktop/package.json"];
    for (const directory of ["apps", "packages"]) {
        const parent = path.join(root, directory);
        if (!fs.existsSync(parent)) continue;
        for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            for (const manifest of [path.join(directory, entry.name, "package.json")]) {
                if (fs.existsSync(path.join(root, manifest)) && !manifests.includes(manifest)) {
                    manifests.push(manifest);
                }
            }
        }
    }
    return manifests;
}

const rootManifest = readJson("package.json");
const version = rootManifest.version;
if (typeof version !== "string" || !versionPattern.test(version)) {
    failures.push(`package.json version is not a release version: ${String(version)}`);
}

for (const file of collectPackageManifests()) {
    const manifest = readJson(file);
    if (manifest.version !== version) {
        failures.push(`${file}: version ${String(manifest.version)} does not match root ${version}`);
    }
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        for (const [name, range] of Object.entries(manifest[section] ?? {})) {
            if (!name.startsWith("@narraleaf/player-")) continue;
            if (range !== version) {
                failures.push(`${file}: ${section}.${name} is ${String(range)}, expected ${version}`);
            }
        }
    }
}

const androidGradle = fs.readFileSync(path.join(root, "apps/android/app/build.gradle.kts"), "utf8");
const androidName = androidGradle.match(/versionName\s*=\s*"([^"]+)"/)?.[1];
const androidCode = androidGradle.match(/versionCode\s*=\s*(\d+)/)?.[1];
if (androidName !== version) {
    failures.push(`apps/android/app/build.gradle.kts: versionName ${String(androidName)} does not match root ${version}`);
}
if (!androidCode || Number(androidCode) < 1) {
    failures.push(`apps/android/app/build.gradle.kts: versionCode must be a positive integer`);
}

const tagFlag = process.argv.indexOf("--tag");
if (tagFlag !== -1) {
    const tag = process.argv[tagFlag + 1];
    if (!tag) {
        failures.push("--tag requires a tag value");
    } else if (tag !== `v${version}`) {
        failures.push(`tag ${tag} does not match package.json version v${version}`);
    }
}

if (failures.length > 0) {
    for (const failure of failures) console.error(`version check: ${failure}`);
    process.exit(1);
}

console.log(`release version ${version} is consistent across desktop, packages, Android and tag`);
