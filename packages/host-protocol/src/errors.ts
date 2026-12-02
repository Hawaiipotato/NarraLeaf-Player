export type PlayerProtocolErrorCode =
    | "invalid_type"
    | "invalid_value"
    | "missing_field"
    | "unsupported_version"
    | "unsafe_path";

/**
 * A contract violation with enough structure for a host to word it without parsing the message.
 *
 * `path` is a dotted location inside the rejected document (`icons.tile`, `capabilities.quickStart`),
 * not a filesystem path; the two never share a field.
 */
export class PlayerProtocolError extends Error {
    readonly code: PlayerProtocolErrorCode;
    readonly path: string;

    constructor(code: PlayerProtocolErrorCode, path: string, message: string) {
        super(message);
        this.name = "PlayerProtocolError";
        this.code = code;
        this.path = path;
    }
}
