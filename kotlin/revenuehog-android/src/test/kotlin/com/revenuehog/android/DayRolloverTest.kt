package com.revenuehog.android

import org.junit.Assert.assertEquals
import org.junit.Test

class DayRolloverTest {
    // 2026-12-11 12:00:00 UTC
    private val noon = 1_796_990_400_000L

    @Test
    fun measuresTheTimeLeftInTheUtcDay() {
        assertEquals(43_200_000L, DayRollover.msUntilNextUtcDay(noon))
        assertEquals(1_000L, DayRollover.msUntilNextUtcDay(noon + 43_199_000L))
        assertEquals(86_400_000L, DayRollover.msUntilNextUtcDay(noon + 43_200_000L))
    }

    @Test
    fun waitsUntilJustAfterMidnightAndSpreadsTheLoad() {
        assertEquals(43_200_000L + 60_000L, DayRollover.delayMs(noon, 0.0))
        assertEquals(43_200_000L + 60_000L + 120_000L, DayRollover.delayMs(noon, 0.5))
    }
}
