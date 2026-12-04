#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PlayerPackageError } from "./errors.js";
import {
    extractPlayerPackage,
    generatePublisherKey,
    loadPublisherKey,
    readPlayerPackage,
    signPlayerPackage,
} from "./node.js";

/**
 * `nlgame`: publisher keys and package signatures from a terminal.
 *
 *     nlgame keygen <key.pem>
 *     nlgame sign <game.nlgame> --key <key.pem>
 *     nlgame verify <game.nlgame>
 */

const USAGE = `Usage:
  nlgame keygen <key.pem>                    Create a publisher key (keep it private)
  nlgame sign <game.nlgame> --key <key.pem>  Sign a package in place
  nlgame verify <game.nlgame>                Check the signature and every file hash`;

async function main(argv: string[]): Promise<number> {
    const [command, ...rest] = argv;
    switch (command) {
        case "keygen":
            return keygen(rest);
        case "sign":
            return signCommand(rest);
        case "verify":
            return verifyCommand(rest);
        default:
            process.stderr.write(`${USAGE}\n`);
            return command === undefined || command === "--help" || command === "-h" ? 0 : 2;
    }
}

async function keygen(args: string[]): Promise<number> {
    const [target] = args;
    if (!target || args.length !== 1) {
        process.stderr.write(`${USAGE}\n`);
        return 2;
    }
    const key = generatePublisherKey();
    // `wx` refuses to overwrite: losing a publisher key means every installed copy warns on update.
    await fs.writeFile(target, key.privateKeyPem, { flag: "wx", mode: 0o600 });
    process.stdout.write(
        `Wrote ${target}\n`
        + `Public key:  ${key.publicKey}\n`
        + `Fingerprint: ${key.fingerprint}\n`
        + "Keep the key file private and backed up. Players pin it the first time they install a signed game.\n",
    );
    return 0;
}

async function signCommand(args: string[]): Promise<number> {
    const keyFlag = args.indexOf("--key");
    const keyFile = keyFlag >= 0 ? args[keyFlag + 1] : undefined;
    const packages = args.filter((_, index) => index !== keyFlag && index !== keyFlag + 1);
    const [packagePath] = packages;
    if (!keyFile || !packagePath || packages.length !== 1) {
        process.stderr.write(`${USAGE}\n`);
        return 2;
    }
    const key = loadPublisherKey(await fs.readFile(keyFile));
    const signer = await signPlayerPackage(packagePath, key);
    process.stdout.write(`Signed ${packagePath}\nFingerprint: ${signer.fingerprint}\n`);
    return 0;
}

async function verifyCommand(args: string[]): Promise<number> {
    const [packagePath] = args;
    if (!packagePath || args.length !== 1) {
        process.stderr.write(`${USAGE}\n`);
        return 2;
    }
    const read = await readPlayerPackage(packagePath);
    // Extraction is the only place every hash is checked; a scratch directory keeps it honest.
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nlgame-verify-"));
    try {
        const extracted = await extractPlayerPackage(packagePath, path.join(scratch, "game"), { verify: true });
        process.stdout.write(
            `${read.manifest.title} ${read.manifest.version} (${read.index.gameId})\n`
            + `Files:       ${extracted.extractedCount}, all hashes match\n`
            + (read.signer
                ? `Signed:      yes\nFingerprint: ${read.signer.fingerprint}\n`
                : "Signed:      no\n"),
        );
    } finally {
        await fs.rm(scratch, { recursive: true, force: true });
    }
    return 0;
}

main(process.argv.slice(2)).then(
    code => {
        process.exitCode = code;
    },
    (error: unknown) => {
        const message = error instanceof PlayerPackageError || error instanceof Error ? error.message : String(error);
        process.stderr.write(`nlgame: ${message}\n`);
        process.exitCode = 1;
    },
);
