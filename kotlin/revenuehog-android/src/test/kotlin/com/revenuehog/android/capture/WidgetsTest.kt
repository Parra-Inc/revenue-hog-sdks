package com.revenuehog.android.capture

import org.junit.Assert.assertEquals
import org.junit.Test

class WidgetsTest {
    // ── when to look ────────────────────────────────────────────────────────

    private var clock = 50_000L
    private var due: Long? = null
    private var task: (() -> Unit)? = null
    private val looks = mutableListOf<Long>()

    private val widgets = WidgetLooks(
        elapsed = { clock },
        later = { delay, work ->
            due = clock + delay
            task = work
            val cancel = {
                due = null
                task = null
            }
            cancel
        },
        look = { looks.add(clock) },
    )

    private fun pass(ms: Long) {
        val end = clock + ms
        val at = due
        if (at != null && at <= end) {
            clock = at
            due = null
            task?.invoke()
        }
        clock = end
    }

    private fun looked(work: () -> Unit): List<Long> {
        looks.clear()
        val from = clock
        work()
        return looks.map { it - from }
    }

    @Test
    fun `at the start of a session, and once more after a minute in it`() {
        assertEquals(listOf(0L, 60_000L), looked { widgets.foreground(); pass(600_000) })
    }

    @Test
    fun `a session that goes on after a short break is not a new one`() {
        assertEquals(listOf(0L), looked { widgets.foreground(); pass(5_000); widgets.background() })
        pass(30_000)
        assertEquals("still a minute to go", listOf(60_000L), looked { widgets.foreground(); pass(600_000) })
        widgets.background()
        pass(30_000)
        assertEquals("both are done", emptyList<Long>(), looked { widgets.foreground(); pass(600_000) })
        widgets.background()
        pass(30_001)
        assertEquals(listOf(0L, 60_000L), looked { widgets.foreground(); pass(600_000) })
    }

    @Test
    fun `nobody looks while the app is away`() {
        widgets.foreground()
        pass(59_999)
        widgets.background()
        assertEquals(emptyList<Long>(), looked { pass(600_000) })
        widgets.foreground()
        widgets.stop()
        assertEquals("nor once it is switched off", emptyList<Long>(), looked { pass(600_000) })
    }

    // ── what to believe ─────────────────────────────────────────────────────

    private fun believed(memory: FakeMemory, vararg found: Int, install: String = "1000") =
        found.map { WidgetMemory(memory, install).update(it) }

    @Test
    fun `the first drop to nothing is not believed, the second is`() {
        val memory = FakeMemory()
        assertEquals(listOf(2, 2, 0, 0), believed(memory, 2, 0, 0, 0))
        assertEquals("a widget in between ends the doubt", listOf(1, 1, 3, 3, 0), believed(memory, 1, 0, 3, 0, 0))
    }

    @Test
    fun `fewer is believed at once, and so is none from the start`() {
        assertEquals(listOf(0, 0, 3, 1, 2), believed(FakeMemory(), 0, 0, 3, 1, 2))
    }

    @Test
    fun `nothing is written that is there already`() {
        val memory = FakeMemory()
        believed(memory, 2, 2, 2)
        assertEquals(1, memory.writes)
        believed(memory, 0, 2)
        assertEquals("the doubt, and its end", 3, memory.writes)
    }

    @Test
    fun `what another install knew counts for nothing`() {
        val memory = FakeMemory()
        believed(memory, 4)
        assertEquals("a new phone has no widgets yet", listOf(0), believed(memory, 0, install = "2000"))
    }

    @Test
    fun `a text nobody can read counts as nothing`() {
        for (text in listOf("", " ", "1000", "1000 ", "1000 x", "{}", "1000 0 0?")) {
            assertEquals(text, listOf(0, 1), believed(FakeMemory(text), 0, 1))
        }
    }
}
