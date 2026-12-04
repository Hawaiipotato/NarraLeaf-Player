package cn.mewbaka.narraleaf.player.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Test

/** Mirrors `normalizeLayout` cases in `packages/launcher-protocol/src/layout.test.ts`. */
class LibraryLayoutTest {
    private fun hints(vararg ids: String) = ids.map { LayoutGameHint(it, false) }

    private fun json(text: String): JsonElement = Json.parseToJsonElement(text)

    private fun groups(layout: JsonObject): List<JsonObject> = layout["groups"]!!.jsonArray.map { it.jsonObject }

    private fun ids(layout: JsonObject): List<List<String>> =
        groups(layout).map { group -> group["tiles"]!!.jsonArray.map { it.jsonObject["gameId"]!!.jsonPrimitive.content } }

    private fun field(group: JsonObject, name: String) = group[name]!!.jsonPrimitive.content

    private val fixture = json(
        """{"groups":[
            {"id":"a","name":"Playing","tiles":[{"gameId":"@x/1","size":"medium"},{"gameId":"@x/2","size":"wide"},{"gameId":"@x/3","size":"small"}]},
            {"id":"b","name":"","tiles":[{"gameId":"@x/4","size":"large"}]}
        ]}""",
    )

    @Test
    fun `puts every installed game in one group when nothing is stored`() {
        val layout = LibraryLayout.normalize(null, listOf(LayoutGameHint("@x/1", false), LayoutGameHint("@x/2", true)))
        assertEquals(1, groups(layout).size)
        assertEquals("", field(groups(layout)[0], "name"))
        assertEquals(
            json("""[{"gameId":"@x/1","size":"medium"},{"gameId":"@x/2","size":"wide"}]"""),
            groups(layout)[0]["tiles"],
        )
    }

    @Test
    fun `keeps stored order and sizes, drops uninstalled games and appends new ones`() {
        val layout = LibraryLayout.normalize(fixture, hints("@x/5", "@x/3", "@x/1", "@x/4"))
        assertEquals(listOf(listOf("@x/1", "@x/3"), listOf("@x/4", "@x/5")), ids(layout))
        assertEquals("small", groups(layout)[0]["tiles"]!!.jsonArray[1].jsonObject["size"]!!.jsonPrimitive.content)
        assertEquals("large", groups(layout)[1]["tiles"]!!.jsonArray[0].jsonObject["size"]!!.jsonPrimitive.content)
    }

    @Test
    fun `drops empty groups, duplicates and malformed entries`() {
        val layout = LibraryLayout.normalize(
            json(
                """{"groups":[
                    {"id":"a","name":"  Old   games ","tiles":[{"gameId":"@x/gone"}]},
                    {"id":"b","name":7,"tiles":[{"gameId":"@x/1","size":"huge"},{"gameId":"@x/1","size":"small"},"junk"]},
                    {"id":"b","name":"Dup id","tiles":[{"gameId":"@x/2","size":"small"}]},
                    null
                ]}""",
            ),
            hints("@x/1", "@x/2"),
        )
        assertEquals(listOf(listOf("@x/1"), listOf("@x/2")), ids(layout))
        assertEquals("b", field(groups(layout)[0], "id"))
        assertEquals("", field(groups(layout)[0], "name"))
        assertEquals("medium", groups(layout)[0]["tiles"]!!.jsonArray[0].jsonObject["size"]!!.jsonPrimitive.content)
        assertNotEquals("b", field(groups(layout)[1], "id"))
        assertEquals("Dup id", field(groups(layout)[1], "name"))
    }

    @Test
    fun `collapses whitespace in names and caps their length in code points`() {
        assertEquals("Finished games", LibraryLayout.normalizeGroupName("  Finished\n games "))
        assertEquals("a b c", LibraryLayout.normalizeGroupName("a\u3000\u00A0b\u2028\uFEFFc"))
        val long = LibraryLayout.normalizeGroupName("  ${"名".repeat(60)}  ")
        assertEquals(40, long.codePointCount(0, long.length))
        val emoji = LibraryLayout.normalizeGroupName("😀".repeat(45))
        assertEquals(40, emoji.codePointCount(0, emoji.length))
    }

    @Test
    fun `derives the same ids every time`() {
        val installed = hints("@x/1", "@x/2")
        val broken = json("""{"groups":[{"id":"","tiles":[{"gameId":"@x/1"}]},{"tiles":[{"gameId":"@x/2"}]}]}""")
        assertEquals("main", field(groups(LibraryLayout.normalize(null, installed))[0], "id"))
        assertEquals(listOf("g-1", "g-2"), groups(LibraryLayout.normalize(broken, installed)).map { field(it, "id") })
    }

    @Test
    fun `returns no groups for an empty library`() {
        assertEquals(JsonArray(emptyList()), LibraryLayout.normalize(fixture, emptyList())["groups"])
    }
}
