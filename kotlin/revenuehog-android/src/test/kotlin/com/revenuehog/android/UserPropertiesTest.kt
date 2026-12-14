package com.revenuehog.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UserPropertiesTest {
    @Test
    fun `string lists encode as JSON arrays`() {
        val json = EventRules.properties(mapOf("answer" to listOf("a", "b"), "tags" to arrayOf("x")))!!
        assertEquals("a", json.getJSONArray("answer").getString(0))
        assertEquals(2, json.getJSONArray("answer").length())
        assertEquals("x", json.getJSONArray("tags").getString(0))
    }

    @Test
    fun `setUserProperties posts typed values and null clears`() {
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport)

        client.setUserProperties(
            mapOf(
                "cook_frequency" to "daily",
                "sells_on" to listOf("app_store", "stripe"),
                "level" to 3,
                "pro" to true,
                "old_key" to null,
                "Bad Key" to "dropped",
            ),
        )

        val request = transport.requests.last()
        assertEquals("https://example.test/api/sdk/v1/properties", request.url)
        assertEquals("com.example.app", request.json.getString("bundleId"))
        assertEquals("android", request.json.getString("platform"))
        assertTrue(request.json.getString("appUserId").isNotEmpty())
        val props = request.json.getJSONObject("properties")
        assertEquals("daily", props.getString("cook_frequency"))
        assertEquals("stripe", props.getJSONArray("sells_on").getString(1))
        assertEquals(3, props.getInt("level"))
        assertTrue(props.getBoolean("pro"))
        assertTrue(props.isNull("old_key") && props.has("old_key"))
        assertFalse(props.has("Bad Key"))
        assertEquals(JSONObject.NULL, props.get("old_key"))
    }

    @Test
    fun `only invalid keys sends nothing`() {
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport)
        client.setUserProperties(mapOf("rh_reserved" to "x"))
        assertTrue(transport.requests.none { it.url.endsWith("/properties") })
    }

    @Test
    fun `rate-limited properties are queued then flushed`() {
        val store = MemoryStore()
        val transport = FakeTransport(429, 429, 429)
        val client = TestSupport.makeClient(transport, store)

        client.setUserProperties(mapOf("plan" to "pro"))
        assertEquals(1, RequestQueue(store).load().size)
        client.flush()
        assertEquals(0, RequestQueue(store).load().size)
        assertTrue(transport.requests.last().url.endsWith("/api/sdk/v1/properties"))
    }
}
