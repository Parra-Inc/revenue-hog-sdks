package com.revenuehog.android.capture

import com.revenuehog.android.capture.AutomaticCapture.Group
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The small rules of the capture. The larger ones have tests of their own. */
class CaptureTest {
    // ── groups ──────────────────────────────────────────────────────────────

    @Test
    fun `a group is watched when one of its names is wanted`() {
        assertEquals(emptySet<Group>(), Group.of(emptyList()))
        assertEquals(setOf(Group.REVIEW_PROMPT), Group.of(listOf("rh_review_prompt_closed", "rh_session", "rh_screens")))
        assertEquals(setOf(Group.STABILITY, Group.COPIES), Group.of(listOf("rh_app_hung", "rh_content_copied")))
        assertEquals(
            setOf(Group.PERMISSIONS, Group.WIDGETS, Group.LAUNCH_TIME),
            Group.of(listOf("rh_permission_answered", "rh_widgets", "rh_launch_time")),
        )
    }

    @Test
    fun `each group remembers under a key of its own`() {
        assertEquals(
            listOf("rh_permission_statuses", "rh_widget_count", "rh_last_exit"),
            Group.values().mapNotNull { it.key },
        )
    }

    // ── copies ──────────────────────────────────────────────────────────────

    @Test
    fun `notices within a second are one copy`() {
        val notices = Copies.Notices()
        val counted = listOf(5_000L, 5_026L, 5_999L, 6_000L, 6_500L, 60_000L).filter { notices.isNew(it) }
        assertEquals(listOf(5_000L, 6_000L, 60_000L), counted)
    }

    // ── launches ────────────────────────────────────────────────────────────

    private val name = "com.example.app"
    private fun start(type: Int, reason: Int, process: String? = name) = ProcessStart(process, type, reason)

    @Test
    fun `the icon, the recent apps, a link and a notification start an app to show it`() {
        val shown = (0..13).filter { ProcessStart.wasToShow(listOf(start(ProcessStart.COLD, it)), name) == true }
        assertEquals(listOf(6, 7, 11), shown)
    }

    @Test
    fun `later starts of the same process say nothing about the first`() {
        assertFalse(ProcessStart.wasToShow(listOf(start(3, 6), start(2, 11), start(1, 3), start(1, 6)), name)!!)
        assertTrue(ProcessStart.wasToShow(listOf(start(3, 5), start(1, 6), start(1, 3)), name)!!)
    }

    @Test
    fun `other processes of the app are left out, and without a record nobody knows`() {
        val other = start(1, 3, "$name:sync")
        assertTrue(ProcessStart.wasToShow(listOf(other, start(1, 6)), name)!!)
        assertNull(ProcessStart.wasToShow(listOf(other, start(1, 6, process = null)), name))
        assertNull(ProcessStart.wasToShow(emptyList(), name))
    }
}
