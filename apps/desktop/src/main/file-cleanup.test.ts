import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isUnderCooperativeLock } from "./directory-lock";
import { captureFile, releaseLinked } from "./file-cleanup";
import { quarantineFile, restoreQuarantined } from "./safe-removal";

let root: string;

afterEach(() => {
    vi.restoreAllMocks();
    if (root) fs.rmSync(root, { recursive: true, force: true });
});

function setup(): void {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nl-cleanup-"));
}

describe("safe removal", () => {
    it("restores a quarantined file when its original name is still free", () => {
        setup();
        const file = path.join(root, "private.held");
        fs.writeFileSync(file, "original");
        const quarantined = quarantineFile(file);
        expect(fs.existsSync(file)).toBe(false);
        expect(restoreQuarantined(quarantined)).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe("original");
        expect(fs.existsSync(quarantined.path)).toBe(false);
    });

    it("does not overwrite a new object at the original name while restoring", () => {
        setup();
        const file = path.join(root, "private.held");
        fs.writeFileSync(file, "original");
        const quarantined = quarantineFile(file);
        fs.writeFileSync(file, "claimed");
        expect(restoreQuarantined(quarantined)).toBe(false);
        expect(fs.readFileSync(file, "utf8")).toBe("claimed");
        expect(fs.readFileSync(quarantined.path, "utf8")).toBe("original");
    });

    it("retains a replacement injected after the linked peer check instead of unlinking it", () => {
        setup();
        const slot = path.join(root, "private.held");
        const peer = path.join(root, "peer");
        fs.writeFileSync(slot, "original");
        fs.linkSync(slot, peer);
        const rename = fs.renameSync;
        let injected = false;
        vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
            if (!injected && source === slot) {
                injected = true;
                fs.unlinkSync(slot);
                fs.writeFileSync(slot, "foreign", { flag: "wx" });
            }
            return rename(source, destination);
        });

        expect(() => releaseLinked(slot, peer, () => {})).toThrow(/retained at .*\.held$/);
        expect(injected).toBe(true);
        expect(fs.readFileSync(peer, "utf8")).toBe("original");
        const retained = fs.readdirSync(root).filter(name => name !== "peer")
            .map(name => fs.readFileSync(path.join(root, name), "utf8"));
        expect(retained).toEqual(["foreign"]);
    });

    it("reports a restore failure and keeps both names when the quarantine link cannot be removed", () => {
        setup();
        const file = path.join(root, "private.held");
        fs.writeFileSync(file, "original");
        const quarantined = quarantineFile(file);
        const { unlinkSync } = fs;
        vi.spyOn(fs, "unlinkSync").mockImplementation(name => {
            if (String(name).includes(".quarantine-")) throw new Error("cleanup denied");
            unlinkSync(name);
        });
        expect(() => restoreQuarantined(quarantined)).toThrow(/Restored .*but kept .*cleanup denied/);
        expect(fs.readFileSync(file, "utf8")).toBe("original");
        expect(fs.readFileSync(quarantined.path, "utf8")).toBe("original");
    });

    it("removes private names only while the cooperative directory lock is held", () => {
        setup();
        const file = path.join(root, "save.nlsave");
        fs.writeFileSync(file, "original");
        const { unlinkSync } = fs;
        const observed: boolean[] = [];
        vi.spyOn(fs, "unlinkSync").mockImplementation(name => {
            if (!String(name).endsWith(".nlplayer-lock")) observed.push(isUnderCooperativeLock(String(name)));
            return unlinkSync(name);
        });
        captureFile(file, () => {});
        expect(observed.length).toBeGreaterThan(0);
        expect(observed.every(Boolean)).toBe(true);
        expect(fs.existsSync(file)).toBe(false);
    });

    it("recovers the original inode from its descriptor when another writer replaces the last name", () => {
        setup();
        const file = path.join(root, "only.nlsave");
        fs.writeFileSync(file, "original");
        const rename = fs.renameSync;
        let swapped = false;
        vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
            if (!swapped && String(source).endsWith(".held")) {
                swapped = true;
                fs.unlinkSync(source);
                fs.writeFileSync(source, "foreign", { flag: "wx" });
            }
            return rename(source, destination);
        });
        expect(() => captureFile(file, slot => {
            if (fs.readFileSync(slot, "utf8") !== "original") throw new Error("unexpected slot");
        }, { restore: false })).toThrow(/recovered data at .*\.retained/);
        expect(swapped).toBe(true);
        const files: string[] = [];
        const visit = (directory: string): void => {
            for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
                const target = path.join(directory, entry.name);
                if (entry.isDirectory()) visit(target);
                else files.push(target);
            }
        };
        visit(root);
        const contents = files.map(candidate => {
            try { return fs.readFileSync(candidate, "utf8"); } catch { return ""; }
        });
        expect(contents).toContain("original");
        expect(contents).toContain("foreign");
    });
});
