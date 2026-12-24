package com.revenuehog.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionsTest {
    private val store = MemoryStore()

    // 2026-12-11 12:00:00 UTC
    private var wall = 1_796_990_400_000L
    private var tick = 5_000_000L
    private var keys = 0
    private var sessions = process()

    private fun process() = Sessions(store, { wall }, { "key${++keys}" })

    private fun pass(ms: Long) {
        wall += ms
        tick += ms
    }

    private fun appear(user: String? = "u") = sessions.appeared(user, wall, tick)
    private fun leave() = sessions.left(tick)
    private fun visit(ms: Long, user: String? = "u") {
        appear(user)
        pass(ms)
        leave()
    }

    /** What waits to be sent, as "user day key sessions/cold/seconds". */
    private fun pending() = sessions.pending().map { "${it.appUserId} ${it.day.takeLast(5)} ${it.key} ${it.numbers}" }

    // ── counting ────────────────────────────────────────────────────────────

    @Test
    fun `a session counts when it starts and its time when it ends`() {
        appear()
        assertEquals(listOf("u 12-11 key1 1/1/0"), pending())
        pass(42_700)
        leave()
        assertEquals(listOf("u 12-11 key1 1/1/42"), pending())
    }

    @Test
    fun `coming back within 30 seconds goes on with the session`() {
        visit(10_000)
        pass(30_000)
        visit(5_000)
        assertEquals(listOf("u 12-11 key1 1/1/15"), pending())
        pass(30_001)
        visit(1_000)
        assertEquals("one more, and not cold", listOf("u 12-11 key1 2/1/16"), pending())
    }

    @Test
    fun `parts of a second add up`() {
        repeat(3) {
            visit(600)
            pass(1_000)
        }
        assertEquals(listOf("u 12-11 key1 1/1/1"), pending())
    }

    @Test
    fun `a new process is a new session and a cold one`() {
        visit(10_000)
        sessions = process()
        pass(2_000)
        visit(3_000)
        assertEquals(listOf("u 12-11 key1 2/2/13"), pending())
    }

    @Test
    fun `a crash keeps the session and loses its time`() {
        appear()
        pass(60_000)
        sessions = process()
        assertEquals(listOf("u 12-11 key1 1/1/0"), pending())
    }

    @Test
    fun `hearing twice that the app is on screen counts once`() {
        appear()
        pass(4_000)
        appear()
        pass(4_000)
        leave()
        leave()
        assertEquals(listOf("u 12-11 key1 1/1/8"), pending())
    }

    @Test
    fun `leaving an app that never appeared does nothing`() {
        leave()
        assertTrue(pending().isEmpty())
        appear()
        assertEquals("still the first of the process", listOf("u 12-11 key1 1/1/0"), pending())
    }

    // ── days ────────────────────────────────────────────────────────────────

    @Test
    fun `a session across midnight stays with the day it started`() {
        pass(12 * 3_600_000L - 10_000)
        visit(60_000)
        assertEquals(listOf("u 12-11 key1 1/1/60"), pending())
        pass(20_000)
        visit(5_000)
        assertEquals("also after a short break", listOf("u 12-11 key1 1/1/65"), pending())
        pass(31_000)
        visit(7_000)
        assertEquals(listOf("u 12-11 key1 1/1/65", "u 12-12 key2 1/0/7"), pending())
    }

    @Test
    fun `records are dropped after seven days`() {
        visit(1_000)
        pass(7 * 86_400_000L)
        assertEquals(listOf("u 12-11 key1 1/1/1"), pending())
        pass(12 * 3_600_000L)
        assertTrue(pending().isEmpty())
        appear()
        assertEquals("and gone from the disk", listOf("u 12-19 key2 1/0/0"), pending())
        assertTrue("key1" !in store.get("rh_sessions")!!)
    }

    @Test
    fun `a day from a wrong clock is dropped`() {
        wall += 400 * 86_400_000L
        visit(1_000)
        wall -= 400 * 86_400_000L
        assertTrue(pending().isEmpty())
    }

    @Test
    fun `the newest fourteen records are kept`() {
        repeat(20) { i ->
            sessions.switchedUser("user$i", wall, tick)
            visit(1_000, "user$i")
            pass(60_000)
        }
        assertEquals((6..19).map { "user$it" }, sessions.pending().map { it.appUserId })
    }

    @Test
    fun `numbers stay inside what the server takes`() {
        visit(3 * 86_400_000L)
        assertEquals(86_400L, sessions.pending().single().seconds)
        sessions.forget()
        repeat(1_002) {
            pass(31_000)
            visit(0)
        }
        assertEquals(listOf(1_000), sessions.pending().map { it.sessions })
    }

    @Test
    fun `time never runs backwards`() {
        appear()
        pass(5_000)
        sessions.refresh("u", wall, tick)
        sessions.left(tick - 3_000)
        assertEquals(listOf("u 12-11 key1 1/1/5"), pending())
    }

    // ── who ─────────────────────────────────────────────────────────────────

    @Test
    fun `a login moves the records and keeps their keys`() {
        visit(1_000, "anon")
        pass(86_400_000L)
        appear("anon")
        pass(2_000)
        sessions.loggedIn("anon", "u")
        pass(3_000)
        leave()
        assertEquals(listOf("u 12-11 key1 1/1/1", "u 12-12 key2 1/0/5"), pending())
    }

    @Test
    fun `another user gets a record of their own that starts with the session under way`() {
        appear("a")
        pass(10_000)
        sessions.switchedUser("b", wall, tick)
        assertEquals(listOf("a 12-11 key1 1/1/10", "b 12-11 key2 1/1/0"), pending())
        pass(5_000)
        leave()
        assertEquals(listOf("a 12-11 key1 1/1/10", "b 12-11 key2 1/1/5"), pending())
    }

    @Test
    fun `the first user coming back the same day gets a new key`() {
        visit(1_000, "a")
        sessions.switchedUser("b", wall, tick)
        assertEquals("nobody looks at the app", listOf("a 12-11 key1 1/1/1"), pending())
        sessions.switchedUser("a", wall, tick)
        pass(60_000)
        visit(2_000, "a")
        assertEquals(listOf("a 12-11 key1 1/1/1", "a 12-11 key2 1/0/2"), pending())
    }

    @Test
    fun `a change of user during a short break counts for the new one on return`() {
        visit(1_000, "a")
        sessions.switchedUser("b", wall, tick)
        pass(10_000)
        visit(2_000, "b")
        assertEquals(listOf("a 12-11 key1 1/1/1", "b 12-11 key2 1/1/2"), pending())
    }

    @Test
    fun `a login leaves the records of others alone`() {
        visit(1_000, "a")
        sessions.switchedUser("anon", wall, tick)
        pass(60_000)
        appear("anon")
        sessions.loggedIn("anon", "b")
        assertEquals(listOf("a 12-11 key1 1/1/1", "b 12-11 key2 1/0/0"), pending())
    }

    // ── switches ────────────────────────────────────────────────────────────

    @Test
    fun `nothing is recorded without a user to record for`() {
        visit(5_000, null)
        assertTrue(pending().isEmpty())
        assertNull(store.get("rh_sessions"))
    }

    @Test
    fun `switched on in the middle of a session counts it from there`() {
        appear(null)
        pass(60_000)
        sessions.refresh("u", wall, tick)
        pass(3_000)
        leave()
        assertEquals("the first of its process still", listOf("u 12-11 key1 1/1/3"), pending())
    }

    @Test
    fun `switched on in the background waits for the next visit`() {
        visit(5_000, null)
        sessions.refresh("u", wall, tick)
        assertTrue(pending().isEmpty())
        pass(5_000)
        visit(2_000)
        assertEquals(listOf("u 12-11 key1 1/1/2"), pending())
    }

    @Test
    fun `forgetting throws the totals away and starts a new key`() {
        visit(5_000)
        pass(60_000)
        appear()
        pass(2_000)
        sessions.forget()
        assertTrue(pending().isEmpty())
        pass(2_000)
        leave()
        assertTrue("time after that is not recorded", pending().isEmpty())
        pass(60_000)
        visit(1_000)
        assertEquals(listOf("u 12-11 key2 1/0/1"), pending())
    }

    @Test
    fun `a pause from the server stops the clock and counts nothing twice`() {
        appear()
        pass(5_000)
        sessions.refresh(null, wall, tick)
        pass(100_000)
        sessions.refresh("u", wall, tick)
        pass(5_000)
        leave()
        assertEquals(listOf("u 12-11 key1 1/1/10"), pending())
    }

    // ── sending ─────────────────────────────────────────────────────────────

    @Test
    fun `totals wait until the server has their latest numbers`() {
        appear()
        val first = sessions.pending()
        pass(5_000)
        leave()
        sessions.accepted(first)
        assertEquals("they grew in the meantime", listOf("u 12-11 key1 1/1/5"), pending())
        sessions.accepted(sessions.pending())
        assertTrue(pending().isEmpty())
        pass(1_000)
        visit(400)
        assertTrue("less than a whole second more", pending().isEmpty())
        pass(1_000)
        visit(700)
        assertEquals("the same key goes on", listOf("u 12-11 key1 1/1/6"), pending())
    }

    @Test
    fun `the next process knows what the server has`() {
        visit(5_000)
        sessions.accepted(sessions.pending())
        sessions = process()
        assertTrue(pending().isEmpty())
        appear()
        assertEquals(listOf("u 12-11 key1 2/2/5"), pending())
    }

    @Test
    fun `a record that will not grow any more goes once the server has it`() {
        visit(5_000)
        pass(86_400_000L)
        appear()
        assertEquals(listOf("u 12-11 key1 1/1/5", "u 12-12 key2 1/0/0"), pending())
        sessions.accepted(sessions.pending())
        assertTrue("key1" !in store.get("rh_sessions")!!)
        assertTrue("the open one stays", "key2" in store.get("rh_sessions")!!)
        sessions.accepted(listOf(SessionTotals("u", "2026-12-11", "key1", 1, 1, 5)))
        assertTrue(pending().isEmpty())
    }

    @Test
    fun `an unreadable store counts as empty`() {
        for (text in listOf("", "{", "[]", "null", """{"records":[{"day":"2026-12-11"}]}""", """{"records":[7]}""")) {
            store.put("rh_sessions", text)
            assertTrue(text, pending().isEmpty())
        }
        appear()
        assertEquals(listOf("u 12-11 key1 1/1/0"), pending())
    }

    @Test
    fun `keys are 16 random hex characters`() {
        val seen = List(200) { Sessions.randomKey() }
        for (key in seen) assertTrue(key, Regex("[0-9a-f]{16}").matches(key))
        assertEquals(200, seen.toSet().size)
    }

    @Test
    fun `the wire format`() {
        val json = SessionTotals("user_42", "2026-12-24", "9f2c61ab04d7e35b", 3, 1, 812).toJson()
        assertEquals(setOf("appUserId", "day", "key", "sessions", "cold", "seconds"), json.keySet())
        assertEquals("user_42", json.getString("appUserId"))
        assertEquals("2026-12-24", json.getString("day"))
        assertEquals("9f2c61ab04d7e35b", json.getString("key"))
        assertEquals(listOf(3, 1, 812), listOf("sessions", "cold", "seconds").map { json.getInt(it) })
    }
}
