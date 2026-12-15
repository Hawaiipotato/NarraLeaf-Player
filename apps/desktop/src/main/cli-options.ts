import path from "node:path";

/**
 * Command-line switches that pick where this run keeps its data.
 *
 * They are read before Electron is ready: a throwaway test session should never touch the real
 * library or saves, and a portable build should leave nothing beside the user data directory.
 */
export type PlayerCliOptions = {
    /** `--data-dir <path>`: use this directory for everything the Player writes. */
    dataDir: string | null;
    /** `--profile <name>`: use a named profile below the normal user data directory. */
    profile: string | null;
    /** `--portable`: keep data beside the executable even without a `portable` marker. */
    portable: boolean;
    /** `--clean`: drop the selected data directory before starting. Needs dataDir or profile. */
    clean: boolean;
};

export const DEFAULT_PLAYER_CLI_OPTIONS: PlayerCliOptions = {
    dataDir: null,
    profile: null,
    portable: false,
    clean: false,
};

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function parsePlayerCliOptions(argv: readonly string[]): PlayerCliOptions {
    const options: PlayerCliOptions = { ...DEFAULT_PLAYER_CLI_OPTIONS };

    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index] ?? "";
        if (argument === "--portable") {
            options.portable = true;
            continue;
        }
        if (argument === "--clean") {
            options.clean = true;
            continue;
        }
        const dataDir = flagValue(argv, index, "--data-dir");
        if (dataDir !== undefined) {
            options.dataDir = dataDir.value;
            index = dataDir.index;
            continue;
        }
        const profile = flagValue(argv, index, "--profile");
        if (profile !== undefined) {
            if (!PROFILE_NAME.test(profile.value)) {
                throw new Error("--profile must be letters, digits, '-' or '_' (up to 64 characters)");
            }
            options.profile = profile.value;
            index = profile.index;
        }
    }

    if (options.dataDir !== null && options.profile !== null) {
        throw new Error("Use either --data-dir or --profile, not both");
    }
    if (options.clean && options.dataDir === null && options.profile === null) {
        throw new Error("--clean needs --profile or --data-dir");
    }
    return options;
}

function flagValue(
    argv: readonly string[],
    index: number,
    flag: string,
): { value: string; index: number } | undefined {
    const argument = argv[index] ?? "";
    if (argument === flag) {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
            throw new Error(`${flag} needs a value`);
        }
        return { value, index: index + 1 };
    }
    if (argument.startsWith(`${flag}=`)) {
        const value = argument.slice(flag.length + 1);
        if (value.length === 0) {
            throw new Error(`${flag} needs a value`);
        }
        return { value, index };
    }
    return undefined;
}

export function profileDataDir(userDataDir: string, profile: string): string {
    return path.join(userDataDir, "profiles", profile);
}

/** The one place that orders the data directory candidates: explicit path, profile, portable, user data. */
export function resolvePlayerDataDir(
    options: PlayerCliOptions,
    context: { userDataDir: string; portableRoot: string | null },
): string {
    if (options.dataDir !== null) {
        return path.resolve(options.dataDir);
    }
    if (options.profile !== null) {
        return profileDataDir(context.userDataDir, options.profile);
    }
    return context.portableRoot ?? context.userDataDir;
}
