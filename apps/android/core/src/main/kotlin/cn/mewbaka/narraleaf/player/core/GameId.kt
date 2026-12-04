package cn.mewbaka.narraleaf.player.core

/**
 * `@publisher/game` rules, matching `isValidGameId` in `@narraleaf/player-protocol`.
 *
 * The same string becomes a storage key, a directory name, a save filename and a hostname label, so
 * it stays narrower than any of them.
 */
object GameId {
    private val PATTERN = Regex("^@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$")
    private const val SEGMENT_MAX = 63

    fun isValid(value: String?): Boolean {
        if (value == null || value.length > SEGMENT_MAX * 2 + 2 || !PATTERN.matches(value)) {
            return false
        }
        val (publisher, game) = segments(value)
        return publisher.length <= SEGMENT_MAX && game.length <= SEGMENT_MAX
    }

    /** `<publisher>__<game>`: the directory and save file stem, as on desktop. */
    fun storageKey(gameId: String): String {
        val (publisher, game) = segments(gameId)
        return "${publisher}__$game"
    }

    /** `<publisher>.<game>.game.localhost`: each game's own origin. */
    fun hostname(gameId: String): String {
        val (publisher, game) = segments(gameId)
        return "$publisher.$game.game.localhost"
    }

    fun publisher(gameId: String): String = segments(gameId).first

    private fun segments(gameId: String): Pair<String, String> {
        val parts = gameId.removePrefix("@").split("/", limit = 2)
        return (parts.getOrElse(0) { "" }) to (parts.getOrElse(1) { "" })
    }
}
