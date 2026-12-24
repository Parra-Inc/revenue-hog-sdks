package com.revenuehog.android.capture

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ReviewPromptTest {
    private val library = "com.google.android.play.core.common.PlayCoreDialogWrapperActivity"
    private var clock = 50_000L
    private var timer: (() -> Unit)? = null
    private val seen = mutableListOf<String>()
    private val finishing = mutableSetOf<Any>()

    private val prompt = ReviewPrompt(
        elapsed = { clock },
        later = { delay, task ->
            assertEquals(10_000L, delay)
            timer = task
            val cancel = { timer = null }
            cancel
        },
        isFinishing = { it in finishing },
        report = { name, properties -> seen.add(name.removePrefix("rh_review_prompt_") + properties.values.joinToString("") { " $it" }) },
    )

    /** Finished by the person or the library, then destroyed. */
    private fun finished(activity: Any) {
        finishing.add(activity)
        prompt.destroyed(activity)
    }

    private fun tenSecondsLater() {
        clock += 10_000
        timer?.invoke()
    }

    @Test
    fun `shown and closed after a while`() {
        val dialog = Any()
        prompt.requested()
        clock += 700
        prompt.created(dialog, library)
        assertEquals(listOf("shown"), seen)
        assertEquals("the wait is over", null, timer)
        clock += 8_449
        finished(dialog)
        assertEquals(listOf("shown", "closed 8.4"), seen)
    }

    @Test
    fun `closed when the app is back in front, however late Android cleans up`() {
        val app = Any()
        val dialog = Any()
        prompt.requested()
        prompt.resumed(app)
        prompt.created(dialog, library)
        prompt.resumed(dialog)
        clock += 3_000
        prompt.resumed(app)
        assertEquals("in split screen the app can resume behind it", listOf("shown"), seen)
        clock += 1_000
        finishing.add(dialog)
        prompt.resumed(app)
        assertEquals(listOf("shown", "closed 4.0"), seen)
        clock += 10_000
        prompt.destroyed(dialog)
        assertEquals("once", listOf("shown", "closed 4.0"), seen)
    }

    @Test
    fun `nothing appears`() {
        prompt.requested()
        tenSecondsLater()
        assertEquals(listOf("not_shown"), seen)
        prompt.created(Any(), library)
        assertEquals("too late to belong to the request", listOf("not_shown"), seen)
        prompt.requested()
        tenSecondsLater()
        assertEquals("the next request counts again", listOf("not_shown", "not_shown"), seen)
    }

    @Test
    fun `without a request nothing is recorded`() {
        val update = Any()
        prompt.created(update, library)
        finished(update)
        assertTrue(seen.isEmpty())
    }

    @Test
    fun `an activity of the app is not the prompt`() {
        prompt.requested()
        prompt.created(Any(), "com.example.app.ReviewActivity")
        prompt.created(Any(), "com.google.android.play.corelike.Activity")
        assertTrue(seen.isEmpty())
        tenSecondsLater()
        assertEquals(listOf("not_shown"), seen)
    }

    @Test
    fun `a second request while one waits is ignored`() {
        prompt.requested()
        val first = timer
        clock += 4_000
        prompt.requested()
        assertTrue(first === timer)
        prompt.created(Any(), library)
        prompt.requested()
        assertEquals("and one while the prompt is up", null, timer)
        assertEquals(listOf("shown"), seen)
    }

    @Test
    fun `leaving the app while waiting records nothing`() {
        prompt.requested()
        prompt.background()
        assertEquals(null, timer)
        prompt.requested()
        assertEquals("a request from the background is no request", null, timer)
        prompt.foreground()
        prompt.created(Any(), library)
        assertTrue(seen.isEmpty())
        prompt.requested()
        tenSecondsLater()
        assertEquals(listOf("not_shown"), seen)
    }

    @Test
    fun `time in the background does not count`() {
        val dialog = Any()
        prompt.requested()
        prompt.created(dialog, library)
        clock += 2_000
        prompt.background()
        clock += 3_600_000
        prompt.foreground()
        clock += 1_500
        prompt.background()
        clock += 100_000
        finished(dialog)
        assertEquals(listOf("shown", "closed 3.5"), seen)
    }

    @Test
    fun `a rotation keeps the same prompt`() {
        val dialog = Any()
        val again = Any()
        prompt.requested()
        prompt.created(dialog, library)
        clock += 1_000
        prompt.destroyed(dialog)
        prompt.created(again, library)
        clock += 1_000
        finished(dialog)
        assertEquals("the old one has no say any more", listOf("shown"), seen)
        finished(again)
        assertEquals(listOf("shown", "closed 2.0"), seen)
    }

    @Test
    fun `a prompt the system dropped gives way to a new request`() {
        prompt.requested()
        prompt.created(Any(), library)
        val second = Any()
        prompt.destroyed(Any())
        assertEquals(listOf("shown"), seen)

        val lost = ReviewPromptTest()
        val dialog = Any()
        lost.prompt.requested()
        lost.prompt.created(dialog, library)
        lost.prompt.destroyed(dialog)
        lost.prompt.requested()
        lost.tenSecondsLater()
        lost.prompt.created(second, library)
        lost.finished(second)
        assertEquals("an app update later is not the old prompt", listOf("shown", "not_shown"), lost.seen)
    }

    @Test
    fun `seconds have one decimal and stop at ten minutes`() {
        assertEquals(0.0, ReviewPrompt.seconds(0), 0.0)
        assertEquals(0.0, ReviewPrompt.seconds(-5), 0.0)
        assertEquals(0.1, ReviewPrompt.seconds(50), 0.0)
        assertEquals(12.3, ReviewPrompt.seconds(12_345), 0.0)
        assertEquals(600.0, ReviewPrompt.seconds(599_960), 0.0)
        assertEquals(600.0, ReviewPrompt.seconds(86_400_000), 0.0)
        assertEquals("""{"seconds":8.4}""", org.json.JSONObject(mapOf("seconds" to ReviewPrompt.seconds(8_449))).toString())
    }

    @Test
    fun `stopping cancels the wait`() {
        prompt.requested()
        prompt.stopWaiting()
        assertEquals(null, timer)
        assertTrue(seen.isEmpty())
    }
}
