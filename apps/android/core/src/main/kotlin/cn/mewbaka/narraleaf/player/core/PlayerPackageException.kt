package cn.mewbaka.narraleaf.player.core

/** Why a `.nlgame` was refused. The codes match `PlayerPackageErrorCode` in `@narraleaf/player-format`. */
enum class PackageErrorCode(val wire: String) {
    NOT_A_PACKAGE("not_a_package"),
    UNSUPPORTED_VERSION("unsupported_version"),
    CORRUPT_INDEX("corrupt_index"),
    SIZE_MISMATCH("size_mismatch"),
    UNSAFE_PATH("unsafe_path"),
    DUPLICATE_PATH("duplicate_path"),
    CHECKSUM_MISMATCH("checksum_mismatch"),
    BAD_SIGNATURE("bad_signature"),
    MISSING_MANIFEST("missing_manifest"),
    INVALID_MANIFEST("invalid_manifest"),
    IO_ERROR("io_error"),
}

class PlayerPackageException(val code: PackageErrorCode, message: String) : Exception(message)
