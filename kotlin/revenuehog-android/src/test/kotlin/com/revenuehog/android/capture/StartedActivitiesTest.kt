package com.revenuehog.android.capture

import com.revenuehog.android.capture.StartedActivities.Change.BACKGROUND
import com.revenuehog.android.capture.StartedActivities.Change.FOREGROUND
import com.revenuehog.android.capture.StartedActivities.Change.NONE
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StartedActivitiesTest {
    /** Equal to every other one, like an activity with an `equals` of its own. */
    private class Screen {
        override fun equals(other: Any?) = other is Screen
        override fun hashCode() = 1
    }

    private val first = Screen()
    private val second = Screen()
    private val activities = StartedActivities()

    /** What one activity goes through on the way to the screen. */
    private fun open(activity: Any) = listOf(activities.shown(activity), activities.shown(activity))

    @Test
    fun `opening and leaving the app`() {
        assertFalse(activities.onScreen)
        assertEquals(listOf(FOREGROUND, NONE), open(first))
        assertTrue(activities.onScreen)
        assertEquals("a pause is not leaving", NONE, activities.shown(first))
        assertEquals(BACKGROUND, activities.stopped(first, false))
        assertFalse(activities.onScreen)
        assertEquals(NONE, activities.destroyed(false))
    }

    @Test
    fun `going from one activity to the next is not leaving`() {
        open(first)
        activities.shown(first)
        assertEquals(listOf(NONE, NONE), open(second))
        assertEquals(NONE, activities.stopped(first, false))
        assertEquals(NONE, activities.shown(second))
        assertEquals("back again", listOf(NONE, NONE), open(first))
        assertEquals(NONE, activities.stopped(second, false))
        assertEquals(NONE, activities.destroyed(false))
        assertEquals(BACKGROUND, activities.stopped(first, false))
    }

    @Test
    fun `two activities side by side count until both are gone`() {
        open(first)
        open(second)
        assertEquals(NONE, activities.stopped(second, false))
        assertEquals(BACKGROUND, activities.stopped(first, false))
    }

    @Test
    fun `a rotation is not leaving`() {
        open(first)
        assertEquals(NONE, activities.stopped(first, true))
        assertTrue(activities.onScreen)
        assertEquals(NONE, activities.destroyed(true))
        assertEquals(listOf(NONE, NONE), open(second))
        assertEquals(BACKGROUND, activities.stopped(second, false))
    }

    @Test
    fun `an activity that finishes while it is made again leaves nothing behind`() {
        open(first)
        activities.stopped(first, true)
        activities.destroyed(true)
        assertEquals(BACKGROUND, activities.destroyed(false))
        assertFalse(activities.onScreen)
        assertEquals(listOf(FOREGROUND, NONE), open(second))
    }

    @Test
    fun `an activity that was started before anybody listened`() {
        assertEquals("its pause gives it away", FOREGROUND, activities.shown(first))
        assertEquals(BACKGROUND, activities.stopped(first, false))
    }

    @Test
    fun `the stop of an activity nobody saw is still leaving`() {
        assertEquals(BACKGROUND, activities.stopped(first, false))
        assertFalse(activities.onScreen)
    }

    @Test
    fun `an assumed activity counts until it shows itself`() {
        assertEquals(FOREGROUND, activities.assumeShown())
        assertEquals(NONE, activities.assumeShown())
        assertEquals("the pause of the one that was meant", NONE, activities.shown(first))
        assertEquals(BACKGROUND, activities.stopped(first, false))
    }

    @Test
    fun `an assumed activity can stop without a pause anybody saw`() {
        activities.assumeShown()
        assertEquals(BACKGROUND, activities.stopped(first, false))
        assertFalse(activities.onScreen)
    }

    @Test
    fun `nothing is assumed next to an activity that is known`() {
        open(first)
        assertEquals(NONE, activities.assumeShown())
        assertEquals(BACKGROUND, activities.stopped(first, false))
    }

    @Test
    fun `an assumed activity can rotate`() {
        activities.assumeShown()
        activities.shown(first)
        assertEquals(NONE, activities.stopped(first, true))
        assertEquals(NONE, activities.destroyed(true))
        assertEquals(listOf(NONE, NONE), open(second))
        assertEquals(BACKGROUND, activities.stopped(second, false))
    }
}
