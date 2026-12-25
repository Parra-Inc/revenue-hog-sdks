package com.revenuehog.android

import org.junit.Assert.assertEquals
import org.junit.Test

class PresenceTest {
    private val presence = Presence()

    /** What an intent that arrives at [tick] is: a cold open, a warm one, or none because the app is in use. */
    private fun arrives(tick: Long) = when {
        presence.isInUse(tick) -> "in use"
        presence.isCold(tick) -> "cold"
        else -> "warm"
    }

    @Test
    fun `before the app is on screen, and in the moment after`() {
        assertEquals("cold", arrives(100_000))
        presence.appeared(100_000)
        assertEquals("Android starts an old activity first and then hands it the new intent", "cold", arrives(100_005))
        assertEquals("cold", arrives(102_000))
        assertEquals("in use", arrives(102_001))
    }

    @Test
    fun `later visits are warm`() {
        presence.appeared(100_000)
        presence.left()
        assertEquals("warm", arrives(100_500))
        presence.appeared(200_000)
        assertEquals("warm", arrives(201_000))
        assertEquals("in use", arrives(260_000))
    }

    @Test
    fun `an app that was on screen before the SDK was set up`() {
        presence.appeared(0)
        assertEquals("in use", arrives(100_000))
        presence.left()
        assertEquals("warm", arrives(100_100))
    }
}
