import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    DIRECTORY_LOCK_FILE,
    DirectoryLockedError,
    isUnderCooperativeLock,
    removeUnderCooperativeLock,
    withDirectoryLocks,
} from "./directory-lock";

let root: string;

afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
});

function setup(): string {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nl-lock-"));
    return root;
}

describe("directory locks", () => {
    it("serializes nested calls and releases the lock file when finished", () => {
        const dir = setup();
        const lockFile = path.join(dir, DIRECTORY_LOCK_FILE);
        expect(withDirectoryLocks([dir], () => {
            expect(fs.existsSync(lockFile)).toBe(true);
            expect(isUnderCooperativeLock(path.join(dir, "child"))).toBe(true);
            return withDirectoryLocks([path.join(dir, "nested")], () => "inner");
        })).toBe("inner");
        expect(fs.existsSync(lockFile)).toBe(false);
        expect(isUnderCooperativeLock(dir)).toBe(false);
    });

    it("refuses destructive removal outside a held lock", () => {
        const dir = setup();
        const file = path.join(dir, "candidate");
        fs.writeFileSync(file, "data");
        expect(() => removeUnderCooperativeLock(file)).toThrow(/not covered by an active directory lock/);
        expect(fs.readFileSync(file, "utf8")).toBe("data");
        withDirectoryLocks([dir], () => removeUnderCooperativeLock(file));
        expect(fs.existsSync(file)).toBe(false);
    });

    it("fails cleanly while another process holds the directory lock", async () => {
        const dir = setup();
        const script = `
            const fs = require("node:fs");
            const path = require("node:path");
            const dir = process.argv[1];
            const file = path.join(dir, ${JSON.stringify(DIRECTORY_LOCK_FILE)});
            const fd = fs.openSync(file, "wx", 0o600);
            fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: "child", startedAt: Date.now() }));
            fs.closeSync(fd);
            process.stdout.write("locked\\n");
            process.stdin.resume();
            process.stdin.on("end", () => { fs.unlinkSync(file); process.exit(0); });
        `;
        const child = spawn(process.execPath, ["-e", script, dir], { stdio: ["pipe", "pipe", "inherit"] });
        try {
            await new Promise<void>((resolve, reject) => {
                let output = "";
                child.stdout.on("data", chunk => {
                    output += String(chunk);
                    if (output.includes("locked\n")) resolve();
                });
                child.once("exit", code => reject(new Error(`child exited early: ${code}`)));
            });
            expect(() => withDirectoryLocks([dir], () => "blocked")).toThrow(DirectoryLockedError);
            expect(isUnderCooperativeLock(dir)).toBe(false);
        } finally {
            child.stdin.end();
            await new Promise(resolve => child.once("exit", resolve));
        }
        expect(withDirectoryLocks([dir], () => "released")).toBe("released");
    });
});
