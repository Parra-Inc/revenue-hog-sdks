package com.revenuehog.android.capture

import com.revenuehog.android.capture.AutomaticCapture.Group
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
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
    private val began = 60_000L

    private fun start(type: Int, reason: Int, process: String? = name, asked: Long? = began - 40) =
        ProcessStart(process, type, reason, asked)

    private fun wasToShow(vararg starts: ProcessStart) = ProcessStart.wasToShow(starts.asList(), name, began)

    @Test
    fun `the icon, the recent apps, a link and a notification start an app to show it`() {
        assertEquals(listOf(6, 7, 11), (0..13).filter { wasToShow(start(ProcessStart.COLD, it)) == true })
    }

    @Test
    fun `later starts of the same process say nothing about the first`() {
        val later = began + 5_000
        assertEquals(false, wasToShow(start(3, 6, asked = later), start(2, 11, asked = later), start(1, 3)))
        assertEquals(true, wasToShow(start(3, 5, asked = later), start(1, 6)))
    }

    @Test
    fun `starts of earlier processes do not count, wherever they stand`() {
        val earlier = start(1, 3, asked = began - 20_000)
        val beforeTheRestartOfThePhone = start(1, 3, asked = began + 900_000)
        assertEquals(true, wasToShow(beforeTheRestartOfThePhone, start(1, 6), earlier))
        assertNull(wasToShow(beforeTheRestartOfThePhone, earlier))
        assertEquals(true, wasToShow(start(1, 6), start(1, 3, asked = began - 5_000)))
    }

    @Test
    fun `other processes of the app are left out, and without a record nobody knows`() {
        val other = start(1, 3, "$name:sync")
        assertEquals(true, wasToShow(other, start(1, 6)))
        assertNull(wasToShow(other, start(1, 6, process = null)))
        assertNull(wasToShow(start(1, 6, asked = null)))
        assertNull(wasToShow())
    }

    private fun lastOpen(vararg starts: ProcessStart) =
        ProcessStart.lastOpen(starts.asList(), name, began, now = began + 3_000)?.link

    private fun open(link: String, asked: Long, noted: Long = asked + 60, type: Int = ProcessStart.COLD, process: String = name) =
        ProcessStart(process, type, 11, asked, noted, link)

    @Test
    fun `who comes late asks for the last open of this process`() {
        val earlier = open("acme://yesterday", asked = began - 86_400_000)
        val first = open("acme://now", asked = began - 40)
        assertEquals("acme://now", lastOpen(first, earlier))
        assertEquals("a slow phone", "acme://now", lastOpen(open("acme://now", asked = began - 4_000, noted = began - 1), earlier))
        assertEquals("acme://again", lastOpen(open("acme://again", asked = began + 2_000, type = 3), first))
        val inTheBackground = start(ProcessStart.COLD, 3)
        assertEquals("acme://now", lastOpen(open("acme://now", asked = began + 2_000, type = 2), inTheBackground, earlier))
        assertNull(lastOpen(inTheBackground, earlier))
    }

    @Test
    fun `the last open of an earlier process is not one of this one`() {
        assertNull("it ended a moment ago", lastOpen(open("acme://before", asked = began - 4_463, noted = began - 4_341)))
        assertNull(lastOpen(open("acme://before", asked = began - 3_445, noted = began - 3_390, type = 2)))
        assertNull("from before the restart of the phone", lastOpen(open("acme://before", asked = began + 900_000)))
        assertNull(lastOpen(open("acme://web", asked = began - 40, process = "$name:web")))
    }
}
