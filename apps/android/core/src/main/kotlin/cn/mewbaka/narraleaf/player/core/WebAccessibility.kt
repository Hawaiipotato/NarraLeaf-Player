package cn.mewbaka.narraleaf.player.core

import kotlin.math.roundToInt

/** Accessibility scaling shared by the launcher and game WebViews. */
object WebAccessibility {
    const val MIN_TEXT_ZOOM_PERCENT = 50
    const val MAX_TEXT_ZOOM_PERCENT = 200

    /**
     * Map Android's system `fontScale` to WebView's `textZoom` percentage. WebView defaults to
     * 100 and does not follow the system setting by itself.
     */
    fun textZoomPercent(fontScale: Float): Int {
        if (!fontScale.isFinite() || fontScale <= 0f) {
            return 100
        }
        return (fontScale * 100f).roundToInt().coerceIn(MIN_TEXT_ZOOM_PERCENT, MAX_TEXT_ZOOM_PERCENT)
    }
}
