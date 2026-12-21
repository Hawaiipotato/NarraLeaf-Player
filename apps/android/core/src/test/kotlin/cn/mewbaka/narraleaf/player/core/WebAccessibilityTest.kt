package cn.mewbaka.narraleaf.player.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class WebAccessibilityTest {
    @Test
    fun `tracks the system font scale with safe bounds`() {
        assertEquals(85, WebAccessibility.textZoomPercent(0.85f))
        assertEquals(100, WebAccessibility.textZoomPercent(1f))
        assertEquals(130, WebAccessibility.textZoomPercent(1.3f))
        assertEquals(200, WebAccessibility.textZoomPercent(2.5f))
        assertEquals(50, WebAccessibility.textZoomPercent(0.2f))
        assertEquals(100, WebAccessibility.textZoomPercent(Float.NaN))
        assertEquals(100, WebAccessibility.textZoomPercent(Float.POSITIVE_INFINITY))
    }
}
