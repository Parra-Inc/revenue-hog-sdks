package com.revenuehog.android.capture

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

    private fun leave(activity: Any) = presence.stopped(activity, changingConfigurations = false)

    @Test
    fun `before the app is on screen, and in the moment after`() {
        assertEquals("cold", arrives(100_000))
        presence.shown("main", 100_000)
        assertEquals("Android starts an old activity first and then hands it the new intent", "cold", arrives(100_005))
        presence.shown("main", 100_200)
        assertEquals("cold", arrives(102_000))
        assertEquals("in use", arrives(102_001))
    }

    @Test
    fun `later visits are warm`() {
        presence.shown("main", 100_000)
        leave("main")
        assertEquals("warm", arrives(100_500))
        presence.shown("main", 200_000)
        assertEquals("warm", arrives(201_000))
        assertEquals("in use", arrives(260_000))
    }

    @Test
    fun `another activity or a rotation does not begin a visit`() {
        presence.shown("main", 100_000)
        presence.shown("detail", 110_000)
        leave("main")
        assertEquals("in use", arrives(110_100))
        presence.stopped("detail", changingConfigurations = true)
        presence.shown("detail again", 120_000)
        assertEquals("in use", arrives(120_100))
        presence.destroyed(changingConfigurations = true)
        assertEquals("in use", arrives(120_200))
    }

    @Test
    fun `an app that was on screen before anybody watched`() {
        presence.assume(onScreen = true)
        assertEquals("in use", arrives(100_000))
        leave("main")
        assertEquals("warm", arrives(100_100))
    }

    @Test
    fun `an app that was left before anybody watched`() {
        presence.assume(onScreen = false)
        assertEquals("warm", arrives(100_000))
    }

    @Test
    fun `somebody who watched knows better`() {
        presence.shown("main", 100_000)
        presence.assume(onScreen = false)
        presence.assume(onScreen = true)
        assertEquals("cold", arrives(100_100))
    }
}
