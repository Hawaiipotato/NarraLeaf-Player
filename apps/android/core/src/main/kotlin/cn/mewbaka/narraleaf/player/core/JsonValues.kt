package cn.mewbaka.narraleaf.player.core

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Reading untrusted JSON the way the TS reader does: shape-checked by hand from a parsed tree, so a
 * missing field, a wrong type and an unknown field are told apart exactly as `typeof` would.
 */
internal object JsonValues {
    /** `Number.MAX_SAFE_INTEGER`: the TS reader rejects anything past it, so this one does too. */
    const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

    val json: Json = Json { ignoreUnknownKeys = true }

    /** Strict UTF-8 (like `TextDecoder(..., { fatal: true })`) then JSON; null when either fails. */
    fun parseUtf8(bytes: ByteArray): JsonElement? {
        val text = decodeUtf8(bytes) ?: return null
        return runCatching { json.parseToJsonElement(text.removePrefix("﻿")) }.getOrNull()
    }

    fun decodeUtf8(bytes: ByteArray): String? = try {
        StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes))
            .toString()
    } catch (_: CharacterCodingException) {
        null
    }
}

internal fun JsonElement?.asObject(): JsonObject? = this as? JsonObject

internal fun JsonElement?.asStringOrNull(): String? =
    (this as? JsonPrimitive)?.takeIf { it.isString }?.content

internal fun JsonElement?.asBooleanOrNull(): Boolean? =
    (this as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull

internal fun JsonElement?.isJsonNumber(): Boolean {
    val primitive = this as? JsonPrimitive ?: return false
    return !primitive.isString && primitive.booleanOrNull == null && primitive.doubleOrNull != null
}

/** A JSON number that is an integer within ±2^53-1, as `Number.isSafeInteger` would accept. */
internal fun JsonElement?.asSafeIntegerOrNull(): Long? {
    if (!isJsonNumber()) {
        return null
    }
    val primitive = this as JsonPrimitive
    primitive.longOrNull?.let { value ->
        return value.takeIf { it in -JsonValues.MAX_SAFE_INTEGER..JsonValues.MAX_SAFE_INTEGER }
    }
    val double = primitive.doubleOrNull ?: return null
    if (double.isNaN() || double.isInfinite() || double != Math.floor(double)) {
        return null
    }
    if (kotlin.math.abs(double) > JsonValues.MAX_SAFE_INTEGER.toDouble()) {
        return null
    }
    return double.toLong()
}
