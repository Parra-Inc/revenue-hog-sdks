package com.revenuehog.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Every report about a user or a purchase names the install that paywall requests name. */
class InstallIdTest {
    private val transport = FakeTransport()

    private fun bodies(path: String) = transport.requests.filter { it.url.endsWith(path) }.map { it.json }

    private fun installs(path: String) = bodies(path).map { it.optString("installId") }

    @Test
    fun `reports name the install of the paywall request`() {
        val client = TestSupport.makeClient(transport)

        client.sendDailyOpen()
        client.identify("u1")
        client.identify("u1")
        client.setAttributes(mapOf("plan" to "pro"))
        client.attributePurchase("token_1", "pro.monthly")
        client.paywall("pro", listOf("fb_monthly")) { }

        val id = installs(Payloads.PAYWALL_PATH).single()
        assertTrue(id.isNotEmpty())
        assertEquals(listOf(id), installs(Payloads.OPEN_PATH))
        assertEquals(listOf(id, id, id), installs(Payloads.IDENTIFY_PATH))
        assertEquals(listOf(id), installs(Payloads.ATTRIBUTE_PATH))
    }

    @Test
    fun `logins and reset keep the install`() {
        val client = TestSupport.makeClient(transport)

        client.attributePurchase("token_1")
        client.identify("u1")
        client.reset()
        client.identify("u2")
        client.attributePurchase("token_2")

        val sent = installs(Payloads.IDENTIFY_PATH) + installs(Payloads.ATTRIBUTE_PATH)
        assertEquals(5, sent.size) // token_1 went to u1 with the login
        assertEquals(setOf(client.installId()), sent.toSet())
    }

    /** 0.13.0 wrote its requests down without an install ID. They go out as they are. */
    @Test
    fun `requests of an older version still go out`() {
        val store = MemoryStore()
        store.put("rh_anon_id", "\$anon_x")
        store.put("rh_user_id", "u1")
        store.put(
            "rh_logins",
            """[{"request":{"appUserId":"u1","bundleId":"com.example.app","platform":"android",""" +
                """"anonymousAppUserId":"${'$'}anon_x"},"guest":"no"}]""",
        )
        val purchase = JSONObject()
            .put("appUserId", "\$anon_x")
            .put("bundleId", "com.example.app")
            .put("platform", "android")
            .put("originalTransactionId", "token_1")
            .toString()
        RequestQueue(store).append(PendingRequest(Payloads.ATTRIBUTE_PATH, purchase))

        TestSupport.makeClient(transport, store).start()

        assertEquals(purchase, transport.requests.first().body)
        val login = bodies(Payloads.IDENTIFY_PATH).single()
        assertEquals("u1", login.optString("appUserId"))
        assertEquals("\$anon_x", login.optString("anonymousAppUserId"))
        assertFalse(login.has("installId"))
        assertTrue(RequestQueue(store).load().isEmpty())
    }
}
