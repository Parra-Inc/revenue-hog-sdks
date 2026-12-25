package com.revenuehog.android

import org.junit.Assert.assertEquals
import org.junit.Test

class LaunchTest {
    private val measured = ArrayList<Pair<Long, Boolean>>()

    private fun launch(fromTheStart: Boolean = true, inFront: Boolean = true) =
        Launch(fromTheStart, inFront) { tick, startedInFront -> measured.add(tick to startedInFront) }

    @Test
    fun `the first activity that is active ends the launch, and later ones say nothing`() {
        val launch = launch()
        launch.created()
        launch.resumed(1_300)
        launch.paused()
        launch.created()
        launch.resumed(9_000)
        assertEquals(listOf(1_300L to true), measured)
    }

    @Test
    fun `a process that began out of sight is told from one that was opened`() {
        launch(inFront = false).apply { created() }.resumed(1_300)
        // Set up in the middle of the first activity, so the process may have been there for long.
        launch().resumed(2_000)
        assertEquals(listOf(1_300L to false, 2_000L to false), measured)
    }

    @Test
    fun `an app that sets the SDK up late has no launch to measure`() {
        launch(fromTheStart = false).apply { created() }.resumed(1_300)
        val unasked = launch()
        unasked.paused()
        unasked.created()
        unasked.resumed(5_000)
        assertEquals(emptyList<Pair<Long, Boolean>>(), measured)
    }
}
