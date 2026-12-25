package com.revenuehog.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/**
 * Requests are written down before they go out, and go out in the order of the
 * calls. So nothing gets lost with a process that ends, and nothing old
 * replaces anything new.
 */
class OrderTest {
    private val net = TestSupport.NETWORK_ERROR
    private var store = MemoryStore()

    private fun client(transport: Transport, store: KeyValueStore = this.store) = TestSupport.makeClient(transport, store)

    private fun queued() = RequestQueue(store).load().map { JSONObject(it.body).plan() ?: it.path }

    /** The property that most tests here set. */
    private fun JSONObject.plan(): String? = optJSONObject("properties")?.optString("plan")

    private fun FakeTransport.plans(from: Int = 0) = requests.drop(from).mapNotNull { it.json.plan() }

    /** What the next launch reports after the process ended with this in storage. */
    private fun nextLaunch(ended: MemoryStore): List<Recorded> {
        val transport = FakeTransport()
        client(transport, ended).start()
        return transport.requests
    }

    // ── a process that ends ─────────────────────────────────────────────────

    @Test
    fun `a purchase survives the end of the app while it is reported`() {
        val transport = FakeTransport()
        var ended: MemoryStore? = null
        transport.onPost = { if (ended == null) ended = store.copy() }
        client(transport).attributePurchase("token", "pro")

        val sent = nextLaunch(ended!!)
        assertTrue(sent.isNotEmpty())
        for (request in sent) {
            assertEquals("https://example.test/api/sdk/v1/attribute", request.url)
            assertEquals("token", request.json.getString("originalTransactionId"))
            assertEquals("pro", request.json.getString("productId"))
        }
        assertEquals(1, transport.requests.size)
        assertNull(store.get("rh_purchases"))
        assertTrue(queued().isEmpty())
    }

    /** The SDK thread waits for the network, and the call for the SDK thread. */
    @Test
    fun `a purchase survives the end of the app while it waits for its turn`() {
        val busy = HeldExecutor()
        val held = TestSupport.makeClient(FakeTransport(), store, executor = busy, stateExecutor = { it.run() })
        held.identify("user_42")
        held.attributePurchase("token", "pro")

        val sent = nextLaunch(store.copy())
        assertEquals(listOf("token"), sent.map { it.json.getString("originalTransactionId") })
        assertEquals("pro", sent.single().json.getString("productId"))

        // Its turn came after all.
        busy.go()
        assertNull(store.get("rh_purchases"))
        assertEquals("""{"token":"user_42"}""", store.get("rh_sent_txns"))
    }

    /** An app that says at every launch who is there and what they have. */
    @Test
    fun `a purchase from this launch waits for the login before it`() {
        val transport = FakeTransport()
        val sdk = HeldExecutor()
        val client = TestSupport.makeClient(transport, store, executor = sdk, stateExecutor = { it.run() })
        client.start()
        client.identify("user_42")
        client.attributePurchase("token", "pro")
        assertTrue(store.get("rh_purchases").orEmpty().contains("token"))
        sdk.go()
        val sent = transport.requests.map { it.url.substringAfterLast('/') to it.json.getString("appUserId") }
        assertEquals(listOf("identify" to "user_42", "attribute" to "user_42"), sent)
        assertNull(store.get("rh_purchases"))
    }

    /** The two threads don't wait for each other. */
    @Test
    fun `a purchase whose turn has come is not written down again`() {
        val state = HeldExecutor()
        val client = TestSupport.makeClient(FakeTransport(), store, executor = { it.run() }, stateExecutor = state)
        client.attributePurchase("token", "pro")
        state.go()
        assertNull(store.get("rh_purchases"))
    }

    @Test
    fun `whoever comes next does not get a purchase that waited`() {
        val busy = HeldExecutor()
        val held = TestSupport.makeClient(FakeTransport(), store, executor = busy, stateExecutor = { it.run() })
        held.attributePurchase("token", "pro")
        client(FakeTransport()).reset()
        assertTrue(nextLaunch(store.copy()).isEmpty())
    }

    /** Neither the server nor storage took it, so nothing may say that it is reported. */
    @Test
    fun `a purchase that nobody took is reported again`() {
        val full = FullStore(store)
        val transport = FakeTransport(net, net, net)
        val client = client(transport, full)
        client.attributePurchase("token", "pro")
        assertEquals(3, transport.requests.size)
        client.attributePurchase("token", "pro")
        assertEquals(4, transport.requests.size)
        // Now the server has it.
        client.attributePurchase("token", "pro")
        assertEquals(4, transport.requests.size)
    }

    /** Whatever is written before the end, the purchase gets there, and for the right user. */
    @Test
    fun `a purchase survives wherever the app ends`() {
        val transport = FakeTransport()
        val moments = mutableListOf<Pair<MemoryStore, Int>>()
        val watched = object : KeyValueStore {
            override fun get(key: String) = store.get(key)
            override fun put(key: String, value: String?) {
                store.put(key, value)
                moments.add(store.copy() to transport.requests.size)
            }
        }
        client(FakeTransport()).identify("guest_1", Guest.YES)
        client(transport, watched).run {
            attributePurchase("token", "pro")
            identify("user_42")
        }
        assertTrue(moments.size > 5)
        for ((ended, answered) in moments) {
            val sent = transport.requests.take(answered) + nextLaunch(ended)
            // What the server does with them.
            val buyer = sent.map { it.url.substringAfterLast('/') to it.json }.fold(null as String?) { buyer, (path, json) ->
                val user = json.getString("appUserId")
                if (path == "attribute" || json.optString("previousAppUserId") == buyer) user else buyer
            }
            assertEquals(ended.get("rh_user_id"), buyer)
        }
    }

    /** The second account on a device gets what was bought on it, and the server does not know why. */
    @Test
    fun `a login hands on every purchase although the app ends meanwhile`() {
        client(FakeTransport()).run {
            identify("user_1")
            attributePurchase("token_1")
            attributePurchase("token_2")
        }
        val transport = FakeTransport()
        val moments = mutableListOf<MemoryStore>()
        transport.onPost = { moments.add(store.copy()) }
        client(transport).identify("user_2")
        assertEquals(listOf("identify", "attribute", "attribute"), transport.requests.map { it.url.substringAfterLast('/') })
        for ((answered, ended) in moments.withIndex()) {
            val sent = transport.requests.take(answered) + nextLaunch(ended)
            val owners = sent.filter { it.url.endsWith("/attribute") }
                .associate { it.json.getString("originalTransactionId") to it.json.getString("appUserId") }
            assertEquals(mapOf("token_1" to "user_2", "token_2" to "user_2"), owners)
        }
    }

    // ── the order ───────────────────────────────────────────────────────────

    @Test
    fun `an older property never replaces a newer one`() {
        val transport = FakeTransport(net, net, net)
        val client = client(transport)
        client.setUserProperties(mapOf("plan" to "free"))
        assertEquals(listOf("free"), queued())
        client.setUserProperties(mapOf("plan" to "pro"))
        assertEquals(listOf("free", "free", "free", "free", "pro"), transport.plans())
        assertTrue(queued().isEmpty())
    }

    /**
     * The server fails on one request again and again. What is new gets there
     * all the same, and once more after the older one, which may set the same
     * property.
     */
    @Test
    fun `a request the server fails on holds up nothing new`() {
        var isRepaired = false
        val transport = object : Transport {
            val plans = mutableListOf<String>()
            override fun post(url: String, body: String, headers: Map<String, String>): Int {
                val plan = JSONObject(body).plan().orEmpty().also { plans.add(it) }
                return if (plan == "broken" && !isRepaired) 500 else 200
            }

            override fun get(url: String, headers: Map<String, String>) = throw IOException("not used")

            override fun postForBody(url: String, body: String, headers: Map<String, String>, timeoutMs: Int) =
                TransportResponse(post(url, body, headers), "")
        }
        val client = client(transport)
        client.setUserProperties(mapOf("plan" to "broken"))
        client.setUserProperties(mapOf("plan" to "pro"))
        assertEquals("pro", transport.plans.last())
        assertEquals(listOf("broken", "pro"), queued())

        isRepaired = true
        transport.plans.clear()
        client.flush()
        assertEquals(listOf("broken", "pro"), transport.plans)
        assertTrue(queued().isEmpty())
    }

    /** Thirty people in a row on one device, without a network and without room in the queue. */
    @Test
    fun `logins that wait are not forgotten`() {
        val offline = client(FakeTransport(*IntArray(400) { net }), FullStore(store))
        repeat(30) {
            offline.identify("user_$it", Guest.NO)
            offline.reset()
        }
        val sent = nextLaunch(store.copy()).filter { it.url.endsWith("/identify") }
        assertEquals((0 until 30).map { "user_$it" }, sent.map { it.json.getString("appUserId") })
    }
}

/** Takes everything but the queue, as storage that is nearly full. */
private class FullStore(private val store: MemoryStore) : KeyValueStore {
    override fun get(key: String): String? = store.get(key)

    override fun put(key: String, value: String?) {
        if (key != "rh_queue") store.put(key, value)
    }
}
