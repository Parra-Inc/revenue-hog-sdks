package com.revenuehog.android

import com.revenuehog.android.messages.MessageFiles
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What `startWithoutTracking()` is made of: the server may hear that there is
 * an install, and nothing else, whatever the SDK did before.
 */
class UntrackedTest {
    private val store = MemoryStore()
    private val files = MessageFiles(MemoryKept(), MemoryKept())

    private fun install(transport: Transport) =
        UntrackedInstall("https://example.test/", "com.example.app", store, files, Logger(LogLevel.SILENT), transport)

    @Test
    fun `sends the package name and the platform and nothing else`() {
        val transport = FakeTransport()
        install(transport).report()

        val request = transport.requests.single()
        assertEquals("https://example.test/api/sdk/v1/untracked", request.url)
        assertEquals(setOf("bundleId", "platform"), request.json.keys().asSequence().toSet())
        assertEquals("com.example.app", request.json.getString("bundleId"))
        assertEquals("android", request.json.getString("platform"))
        assertEquals(
            mapOf(
                "Content-Type" to "application/json",
                // Without it the system names the model and its version.
                "User-Agent" to "RevenueHog",
                SdkInfo.HEADER_NAME to SdkInfo.HEADER_VALUE,
            ),
            request.headers,
        )
        assertEquals(setOf(UntrackedInstall.KEY_SENT), store.keys)
    }

    @Test
    fun `sends it once per install, and again only until the server has it`() {
        val transport = FakeTransport(TestSupport.NETWORK_ERROR, 503, 429, 200)
        for (sent in 1..4) {
            install(transport).run { erase(); report() }
            assertEquals(sent, transport.requests.size)
        }
        repeat(2) { install(transport).run { erase(); report() } }
        assertEquals(4, transport.requests.size)
    }

    @Test
    fun `erases everything but the switch for automatic events and what it sent`() {
        val client = TestSupport.makeClient(FakeTransport(), store)
        client.identify("u1")
        client.attributePurchase("token_1")
        client.sendDailyOpen()
        client.track("waiting")
        client.setAutomaticEventsEnabled(false)
        client.installId()
        install(FakeTransport()).report()
        assertTrue(store.keys.size > 5)

        install(FakeTransport()).erase()

        assertEquals(setOf(AutomaticGate.KEY_SWITCHED_OFF, UntrackedInstall.KEY_SENT), store.keys)
    }

    @Test
    fun `a stopped client sends nothing and writes nothing`() {
        val transport = FakeTransport()
        val stop = StopSwitch()
        val client = TestSupport.makeClient(StoppableTransport(transport, stop), StoppableStore(store, stop))
        client.identify("u1")
        client.track("waiting")
        val before = transport.requests.size

        stop.stop()
        install(transport).erase()
        client.identify("u2")
        client.attributePurchase("token_2")
        client.track("late")
        client.sendDailyOpen()
        client.enteredForeground()
        client.enteredBackground()
        client.flush()
        client.installId()
        client.paywall("pro", listOf("fb_monthly")) { assertEquals(listOf("fb_monthly"), it.productIds) }

        assertEquals(before, transport.requests.size)
        assertEquals(emptySet<String>(), store.keys)
    }

    /** A delivery that waits for its answer comes back to a device that was erased meanwhile. */
    @Test
    fun `a request under way leaves nothing behind`() {
        val transport = FakeTransport(TestSupport.NETWORK_ERROR)
        val stop = StopSwitch()
        transport.onPost = {
            stop.stop()
            install(FakeTransport()).erase()
        }
        TestSupport.makeClient(StoppableTransport(transport, stop), StoppableStore(store, stop)).identify("u1")

        assertEquals(1, transport.requests.size)
        assertEquals(emptySet<String>(), store.keys)
    }

    @Test
    fun `tracking starts over as a new install`() {
        val stop = StopSwitch()
        val first = TestSupport.makeClient(StoppableTransport(FakeTransport(), stop), StoppableStore(store, stop))
        first.identify("u1")
        val old = store.get("rh_install_id")
        assertNotNull(old)
        stop.stop()
        install(FakeTransport()).run { erase(); report() }

        val transport = FakeTransport()
        TestSupport.makeClient(transport, store).sendDailyOpen()

        val open = transport.requests.single { it.url.endsWith(Payloads.OPEN_PATH) }.json
        assertNotEquals(old, open.getString("installId"))
        assertTrue(open.getString("appUserId").startsWith("\$anon_"))
        assertNull(store.get("rh_user_id"))
        install(transport).report()
        assertTrue(transport.requests.none { it.url.endsWith(UntrackedInstall.PATH) })
    }
}
