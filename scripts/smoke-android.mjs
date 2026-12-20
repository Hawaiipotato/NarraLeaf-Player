#!/usr/bin/env node
/**
 * Smoke test the real Android Player UI on a connected emulator or device.
 *
 * Usage: node scripts/smoke-android.mjs [apk] [--fresh] [--screenshot <path>]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const adb = process.env.ADB || "adb";
const args = process.argv.slice(2);
const fresh = args.includes("--fresh");
const screenshotFlag = args.indexOf("--screenshot");
const screenshot = screenshotFlag === -1 ? null : args[screenshotFlag + 1];
const apk = args.find((arg, index) => !arg.startsWith("--") && (screenshotFlag === -1 || index !== screenshotFlag + 1))
    ?? "apps/android/app/build/outputs/apk/debug/app-debug.apk";
const packageName = "cn.mewbaka.narraleaf.player";
const activity = `${packageName}/.LauncherActivity`;

function run(commandArgs, options = {}) {
    const result = spawnSync(adb, commandArgs, { encoding: "utf8", timeout: 60_000, ...options });
    if (result.error) throw result.error;
    return result;
}

function must(commandArgs, description) {
    const result = run(commandArgs);
    if (result.status !== 0) {
        throw new Error(`${description} failed (${result.status}): ${result.stderr || result.stdout}`);
    }
    return result.stdout;
}

function deviceSerial() {
    if (process.env.ANDROID_SERIAL) return process.env.ANDROID_SERIAL;
    const devices = must(["devices"], "adb devices")
        .split(/\r?\n/)
        .map(line => line.trim().split(/\s+/))
        .filter(parts => parts[1] === "device");
    if (devices.length !== 1) {
        throw new Error(`expected exactly one online Android device, found ${devices.length}; set ANDROID_SERIAL`);
    }
    return devices[0][0];
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function dumpUi(serial) {
    const dump = run(["-s", serial, "shell", "uiautomator", "dump", "/sdcard/narraleaf-player-window.xml"]);
    if (dump.status !== 0) return "";
    return run(["-s", serial, "exec-out", "cat", "/sdcard/narraleaf-player-window.xml"]).stdout ?? "";
}

function dismissSystemAnr(serial, xml) {
    if (!xml.includes("responding")) return false;
    const node = xml.match(/<node[^>]*text="Close app"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!node) return false;
    const x = Math.round((Number(node[1]) + Number(node[3])) / 2);
    const y = Math.round((Number(node[2]) + Number(node[4])) / 2);
    run(["-s", serial, "shell", "input", "tap", String(x), String(y)]);
    return true;
}

const serial = deviceSerial();
if (!fs.existsSync(apk)) {
    console.error(`APK not found: ${path.resolve(apk)}`);
    process.exit(1);
}
if (fresh) {
    run(["-s", serial, "uninstall", packageName]);
}
const install = run(["-s", serial, "install", "-r", path.resolve(apk)]);
if (install.status !== 0) {
    console.error(install.stderr || install.stdout);
    process.exit(1);
}
console.log(install.stdout.trim());

must(["-s", serial, "shell", "input", "keyevent", "KEYCODE_WAKEUP"], "wake device");
run(["-s", serial, "shell", "wm", "dismiss-keyguard"]);
run(["-s", serial, "shell", "input", "keyevent", "82"]);
for (let attempt = 0; attempt < 5; attempt += 1) {
    const xml = dumpUi(serial);
    if (!dismissSystemAnr(serial, xml)) break;
    await sleep(1500);
}

must(["-s", serial, "shell", "am", "force-stop", packageName], "stop old Player");
must(["-s", serial, "shell", "am", "start", "-W", "-n", activity], "start Player");

let rendered = false;
const deadline = Date.now() + 45_000;
while (Date.now() < deadline) {
    const xml = dumpUi(serial);
    if (dismissSystemAnr(serial, xml)) {
        await sleep(1500);
        run(["-s", serial, "shell", "am", "start", "-n", activity]);
        continue;
    }
    if (xml.includes("NarraLeaf Player")) {
        rendered = true;
        break;
    }
    await sleep(1000);
}
if (!rendered) {
    throw new Error("Android launcher did not render a NarraLeaf Player UI within 45s");
}

const focus = must(["-s", serial, "shell", "dumpsys", "window"], "read focused window");
if (!focus.includes(packageName)) {
    throw new Error(`Player is not the focused app after launch:\n${focus.slice(0, 2_000)}`);
}

// Let SurfaceFlinger finish the frame after dismissing any emulator system ANR dialog.
await sleep(2000);

if (screenshot) {
    const output = path.resolve(screenshot);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const capture = run(["-s", serial, "exec-out", "screencap", "-p"], { encoding: null, maxBuffer: 32 * 1024 * 1024 });
    if (capture.status !== 0) throw new Error("adb screencap failed");
    fs.writeFileSync(output, capture.stdout);
    console.log(`screenshot: ${output}`);
}

console.log(`Android packaged smoke ok on ${serial}: ${path.basename(apk)} launched ${activity}`);
