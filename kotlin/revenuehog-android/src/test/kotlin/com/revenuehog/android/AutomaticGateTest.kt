package com.revenuehog.android

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class AutomaticGateTest {
    private val store = MemoryStore()

    // 2026-12-11 12:00:00 UTC
    private val noon = 1_796_990_400_000L
    private val all = AutomaticEvent.values().flatMap { it.names.asList() }

    /** What is on when an app chooses nothing. */
    private val names = AutomaticEvent.STANDARD.flatMap { it.names.asList() }

    private fun gate(options: Options = Options()) = AutomaticGate(options, store)
    private fun AutomaticGate.allowed() = all.filter { allows(it) }

    @Test
    fun `the standard groups are on unless someone says otherwise`() {
        assertEquals(
            listOf(
                "rh_review_prompt_shown", "rh_review_prompt_closed", "rh_review_prompt_not_shown", "rh_session",
                "rh_permission_answered", "rh_purchase_started", "rh_purchase_cancelled", "rh_purchase_failed",
                "rh_restore_finished", "rh_manage_subscription_opened", "rh_notification_opened",
                "rh_opened_from_link", "rh_sign_in_finished", "rh_widgets",
            ),
            gate().allowed(),
        )
        assertFalse("a name nobody knows", gate().allows("rh_screenshot_taken"))
    }

    @Test
    fun `four groups are off until the app asks for them`() {
        assertEquals(
            listOf(
                "rh_screens", "rh_launch_time", "rh_app_crashed", "rh_app_hung", "rh_app_out_of_memory",
                "rh_content_copied",
            ),
            all - names.toSet(),
        )
        val more = Options(automaticEvents = AutomaticEvent.STANDARD + AutomaticEvent.SCREENS)
        assertEquals(names + "rh_screens", gate(more).allowed())
        assertEquals(all, gate(Options(automaticEvents = AutomaticEvent.values().toSet())).allowed())
    }

    @Test
    fun `the server cannot switch on what the app did not ask for`() {
        val gate = gate()
        gate.serverSays(JSONArray("""["rh_screens"]"""))
        gate.serverSays(JSONArray("[]"))
        assertEquals(names, gate.allowed())
    }

    @Test
    fun `the standard groups cannot be changed by accident`() {
        try {
            @Suppress("UNCHECKED_CAST")
            (AutomaticEvent.STANDARD as MutableSet<AutomaticEvent>).clear()
            fail("an app could have emptied the default for good")
        } catch (_: UnsupportedOperationException) {
        }
    }

    @Test
    fun `the options leave groups out`() {
        assertTrue(gate(Options(enableAutomaticEvents = false)).allowed().isEmpty())
        assertTrue(gate(Options(automaticEvents = emptySet())).allowed().isEmpty())
        assertEquals(
            listOf("rh_session", "rh_permission_answered"),
            gate(Options(automaticEvents = setOf(AutomaticEvent.SESSIONS, AutomaticEvent.PERMISSIONS))).allowed(),
        )
    }

    @Test
    fun `the switch works at once and is remembered`() {
        val gate = gate()
        assertTrue(gate.enabled)
        gate.enabled = false
        assertTrue(gate.isKnownOff)
        assertTrue(gate.allowed().isEmpty())
        gate.rememberSwitch(false)

        val next = gate()
        assertFalse("nobody asked the store yet", next.isKnownOff)
        assertTrue(next.allowed().isEmpty())
        assertTrue(next.isKnownOff)
        next.enabled = true
        next.rememberSwitch(true)
        assertEquals(names, gate().allowed())
    }

    @Test
    fun `the switch cannot turn on what the options leave out`() {
        val gate = gate(Options(enableAutomaticEvents = false))
        gate.enabled = true
        assertTrue(gate.allowed().isEmpty())
    }

    @Test
    fun `the server switches off single names or everything, and back on`() {
        val gate = gate()
        assertTrue(gate.serverSays(JSONArray("""["rh_session","rh_shared","rh_purchase_failed"]""")))
        assertEquals(names - setOf("rh_session", "rh_purchase_failed"), gate.allowed())
        assertTrue("the app still has them on", gate.allowedByApp("rh_session"))

        assertFalse("no list says nothing", gate.serverSays(null))
        assertFalse("the same list again", gate.serverSays(JSONArray("""["rh_session","rh_shared","rh_purchase_failed"]""")))
        assertEquals("the next launch knows it", names - setOf("rh_session", "rh_purchase_failed"), gate().allowed())

        assertTrue(gate.serverSays(JSONArray("""["*"]""")))
        assertTrue(gate().allowed().isEmpty())
        assertTrue(gate.serverSays(JSONArray("[]")))
        assertEquals(names, gate.allowed())
        assertEquals(names, gate().allowed())
    }

    @Test
    fun `an unreadable store switches nothing off`() {
        store.put("rh_automatic_server_off", "{")
        store.put("rh_automatic_counts", "[")
        assertEquals(names, gate().allowed())
        assertTrue(gate().admit("rh_restore_finished", noon, 0))
    }

    @Test
    fun `fifty of one name per day`() {
        val gate = gate()
        repeat(49) { assertTrue(gate.admit("rh_restore_finished", noon, 0)) }
        assertTrue("the next process goes on counting", gate().admit("rh_restore_finished", noon, 0))
        assertFalse(gate().admit("rh_restore_finished", noon, 0))
        assertTrue("another name has its own fifty", gate().admit("rh_purchase_started", noon, 0))
        assertFalse(gate().admit("rh_restore_finished", noon + 43_199_999, 0))
        assertTrue("a new UTC day", gate().admit("rh_restore_finished", noon + 43_200_000, 0))
    }

    @Test
    fun `an event that is switched off does not use up the limit`() {
        val gate = gate()
        gate.serverSays(JSONArray("""["rh_restore_finished"]"""))
        repeat(60) { assertFalse(gate.admit("rh_restore_finished", noon, 0)) }
        gate.serverSays(JSONArray("[]"))
        assertTrue(gate.admit("rh_restore_finished", noon, 0))
    }

    @Test
    fun `opening the same thing twice within five seconds counts once`() {
        for (name in listOf("rh_manage_subscription_opened", "rh_notification_opened", "rh_opened_from_link")) {
            val gate = gate()
            val counted = listOf(100_000L, 100_300L, 104_999L, 105_000L, 109_000L, 110_000L)
                .filter { gate.admit(name, noon, it) }
            assertEquals(name, listOf(100_000L, 105_000L, 110_000L), counted)
        }
        val gate = gate()
        assertTrue(gate.admit("rh_restore_finished", noon, 200_000))
        assertTrue("other names have no such rule", gate.admit("rh_restore_finished", noon, 200_000))
    }

    @Test
    fun `a link right after a notification is what the notification opened`() {
        val gate = gate()
        assertTrue(gate.admit("rh_opened_from_link", noon, 100_000))
        assertTrue("a link says nothing about notifications", gate.admit("rh_notification_opened", noon, 101_000))
        assertFalse(gate.admit("rh_opened_from_link", noon, 105_999))
        assertTrue(gate.admit("rh_opened_from_link", noon, 106_000))
    }

    @Test
    fun `a notification that is not recorded hides no link`() {
        val gate = gate(Options(automaticEvents = setOf(AutomaticEvent.LINKS)))
        assertFalse(gate.admit("rh_notification_opened", noon, 100_000))
        assertTrue(gate.admit("rh_opened_from_link", noon, 100_000))
    }
}
