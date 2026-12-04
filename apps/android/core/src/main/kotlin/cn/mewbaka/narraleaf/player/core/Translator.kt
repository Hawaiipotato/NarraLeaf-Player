package cn.mewbaka.narraleaf.player.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * User-facing text. Keys are the ones in `@narraleaf/player-launcher-i18n` (for example
 * `errors.saveCorrupt`), so the Android app reads the same catalogs the desktop main process does.
 */
fun interface Translator {
    fun t(key: String, params: Map<String, Any?>): String

    fun t(key: String): String = t(key, emptyMap())
}

/**
 * Reads the `catalogs.json` that `launcher-i18n` emits (`{ "en": {...}, "zh": {...}, "ja": {...} }`)
 * and behaves like its `createTranslator`: a missing message falls back to English, then to the key,
 * and `{name}` placeholders are filled from params.
 */
class CatalogTranslator(catalogs: JsonObject, requestedLocale: String) : Translator {
    val locale: String = normalizeLocale(requestedLocale, catalogs.keys)
    private val messages = catalogs[locale] as? JsonObject
    private val english = catalogs["en"] as? JsonObject

    override fun t(key: String, params: Map<String, Any?>): String {
        val message = lookup(messages, key) ?: lookup(english, key) ?: key
        return interpolate(message, params)
    }

    /** Plural lookup like `tn`: `<base>.one` / `<base>.other`, with `count` added to params. */
    fun tn(base: String, count: Int, params: Map<String, Any?> = emptyMap()): String {
        val category = if (locale == "en" && count == 1) "one" else "other"
        val message = lookup(messages, "$base.$category")
            ?: lookup(messages, "$base.other")
            ?: lookup(english, "$base.$category")
            ?: lookup(english, "$base.other")
            ?: lookup(english, "$base.one")
            ?: base
        return interpolate(message, params + ("count" to count))
    }

    companion object {
        private val PLACEHOLDER = Regex("\\{(\\w+)\\}")

        fun normalizeLocale(value: String, supported: Set<String>): String {
            if (value in supported) {
                return value
            }
            val primary = value.lowercase().split('-', '_').first()
            return if (primary in supported) primary else "en"
        }

        private fun lookup(catalog: JsonObject?, key: String): String? {
            var current: JsonElement? = catalog
            for (segment in key.split('.')) {
                current = (current as? JsonObject)?.get(segment) ?: return null
            }
            return (current as? JsonPrimitive)?.takeIf { it.isString }?.content
        }

        private fun interpolate(message: String, params: Map<String, Any?>): String {
            if (params.isEmpty()) {
                return message
            }
            return PLACEHOLDER.replace(message) { match ->
                val value = params[match.groupValues[1]]
                value?.toString() ?: match.value
            }
        }
    }
}
