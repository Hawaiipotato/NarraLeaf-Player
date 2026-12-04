package cn.mewbaka.narraleaf.player.core

import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Timestamps exactly as JavaScript writes them. `Instant.toString()` can print microseconds, which
 * would make a save written here look different from one written by the desktop Player; this always
 * prints `Date#toISOString()`'s millisecond form.
 */
object IsoTime {
    private val FORMAT: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

    fun now(clock: () -> Long = System::currentTimeMillis): String = fromMillis(clock())

    fun fromMillis(millis: Long): String = FORMAT.format(Instant.ofEpochMilli(millis))

    /**
     * Stands in for `Date.parse`: epoch milliseconds, or null when unparsable. JS accepts more shapes
     * than this; every writer emits `toISOString()`, which all of these accept.
     */
    fun parseMillis(value: String): Long? {
        runCatching { return Instant.parse(value).toEpochMilli() }
        runCatching { return OffsetDateTime.parse(value).toInstant().toEpochMilli() }
        // Without an offset JS reads a date-time as local time and a bare date as UTC.
        runCatching { return LocalDateTime.parse(value).atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli() }
        runCatching { return LocalDate.parse(value).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli() }
        return null
    }

    /** `2026-12-04_10-00-00-000`, for backup and export file names. */
    fun forFileName(millis: Long = System.currentTimeMillis()): String =
        fromMillis(millis).replace(Regex("[:.]"), "-").replace("T", "_").replace("Z", "")
}
