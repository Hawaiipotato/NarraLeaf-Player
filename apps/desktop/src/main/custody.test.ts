import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeCustody, createCustody, custodyName, onRetention, readMarker, recordScratch, sweepCustody } from "./custody";

const day = 86_400_000;
const now = Date.now();
let root: string;
const notify = vi.fn();
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nl-custody-"));
    onRetention(notify);
});
afterEach(() => {
    onRetention(() => {});
    vi.restoreAllMocks();
    notify.mockClear();
    fs.rmSync(root, { recursive: true, force: true });
});

function interrupted(age: number, size = 1, purpose = "transient") {
    const dir = fs.mkdtempSync(path.join(root, ".cleanup-"));
    const file = path.join(dir, "candidate.tmp");
    fs.writeFileSync(file, "x");
    fs.truncateSync(file, size);
    const { dev, ino, mtimeNs } = fs.lstatSync(file, { bigint: true });
    const key = createHash("sha256").update(path.basename(file)).digest("hex");
    const entry = { dev: String(dev), ino: String(ino), size: String(size), mtimeNs: String(mtimeNs) };
    const createdAt = now - age;
    const marker = path.join(dir, "marker.json");
    const write = () => fs.writeFileSync(marker, JSON.stringify({
        createdAt, createdAtISO: new Date(createdAt).toISOString(), purpose, reason: "example", entries: { [key]: entry },
    }));
    write();
    return { dir, file, marker, entry, write };
}

describe("custody lifetime", () => {
    it("keeps identity history and lookup failures specific to each retained path", () => {
        const dir = createCustody(root, "testing");
        const known = custodyName(dir, ".tmp");
        const extra = `${known}.extra`;
        fs.writeFileSync(known, "pending");
        const { lstatSync } = fs;
        const prior = lstatSync(known, { bigint: true });
        recordScratch(known, prior);
        fs.appendFileSync(known, " edited");
        fs.writeFileSync(extra, "untracked");
        vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
            if (args[0] === known) throw new Error("EIO querying scratch");
            if (args[0] === extra) throw new Error("EIO querying extra");
            return lstatSync(...args);
        });

        const detail = closeCustody(dir, "retain");
        expect(notify).toHaveBeenCalledWith(detail);
        const { dev, ino, size, mtimeNs } = prior;
        const history = `dev=${dev} ino=${ino} size=${size} mtimeNs=${mtimeNs}`;
        const lines = detail?.split("\n").filter(line => line.startsWith(`${known} (`) || line.startsWith(`${extra} (`));
        expect(lines?.sort()).toEqual([
            `${known} (Current identity unknown; Last known identity ${history}; Error: EIO querying scratch)`,
            `${extra} (Current identity unknown; Error: EIO querying extra)`,
        ].sort());
    });

    it("skips active names and never exposes them through the marker", () => {
        const dir = createCustody(root, "testing");
        const temp = custodyName(dir, ".tmp");
        fs.writeFileSync(temp, "pending");
        recordScratch(temp, fs.lstatSync(temp, { bigint: true }));
        expect(JSON.stringify(readMarker(dir))).not.toContain(path.basename(temp));
        expect(sweepCustody(root, now + 365 * day)).toEqual({ removed: [], preserved: [] });
        if (process.platform !== "win32") expect(fs.lstatSync(dir).mode & 0o777).toBe(0o300);
        expect(closeCustody(dir, "retain")).toContain(temp);
        expect(readMarker(dir)?.purpose).toBe("preserved");
        if (process.platform !== "win32") expect(fs.lstatSync(dir).mode & 0o777).toBe(0o700);
    });

    it("still finds interrupted writes when another directory disappears during enumeration", () => {
        const { dir } = interrupted(31 * day);
        const gone = fs.mkdtempSync(path.join(root, ".cleanup-"));
        const { readdirSync } = fs;
        vi.spyOn(fs, "readdirSync").mockImplementationOnce((...args) => {
            const names = readdirSync(...args);
            fs.rmdirSync(gone);
            return names;
        });
        expect(sweepCustody(root, now).removed).toEqual([dir]);
    });

    it("expires only transient entries after 30 days and reminds after 180 days", () => {
        const old = interrupted(30 * day);
        const young = interrupted(30 * day - 1);
        const saved = interrupted(180 * day - 1, 1, "preserved");
        expect(sweepCustody(root, now)).toEqual({ removed: [old.dir], preserved: [saved.dir] });
        expect(notify).not.toHaveBeenCalled();
        expect(sweepCustody(root, now + 1).removed).toEqual([young.dir]);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining(saved.file));
        expect(sweepCustody(root, now + 1000 * day).removed).toEqual([]);
        expect(fs.readFileSync(saved.file, "utf8")).toBe("x");
    });

    it("caps transient bytes at 128 MiB in marker order regardless of directory mtime", () => {
        const young = interrupted(1, 128 * 1024 * 1024);
        expect(sweepCustody(root, now).removed).toEqual([]);
        const old = interrupted(2);
        fs.utimesSync(young.dir, 0, 0);
        expect(sweepCustody(root, now).removed).toEqual([old.dir]);
        expect(fs.statSync(young.file).size).toBe(128 * 1024 * 1024);
    });

    it("keeps the newest 256 transient directories", () => {
        for (let i = 0; i < 256; i++) interrupted(i);
        expect(sweepCustody(root, now).removed).toEqual([]);
        const oldest = interrupted(256);
        expect(sweepCustody(root, now).removed).toEqual([oldest.dir]);
        expect(fs.readdirSync(root)).toHaveLength(256);
    });

    it.each(["dev", "ino", "size", "mtimeNs", "extra", "hardlink", "invalid", "missing"] as const)(
        "preserves the whole directory for %s", fault => {
            const { dir, file, marker, entry, write } = interrupted(31 * day);
            const foreign = path.join(dir, "foreign");
            if (fault === "extra") fs.writeFileSync(foreign, "outside");
            else if (fault === "hardlink") fs.linkSync(file, path.join(root, "outside"));
            else if (fault === "invalid") fs.writeFileSync(marker, "{");
            else if (fault === "missing") fs.unlinkSync(marker);
            else {
                entry[fault] = String(BigInt(entry[fault]) + 1n);
                write();
            }
            expect(sweepCustody(root, now)).toEqual({ removed: [], preserved: [dir] });
            expect(fs.readFileSync(file, "utf8")).toBe("x");
            if (fault === "extra") expect(fs.readFileSync(foreign, "utf8")).toBe("outside");
            if (fault === "hardlink") expect(fs.statSync(file).nlink).toBe(2);
            expect(notify).toHaveBeenCalledWith(expect.stringContaining(fault === "extra" ? foreign : file));
        },
    );
});

describe("custody removal races", () => {
    it("preserves a directory whose entry changes while it is quarantined", () => {
        const { dir, file } = interrupted(31 * day);
        const rename = fs.renameSync;
        let swapped = false;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (!swapped && from === dir) {
                swapped = true;
                fs.unlinkSync(file);
                fs.writeFileSync(file, "foreign");
            }
            return rename(from, to);
        });

        expect(sweepCustody(root, now)).toEqual({ removed: [], preserved: [dir] });
        expect(swapped).toBe(true);
        expect(readMarker(dir)?.purpose).toBe("preserved");
        expect(fs.readFileSync(file, "utf8")).toBe("foreign");
        expect(notify).toHaveBeenCalledWith(expect.stringContaining(file));
    });

    it("retains an entry replaced between revalidation and removal", () => {
        const { dir, file } = interrupted(31 * day);
        const rename = fs.renameSync;
        let swapped = false;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (!swapped && String(from).endsWith("candidate.tmp")) {
                swapped = true;
                fs.unlinkSync(from);
                fs.writeFileSync(from, "foreign");
            }
            return rename(from, to);
        });

        expect(sweepCustody(root, now)).toEqual({ removed: [], preserved: [dir] });
        expect(swapped).toBe(true);
        expect(readMarker(dir)?.purpose).toBe("preserved");
        const retained = fs.readdirSync(dir).map(name => path.join(dir, name))
            .find(candidate => fs.statSync(candidate).isFile() && fs.readFileSync(candidate, "utf8") === "foreign");
        expect(retained).toBeDefined();
        expect(notify).toHaveBeenCalledWith(expect.stringContaining(retained!));
        expect(fs.existsSync(file)).toBe(false);
    });

    it("does not delete a foreign directory substituted before quarantine", () => {
        const { dir } = interrupted(31 * day);
        const displaced = path.join(root, ".displaced");
        const rename = fs.renameSync;
        let swapped = false;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (!swapped && from === dir) {
                swapped = true;
                rename(dir, displaced);
                fs.mkdirSync(dir);
                fs.writeFileSync(path.join(dir, "foreign"), "outside");
            }
            return rename(from, to);
        });

        expect(sweepCustody(root, now)).toEqual({ removed: [], preserved: [dir] });
        expect(swapped).toBe(true);
        expect(fs.readFileSync(path.join(dir, "foreign"), "utf8")).toBe("outside");
        expect(notify).toHaveBeenCalledWith(expect.stringContaining(path.join(dir, "foreign")));
    });

    it("retains a replaced marker instead of unlinking it when closing an empty custody", () => {
        const dir = createCustody(root, "testing");
        const marker = path.join(dir, "marker.json");
        const rename = fs.renameSync;
        let swapped = false;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (!swapped && from === marker) {
                swapped = true;
                fs.unlinkSync(marker);
                fs.writeFileSync(marker, "foreign");
            }
            return rename(from, to);
        });

        const detail = closeCustody(dir, "clean");
        expect(swapped).toBe(true);
        expect(detail).toContain("Marker changed");
        const retained = fs.readdirSync(dir).map(name => path.join(dir, name))
            .find(candidate => fs.statSync(candidate).isFile() && fs.readFileSync(candidate, "utf8") === "foreign");
        expect(retained).toBeDefined();
        expect(detail).toContain(retained!);
        expect(notify).toHaveBeenCalledWith(detail);
    });
});

describe("custody cooperative locks", () => {
    it("preserves expired custody when another writer holds the directory lock", () => {
        const { dir, file } = interrupted(31 * day);
        fs.writeFileSync(path.join(root, ".nlplayer-lock"), JSON.stringify({
            pid: 999999, token: "other-writer", startedAt: now,
        }));
        const result = sweepCustody(root, now);
        expect(result.removed).toEqual([]);
        expect(result.preserved).toContain(dir);
        expect(fs.readFileSync(file, "utf8")).toBe("x");
        expect(notify).toHaveBeenCalledWith(expect.stringContaining("Another NarraLeaf operation"));
    });

    it("retains an empty custody directory when the close lock is held elsewhere", () => {
        const dir = createCustody(root, "testing");
        const marker = path.join(dir, "marker.json");
        fs.writeFileSync(path.join(root, ".nlplayer-lock"), JSON.stringify({
            pid: 999999, token: "other-writer", startedAt: now,
        }));
        const detail = closeCustody(dir, "retain");
        expect(detail).toContain("Another NarraLeaf operation");
        expect(fs.readFileSync(marker, "utf8")).toContain("testing");
        expect(fs.lstatSync(dir).isDirectory()).toBe(true);
        if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
    });
});
