import type { PlayerProtocolErrorCode } from "@narraleaf/player-protocol";

export type PlayerPackageErrorCode =
    | "not_a_package"
    | "unsupported_version"
    | "corrupt_index"
    | "size_mismatch"
    | "unsafe_path"
    | "duplicate_path"
    | "checksum_mismatch"
    | "bad_signature"
    | "missing_manifest"
    | "invalid_manifest"
    | "io_error";

export class PlayerPackageError extends Error {
    readonly code: PlayerPackageErrorCode;

    constructor(code: PlayerPackageErrorCode, message: string) {
        super(message);
        this.name = "PlayerPackageError";
        this.code = code;
    }
}

export type { PlayerProtocolErrorCode };
