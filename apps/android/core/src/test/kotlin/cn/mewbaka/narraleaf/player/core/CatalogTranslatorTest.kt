package cn.mewbaka.narraleaf.player.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class CatalogTranslatorTest {
    private val catalogs = Json.parseToJsonElement(
        """
        {
          "en": { "errors": { "missingRuntime": "Missing: {files}.", "only": "English only" },
                  "saves": { "count": { "one": "{count} save", "other": "{count} saves" } } },
          "zh": { "errors": { "missingRuntime": "缺少：{files}" },
                  "saves": { "count": { "other": "{count} 个存档" } } }
        }
        """.trimIndent(),
    ).jsonObject

    @Test
    fun `resolves region tags, falls back to English, then to the key`() {
        val zh = CatalogTranslator(catalogs, "zh-CN")
        assertEquals("zh", zh.locale)
        assertEquals("缺少：a, b", zh.t("errors.missingRuntime", mapOf("files" to "a, b")))
        assertEquals("English only", zh.t("errors.only"))
        assertEquals("errors.nothing", zh.t("errors.nothing"))
        assertEquals("en", CatalogTranslator(catalogs, "fr-FR").locale)
    }

    @Test
    fun `leaves unknown placeholders and picks plural forms`() {
        val en = CatalogTranslator(catalogs, "en")
        assertEquals("Missing: {files}.", en.t("errors.missingRuntime"))
        assertEquals("1 save", en.tn("saves.count", 1))
        assertEquals("2 saves", en.tn("saves.count", 2))
        assertEquals("1 个存档", CatalogTranslator(catalogs, "zh").tn("saves.count", 1))
    }
}
