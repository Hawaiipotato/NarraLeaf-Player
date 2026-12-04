package cn.mewbaka.narraleaf.player.core

/**
 * Package-relative path rules, matching `isSafeRelativePath` and `assertCaseInsensitiveUniquePaths`
 * in `@narraleaf/player-protocol`. A package is untrusted input: shapes that mean different things
 * on different filesystems are rejected, never normalized.
 */
object PackagePaths {
    private val WINDOWS_RESERVED = setOf(
        "con", "prn", "aux", "nul",
        "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
        "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    )
    private val DRIVE_LETTER = Regex("^[A-Za-z]:")

    fun isSafeRelative(value: String?, maxLength: Int = 512): Boolean {
        if (value == null || value.isEmpty() || value.length > maxLength) {
            return false
        }
        if (value.startsWith("/") || value.endsWith("/") || value.contains('\\')) {
            return false
        }
        if (value.any { isControl(it) }) {
            return false
        }
        if (DRIVE_LETTER.containsMatchIn(value)) {
            return false
        }
        return value.split('/').all { segment ->
            if (segment.isEmpty() || segment == "." || segment == "..") {
                return@all false
            }
            if (segment.endsWith('.') || segment.endsWith(' ')) {
                return@all false
            }
            segment.substringBefore('.').lowercase() !in WINDOWS_RESERVED
        }
    }

    /** The first pair of paths that differ only by case, or null when all are unique. */
    fun firstCaseCollision(paths: List<String>): Pair<String, String>? {
        val seen = HashMap<String, String>()
        for (path in paths) {
            // JS `toLowerCase()` is locale-independent; so is Kotlin's `lowercase()`.
            val folded = path.lowercase()
            val previous = seen.put(folded, path)
            if (previous != null) {
                return previous to path
            }
        }
        return null
    }

    fun hasControlCharacters(value: String): Boolean = value.any { isControl(it) }

    private fun isControl(char: Char): Boolean = char.code <= 0x1f || char.code == 0x7f
}
