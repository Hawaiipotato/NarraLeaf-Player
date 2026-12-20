import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseLinked } from "./file-cleanup";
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
});
