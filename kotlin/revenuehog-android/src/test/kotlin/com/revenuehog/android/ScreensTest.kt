package com.revenuehog.android

import com.revenuehog.android.capture.OwnApp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ScreensTest {
    private val seen = mutableListOf<String>()
    private val screens = Screens { seen.add(it) }

    /** Opens an activity and leaves the one before, in Android's order. */
    private fun open(activity: Int, className: String?, onCreate: () -> Unit = {}) {
        front?.let { screens.paused(it.first, it.second) }
        screens.created(activity, className)
        onCreate()
        screens.resumed(activity, className)
        front = activity to className
    }

    /** The person closes the activity in front and is back in [activity]. */
    private fun back(activity: Int, className: String?) {
        front?.let { screens.paused(it.first, it.second) }
        screens.resumed(activity, className)
        front?.let { screens.destroyed(it.first) }
        front = activity to className
    }

    private var front: Pair<Int, String?>? = null

    /** What is shown by [work] and the half second after it. */
    private fun shown(work: () -> Unit): List<String> {
        seen.clear()
        work()
        front?.let { screens.settle(it.first) }
        return seen.toList()
    }

    // ── activities by their class ───────────────────────────────────────────

    @Test
    fun `an activity counts by its class once the app had time to name it`() {
        open(1, "MainActivity")
        assertEquals(emptyList<String>(), seen)
        screens.settle(1)
        screens.settle(1)
        assertEquals(listOf("MainActivity"), seen)
    }

    @Test
    fun `there and back again`() {
        assertEquals(listOf("MainActivity"), shown { open(1, "MainActivity") })
        assertEquals(listOf("DetailActivity"), shown { open(2, "DetailActivity") })
        assertEquals(listOf("MainActivity"), shown { back(1, "MainActivity") })
    }

    @Test
    fun `someone quick still saw every screen`() {
        assertEquals(
            listOf("MainActivity", "ListActivity", "DetailActivity"),
            shown {
                open(1, "MainActivity")
                open(2, "ListActivity")
                open(3, "DetailActivity")
            },
        )
    }

    @Test
    fun `a timer of the activity before does not hurry the next`() {
        open(1, "MainActivity")
        open(2, "PaywallActivity")
        seen.clear()
        screens.settle(1)
        assertEquals(emptyList<String>(), seen)
        assertEquals(listOf("Paywall"), shown { screens.named("Paywall") })
    }

    @Test
    fun `an activity of a library is no screen, and the one behind it comes back`() {
        assertEquals(listOf("MainActivity"), shown { open(1, "MainActivity") })
        assertEquals(emptyList<String>(), shown { open(2, null) })
        assertEquals(listOf("MainActivity"), shown { back(1, "MainActivity") })
    }

    // ── names from the app ──────────────────────────────────────────────────

    @Test
    fun `a name from the app wins over the class, before and after`() {
        assertEquals(listOf("Home"), shown { open(1, "MainActivity") { screens.named("Home") } }.distinct())
        assertEquals(listOf("Paywall"), shown { open(2, "PaywallActivity"); screens.named("Paywall") })
        assertEquals("it keeps the name", listOf("Home"), shown { back(1, "MainActivity") })
    }

    @Test
    fun `one activity with many screens`() {
        assertEquals(
            listOf("home", "list", "detail"),
            shown {
                open(1, "MainActivity")
                screens.named("home")
                screens.named("list")
                screens.named("detail")
            },
        )
        screens.paused(1, "MainActivity")
        assertEquals("back from the background", listOf("detail"), shown { screens.resumed(1, "MainActivity") })
    }

    @Test
    fun `an activity the app names never counts by its class again`() {
        open(1, "MainActivity")
        screens.named("home")
        assertEquals("rotated, and named again late", emptyList<String>(), shown { open(2, "MainActivity") })
        assertEquals(listOf("home"), shown { screens.named("home") })
        assertEquals("other classes still do", listOf("AboutActivity"), shown { open(3, "AboutActivity") })
    }

    @Test
    fun `a name given while a question is in front is for the activity behind it`() {
        open(1, "MainActivity")
        screens.paused(1, "MainActivity")
        assertEquals("the class does not count", listOf("home"), shown { screens.named("home") })
        assertEquals(listOf("home"), shown { screens.resumed(1, "MainActivity") })
    }

    @Test
    fun `a name given behind an activity of a library is for the one that comes back`() {
        open(1, "MainActivity") { screens.named("cart") }
        open(2, null)
        assertEquals(listOf("thanks"), shown { screens.named("thanks") })
        assertEquals(listOf("thanks"), shown { back(1, "MainActivity") })
    }

    @Test
    fun `a name given before Android knows the activity`() {
        screens.named("Home")
        assertEquals(listOf("Home"), shown { open(1, "MainActivity") }.distinct())
        screens.paused(1, "MainActivity")
        front = null
        screens.named("Paywall")
        assertEquals(listOf("Paywall"), shown { open(2, "PaywallActivity") })
        assertEquals(listOf("Home"), shown { back(1, "MainActivity") })
    }

    @Test
    fun `activities the SDK takes for a library's can still be named`() {
        assertEquals(listOf("one"), shown { open(1, null); screens.named("one") })
        assertEquals("back from the background", listOf("one"), shown { screens.paused(1, null); screens.resumed(1, null) })
        assertEquals(listOf("two"), shown { open(2, null) { screens.named("two") } }.distinct())
        assertEquals(listOf("one"), shown { back(1, null) })
    }

    // ── late, and off ───────────────────────────────────────────────────────

    @Test
    fun `an activity that was in front before anybody listened counts when it is paused`() {
        screens.paused(1, "MainActivity")
        assertEquals(emptyList<String>(), seen)
        screens.settle()
        assertEquals(listOf("MainActivity"), seen)
    }

    @Test
    fun `after a pause of the watching nothing old is left`() {
        open(1, "MainActivity")
        screens.named("home")
        open(2, "AboutActivity")
        screens.forget()
        front = null
        assertEquals("nothing waits any more", emptyList<String>(), shown { screens.settle(2) })
        assertEquals(listOf("AboutActivity"), shown { open(2, "AboutActivity") })
        assertEquals("still named by the app", emptyList<String>(), shown { open(3, "MainActivity") })
    }

    @Test
    fun `a screen goes by the last part of the class, if it is one of the app's own`() {
        val app = OwnApp("com.acme.notes")
        assertEquals("PaywallActivity", app.screenName("com.acme.notes.billing.PaywallActivity"))
        assertEquals("Inner", app.screenName("com.acme.notes.MainActivity\$Inner"))
        assertNull(app.screenName("com.android.billingclient.api.ProxyBillingActivity"))
    }
}
