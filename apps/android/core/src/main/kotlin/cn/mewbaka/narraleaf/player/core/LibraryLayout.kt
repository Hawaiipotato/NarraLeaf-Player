package cn.mewbaka.narraleaf.player.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

data class LayoutGameHint(val gameId: String, val hasWideArt: Boolean)

/**
 * `normalizeLayout` and `normalizeGroupName` from `@narraleaf/player-launcher-protocol`'s
 * `layout.ts`, so a layout the page sends is fitted to the installed games exactly as on desktop:
 * unknown games and malformed entries dropped, the first position of a duplicate kept, unplaced games
 * appended to the last group, empty groups dropped, ids derived from positions when they must be
 * invented.
 */
object LibraryLayout {
    val TILE_SIZES = setOf("small", "medium", "wide", "large")
    const val GROUP_NAME_MAX_LENGTH = 40
    /** JavaScript's `\s`, spelled out: `(?U)` is not supported by Android's ICU regex engine. */
    private val WHITESPACE = Regex("[\\t\\n\\u000B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+")

    fun normalize(value: JsonElement?, installed: List<LayoutGameHint>): JsonObject {
        val known = installed.associateBy { it.gameId }
        val placed = HashSet<String>()
        val usedIds = HashSet<String>()
        val groups = mutableListOf<Group>()
        val rawGroups = ((value as? JsonObject)?.get("groups") as? JsonArray).orEmpty()
        for (rawGroup in rawGroups) {
            val group = rawGroup as? JsonObject ?: continue
            val tiles = mutableListOf<Pair<String, String>>()
            for (rawTile in (group["tiles"] as? JsonArray).orEmpty()) {
                val tile = rawTile as? JsonObject ?: continue
                val hint = known[tile["gameId"].asStringOrNull() ?: continue] ?: continue
                if (!placed.add(hint.gameId)) {
                    continue
                }
                val size = tile["size"].asStringOrNull()?.takeIf { it in TILE_SIZES } ?: defaultSize(hint)
                tiles += hint.gameId to size
            }
            if (tiles.isEmpty()) {
                continue
            }
            var id = group["id"].asStringOrNull()?.trim().orEmpty()
            if (id.isEmpty() || id in usedIds) {
                id = derivedId("g-${groups.size + 1}", usedIds)
            }
            usedIds += id
            groups += Group(id, normalizeGroupName(group["name"].asStringOrNull()), tiles)
        }
        val missing = installed.filter { it.gameId !in placed }
        if (missing.isNotEmpty()) {
            val last = groups.lastOrNull() ?: Group(derivedId("main", usedIds), "", mutableListOf()).also {
                usedIds += it.id
                groups += it
            }
            missing.forEach { last.tiles += it.gameId to defaultSize(it) }
        }
        return buildJsonObject {
            put(
                "groups",
                JsonArray(
                    groups.map { group ->
                        buildJsonObject {
                            put("id", JsonPrimitive(group.id))
                            put("name", JsonPrimitive(group.name))
                            put(
                                "tiles",
                                JsonArray(
                                    group.tiles.map { (gameId, size) ->
                                        buildJsonObject {
                                            put("gameId", JsonPrimitive(gameId))
                                            put("size", JsonPrimitive(size))
                                        }
                                    },
                                ),
                            )
                        }
                    },
                ),
            )
        }
    }

    /** Collapse whitespace, trim, and keep at most 40 code points (`Array.from` counts code points). */
    fun normalizeGroupName(value: String?): String {
        if (value == null) {
            return ""
        }
        val collapsed = WHITESPACE.replace(value, " ").trim()
        val end = if (collapsed.codePointCount(0, collapsed.length) > GROUP_NAME_MAX_LENGTH) {
            collapsed.offsetByCodePoints(0, GROUP_NAME_MAX_LENGTH)
        } else {
            collapsed.length
        }
        return collapsed.substring(0, end)
    }

    private fun defaultSize(hint: LayoutGameHint) = if (hint.hasWideArt) "wide" else "medium"

    private fun derivedId(base: String, used: Set<String>): String {
        if (base !in used) {
            return base
        }
        var suffix = 2
        while ("$base-$suffix" in used) {
            suffix += 1
        }
        return "$base-$suffix"
    }

    private class Group(val id: String, val name: String, val tiles: MutableList<Pair<String, String>>)
}
