package com.revenuehog.android.capture

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ExitsTest {
    // 2026-12-11 12:00:00 UTC
    private val noon = 1_796_990_400_000L
    private val day = 86_400_000L
    private val memory = FakeMemory()

    private fun exit(pid: Int, at: Long, reason: Int = Exit.CRASH, importance: Int = Exit.FOREGROUND) =
        Exit(pid, at, reason, importance)

    /** One launch: what the system remembers, newest first, and the version that runs now. */
    private fun launch(vararg exits: Exit, version: String? = "2.0", installedAt: Long = 0, now: Long = noon) =
        ExitMemory(memory, version, installedAt).update(exits.toList(), now)

    private fun names(vararg exits: Exit, now: Long = noon) = launch(*exits, now = now).map { it.name }

    // ── what went wrong ─────────────────────────────────────────────────────

    @Test
    fun `crashes, hangs and an end for memory in front are told, all else is not`() {
        val names = (0..20).associateWith { exit(1, 0, reason = it).event() }.filterValues { it != null }
        assertEquals(
            mapOf(
                3 to "rh_app_out_of_memory",
                4 to "rh_app_crashed",
                5 to "rh_app_crashed",
                6 to "rh_app_hung",
                17 to "rh_app_out_of_memory",
            ),
            names,
        )
    }

    @Test
    fun `an end for memory counts only while somebody saw the app`() {
        fun event(reason: Int, importance: Int, description: String? = null) =
            Exit(1, 0, reason, importance, description).event()
        assertEquals("rh_app_out_of_memory", event(Exit.LOW_MEMORY, Exit.VISIBLE))
        for (importance in listOf(125, 230, 300, 325, 400, 1000)) {
            assertEquals("$importance", null, event(Exit.LOW_MEMORY, importance))
            assertEquals("a crash is one anywhere", "rh_app_crashed", event(Exit.CRASH, importance))
        }
        assertEquals("rh_app_out_of_memory", event(Exit.OTHER, Exit.FOREGROUND, "MemoryLimiter:AnonSwap"))
        assertEquals("rh_app_out_of_memory", event(Exit.OTHER, Exit.FOREGROUND, "[KILL PID] MemoryLimiter:AnonSwap"))
        assertEquals(null, event(Exit.OTHER, 400, "MemoryLimiter:AnonSwap"))
        assertEquals(null, event(Exit.OTHER, Exit.FOREGROUND, "something else"))
    }

    @Test
    fun `a fault that the app survived is no crash, and does not hide how it really ended`() {
        launch()
        val survived = Exit(100, noon - 2_000, Exit.CRASH_NATIVE, Exit.FOREGROUND, "recoverable_crash")
        assertTrue(launch(survived).isEmpty())
        assertEquals(listOf("rh_app_hung"), names(exit(100, noon - 1_000, Exit.ANR), survived))
    }

    // ── what is new ─────────────────────────────────────────────────────────

    @Test
    fun `the first look only remembers`() {
        val old = exit(100, noon - 5_000)
        assertTrue(launch(old).isEmpty())
        assertEquals("${noon - 5_000} 100 2.0", memory.text)
        assertTrue("nothing new", launch(old).isEmpty())
        assertEquals("and nothing is written then", 1, memory.writes)
        assertEquals(
            listOf(Failure("rh_app_hung", "2.0", noon - 1_000)),
            launch(exit(101, noon - 1_000, Exit.ANR), old),
        )
        assertTrue(launch(exit(101, noon - 1_000, Exit.ANR), old).isEmpty())
    }

    @Test
    fun `the first look counts as one when there was nothing to see`() {
        assertTrue(launch().isEmpty())
        assertEquals(listOf("rh_app_crashed"), names(exit(100, noon - 1_000)))
    }

    @Test
    fun `what happened in between is told in its order`() {
        launch()
        assertEquals(
            listOf(noon - 30 to "rh_app_crashed", noon - 20 to "rh_app_hung", noon - 10 to "rh_app_crashed"),
            launch(
                exit(104, noon - 10), exit(103, noon - 15, reason = 10), exit(102, noon - 20, Exit.ANR), exit(101, noon - 30),
            ).map { it.at to it.name },
        )
    }

    @Test
    fun `an end that needs no word still moves the memory on`() {
        launch()
        assertTrue(launch(exit(101, noon - 10, reason = 10)).isEmpty())
        assertEquals("${noon - 10} 101 2.0", memory.text)
    }

    @Test
    fun `one crash the system tells twice counts once`() {
        launch()
        assertEquals("in one look", listOf("rh_app_crashed"), names(exit(101, noon - 90), exit(101, noon - 500)))
        assertEquals(
            "in two: the dialog was closed later",
            emptyList<String>(),
            names(exit(101, noon - 80), exit(101, noon - 90), exit(101, noon - 500)),
        )
        assertEquals("another process", listOf("rh_app_crashed"), names(exit(102, noon - 70), exit(101, noon - 80)))
        assertEquals(
            "also when another one ended in between",
            emptyList<String>(),
            names(exit(101, noon - 60), exit(102, noon - 70), exit(101, noon - 80)),
        )
    }

    @Test
    fun `a clock that was set ahead for a while hides nothing later`() {
        launch(now = noon)
        val ahead = exit(101, noon + 90 * day)
        assertTrue("nobody knows when that was", launch(ahead, now = noon + 1_000).isEmpty())
        assertEquals(listOf("rh_app_crashed"), names(exit(102, noon + 5_000), ahead, now = noon + 6_000))
        memory.text = "${noon + 90 * day} 101 2.0"
        assertTrue("a first look", launch(exit(103, noon + 7_000), ahead, now = noon + 8_000).isEmpty())
        assertEquals(listOf("rh_app_hung"), names(exit(104, noon + 9_000, Exit.ANR), ahead, now = noon + 10_000))
    }

    @Test
    fun `a week later nobody has to know`() {
        launch()
        assertEquals(
            listOf(noon - 7 * day),
            launch(exit(102, noon - 7 * day), exit(101, noon - 7 * day - 1)).map { it.at },
        )
    }

    @Test
    fun `a text nobody can read is a first look`() {
        for (text in listOf("", " ", "{}", "12", "x 1 2.0", "12 1")) {
            memory.text = text
            assertTrue(text, launch(exit(100, noon - 1_000)).isEmpty())
            assertEquals("${noon - 1_000} 100 2.0", memory.text)
        }
    }

    // ── the version ─────────────────────────────────────────────────────────

    @Test
    fun `a crash belongs to the version that ran, also after an update`() {
        launch(version = "1.9 (beta 2)")
        assertEquals(
            listOf("1.9 (beta 2)", "2.0"),
            launch(exit(102, noon - 10), exit(101, noon - 500), version = "2.0", installedAt = noon - 100).map { it.version },
        )
        assertEquals("a new version alone is remembered", "${noon - 10} 102 2.1", memory.also { launch(version = "2.1") }.text)
    }

    @Test
    fun `an app without a version has none in its events`() {
        launch(version = null)
        assertEquals(listOf(null), launch(exit(101, noon - 10), version = null).map { it.version })
        assertEquals(listOf(null), launch(exit(102, noon - 5), version = " ").map { it.version })
        assertEquals(listOf("v".repeat(40)), launch(exit(103, noon - 1), version = "v".repeat(60)).map { it.version })
    }
}
