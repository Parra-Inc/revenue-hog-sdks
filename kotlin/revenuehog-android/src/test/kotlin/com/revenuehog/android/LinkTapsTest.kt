package com.revenuehog.android

import com.revenuehog.android.capture.OwnApp
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/** Taps on the app's own short links, which the server only hears of from the app. */
class LinkTapsTest {
    /** Knows the app's link domains and takes taps, or is out of reach. */
    private class LinkServer : Transport {
        val requests = mutableListOf<Recorded>()
        var domains = listOf("go.example.com")
        var isReachable = true
        val questions get() = requests.filter { it.url.startsWith("https://example.test" + Payloads.LINK_DOMAINS_PATH + "?") }
        val taps get() = requests.filter { it.url.endsWith(Payloads.LINK_TAP_PATH) }.map { it.json }

        override fun post(url: String, body: String, headers: Map<String, String>): Int = answer(Recorded(url, body, headers))

        override fun get(url: String, headers: Map<String, String>): TransportResponse {
            val status = answer(Recorded(url, "", headers))
            return TransportResponse(status, JSONObject().put("domains", JSONArray(domains)).toString())
        }

        private fun answer(request: Recorded): Int {
            check(requests.size < 1_000) { "requests without an end" }
            requests.add(request)
            if (!isReachable) throw IOException("network down")
            return 200
        }
    }

    private val server = LinkServer()
    private val store = MemoryStore()
    private var clock = 1_798_192_800_000L // 2026-12-25T10:00:00Z

    private fun client(
        groups: Set<AutomaticEvent> = AutomaticEvent.STANDARD,
        app: OwnApp = OwnApp("com.example.app"),
        debuggable: Boolean = false,
    ) = TestSupport.makeClient(
        server, store, now = { clock }, automaticEvents = groups, app = app,
        device = DeviceInfo(
            bundleId = "com.example.app",
            deviceModel = "Pixel 8",
            debuggable = debuggable,
            installSource = "com.android.vending",
        ),
    )

    private val waiting get() = RequestQueue(store).load().map { it.path }

    // ── what is sent ────────────────────────────────────────────────────────

    @Test
    fun `a tap on an own short link reaches the server without the user`() {
        client().run {
            identify("user_42")
            openedFromLink("https://GO.example.com/spring?rh_cid=01JFZ0000000000000000000AB&utm_source=mail", cold = true)
            flush()
        }
        val tap = server.taps.single()
        assertEquals("go.example.com", tap.getString("host"))
        assertEquals("spring", tap.getString("key"))
        assertEquals("01JFZ0000000000000000000AB", tap.getString("clickId"))
        assertEquals("2026-12-25T10:00:00.000Z", tap.getString("openedAt"))
        assertTrue(Regex("[a-z0-9-]{36}").matches(tap.getString("id")))
        assertEquals(
            setOf("bundleId", "platform", "host", "key", "id", "openedAt", "clickId", "installSource", "deviceModel"),
            tap.keySet(),
        )
        assertEquals("bundleId=com.example.app&platform=android", server.questions.single().url.substringAfter('?'))

        // The event is what it was before.
        val batch = server.requests.single { it.url.endsWith(Payloads.EVENTS_PATH) }
        val event = batch.json.getJSONArray("events").getJSONObject(0)
        assertEquals(setOf("cold", "kind", "source"), event.getJSONObject("properties").keySet())
        assertFalse("spring" in batch.body)
    }

    @Test
    fun `a debug build says that it is one`() {
        client(debuggable = true).openedFromLink("https://go.example.com/spring", cold = false)
        assertEquals("Sandbox", server.taps.single().getString("environment"))
    }

    @Test
    fun `the key of any other link stays on the phone`() {
        client().run {
            for (address in listOf(
                "https://www.example.com/invite",
                "https://example.com/spring",
                "https://go.example.com/a/secret",
                "myapp://go.example.com/scheme",
            )) {
                openedFromLink(address, cold = false)
                clock += 60_000
            }
            // The way back from a payment, which a library's activity gets.
            openedFromLink("https://go.example.com/library", cold = false, activity = "com.stripe.android.StripeBrowserLauncherActivity")
            flush()
        }
        client(app = OwnApp("com.example.browser", opensEveryPage = { true })).run {
            openedFromLink("https://go.example.com/visited", cold = false)
            flush()
        }
        assertEquals(emptyList<JSONObject>(), server.taps)
        for (word in listOf("invite", "spring", "secret", "scheme", "library", "visited")) {
            assertFalse(word, server.requests.any { word in it.url || word in it.body })
        }
    }

    @Test
    fun `one tap that is told twice is one`() {
        val client = client()
        client.openedFromLink("https://go.example.com/spring", cold = true)
        clock += 1_000
        client.openedFromLink("https://go.example.com/spring", cold = false)
        assertEquals(1, server.taps.size)
        clock += 60_000
        client.openedFromLink("https://go.example.com/spring", cold = false)
        assertEquals(2, server.taps.map { it.getString("id") }.toSet().size)
    }

    // ── the list of domains ─────────────────────────────────────────────────

    @Test
    fun `the list is asked for once a day and only for what can be a short link`() {
        client().run {
            openedFromLink("https://www.example.com/recipes/42", cold = false)
            clock += 60_000
            openedFromLink("myapp://spring", cold = false)
            assertEquals(0, server.questions.size)
            clock += 60_000
            openedFromLink("https://www.example.com/spring", cold = false)
            assertEquals(1, server.questions.size)
        }
        server.domains = listOf("go.example.com", "www.example.com")
        client().run {
            clock += 86_300_000
            openedFromLink("https://www.example.com/spring", cold = false)
            assertEquals(1, server.questions.size)
            assertEquals(0, server.taps.size)
            clock += 100_000
            openedFromLink("https://www.example.com/spring", cold = false)
            assertEquals(2, server.questions.size)
            assertEquals(1, server.taps.size)
        }
    }

    @Test
    fun `without an answer the last list counts`() {
        val client = client()
        server.isReachable = false
        client.openedFromLink("https://go.example.com/first", cold = true)
        assertEquals(emptyList<String>(), waiting)
        server.isReachable = true
        clock += 60_000
        client.openedFromLink("https://go.example.com/second", cold = false)
        server.isReachable = false
        clock += 172_800_000
        client.openedFromLink("https://go.example.com/third", cold = false)
        server.isReachable = true
        client.flush()
        val keys = server.taps.map { it.getString("key") }
        assertEquals("third", keys.last())
        assertFalse("first" in keys)
    }

    // ── offline and switched off ────────────────────────────────────────────

    @Test
    fun `a tap waits for the network and keeps its id`() {
        client().run {
            openedFromLink("https://go.example.com/spring", cold = true)
            server.isReachable = false
            clock += 60_000
            openedFromLink("https://go.example.com/summer", cold = false)
        }
        val id = server.taps.last().getString("id")
        assertEquals(listOf(Payloads.LINK_TAP_PATH), waiting)

        server.isReachable = true
        clock += 3_600_000
        client().flush()
        assertEquals(id, server.taps.last().getString("id"))
        assertEquals("2026-12-25T10:01:00.000Z", server.taps.last().getString("openedAt"))
        assertEquals(emptyList<String>(), waiting)
    }

    @Test
    fun `switched off nothing is asked or sent and what waits is forgotten`() {
        val client = client()
        client.openedFromLink("https://go.example.com/spring", cold = true)
        server.isReachable = false
        clock += 60_000
        client.openedFromLink("https://go.example.com/summer", cold = false)
        client.attributePurchase("token", "pro")
        assertEquals(listOf(Payloads.LINK_TAP_PATH, Payloads.ATTRIBUTE_PATH), waiting)

        client.setAutomaticEventsEnabled(false)
        assertEquals(listOf(Payloads.ATTRIBUTE_PATH), waiting)
        server.isReachable = true
        val before = server.requests.size
        clock += 172_800_000
        client.openedFromLink("https://go.example.com/autumn", cold = false)
        assertEquals(before, server.requests.size)
    }

    @Test
    fun `an app that leaves links out never asks, and forgets the taps of its last version`() {
        client().run {
            openedFromLink("https://go.example.com/spring", cold = true)
            server.isReachable = false
            clock += 60_000
            openedFromLink("https://go.example.com/summer", cold = false)
        }
        server.isReachable = true
        val before = server.requests.size
        client(groups = AutomaticEvent.STANDARD - AutomaticEvent.LINKS).run {
            openedFromLink("https://go.example.com/spring", cold = true)
            flush()
        }
        assertEquals(before, server.requests.size)
        assertEquals(emptyList<String>(), waiting)
    }

    @Test
    fun `taps give way in a full queue`() {
        val queue = RequestQueue(MemoryStore(), maxCount = 2)
        val tap = PendingRequest(Payloads.LINK_TAP_PATH, "{}")
        val purchase = PendingRequest(Payloads.ATTRIBUTE_PATH, "purchase")
        val feedback = PendingRequest(Payloads.FEEDBACK_PATH, "feedback")
        assertTrue(queue.append(tap))
        assertTrue(queue.append(purchase))
        assertTrue(queue.append(feedback))
        assertEquals(listOf(purchase, feedback), queue.load())
        assertFalse(queue.append(tap))
        assertEquals(listOf(purchase, feedback), queue.load())
    }
}
