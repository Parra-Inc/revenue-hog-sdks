package com.revenuehog.android

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class LoginsTest {
    private val net = TestSupport.NETWORK_ERROR
    private var clock = 1_766_664_000_000L
    private var store = MemoryStore()
    private val lines = mutableListOf<String>()

    /** The cases every SDK runs. */
    private val cases = JSONObject(File("../../docs/logins.json").readText())

    private fun client(
        transport: FakeTransport = FakeTransport(),
        store: KeyValueStore = this.store,
        guestAccount: (String) -> Boolean? = { null },
    ) = TestSupport.makeClient(
        transport, store, now = { clock }, guestAccount = guestAccount, logSink = { lines.add(it) },
    )

    private fun FakeTransport.logins() = requests.filter { it.url.endsWith("/identify") }.map { it.json }

    private fun List<JSONObject>.all(key: String) = map { if (it.has(key)) it.getString(key) else null }

    private fun JSONObject.strings(key: String) = optJSONArray(key).orEmpty()

    private fun JSONArray?.orEmpty() = this?.let { arr -> (0 until arr.length()).map { arr.getString(it) } }.orEmpty()

    private fun JSONObject.guest() = if (has("isGuest")) getBoolean("isGuest") else null

    private fun FakeTransport.paths(from: Int = 0) = requests.drop(from).map { it.url.substringAfterLast('/') }

    // ── the rules ───────────────────────────────────────────────────────────

    @Test
    fun `the person behind an ID`() {
        assertEquals(cases.getInt("secondsForSoon") * 1000L, LoginRules.MILLIS_FOR_SOON)
        val people = cases.getJSONArray("people")
        assertTrue(people.length() > 15)
        for (i in 0 until people.length()) {
            val one = people.getJSONObject(i)
            val current = one.optJSONObject("current")?.let {
                LoginRules.Current(
                    it.getString("id"),
                    it.guest(),
                    it.strings("earlier"),
                    if (it.has("seconds")) (it.getDouble("seconds") * 1000).toLong() else null,
                )
            }
            val person = LoginRules.person(one.getString("id"), one.guest(), current)
            assertEquals(one.getString("case"), one.getString("is"), person.wire)
        }
    }

    @Test
    fun `texts that are no IDs`() {
        val transport = FakeTransport()
        val client = client(transport)
        val anonymous = client.appUserId()
        val nobody = cases.strings("nobody")
        assertTrue(nobody.size > 20)
        nobody.forEach { client.identify(it) }
        assertEquals(anonymous, client.appUserId())
        assertTrue(transport.requests.isEmpty())

        for (id in cases.strings("somebody")) {
            client.identify(id)
            assertEquals(id, client.appUserId())
            client.reset()
        }
    }

    @Test
    fun `IDs that others make up`() {
        for (id in cases.strings("guests")) assertTrue(id, LoginRules.isMadeUp(id))
        for (id in cases.strings("notGuests")) assertFalse(id, LoginRules.isMadeUp(id))
    }

    // ── who it is ───────────────────────────────────────────────────────────

    @Test
    fun `a guest who signs in stays one person`() {
        val transport = FakeTransport()
        val client = client(transport)
        val anonymous = client.appUserId()
        client.identify("guest_1", Guest.YES)
        store.put("rh_paywall_cache", "{}")
        clock += 3_600_000
        client.identify("user_42")

        // What it holds was asked for under the old ID.
        assertNull(store.get("rh_paywall_cache"))
        val sent = transport.logins()
        assertEquals(listOf("guest_1", "user_42"), sent.all("appUserId"))
        assertEquals(listOf(anonymous, anonymous), sent.all("anonymousAppUserId"))
        assertEquals(listOf(null, "guest_1"), sent.all("previousAppUserId"))
        assertEquals(listOf(null, "guest"), sent.all("previousReason"))
        assertEquals("user_42", client.appUserId())
        assertTrue(lines.none { "without reset()" in it })
    }

    @Test
    fun `a guest is remembered across launches`() {
        client().identify("guest_1", Guest.FOUND)
        clock += 3 * 86_400_000L
        val transport = FakeTransport()
        client(transport).identify("user_42")
        assertEquals("guest_1", transport.logins().single().getString("previousAppUserId"))
    }

    @Test
    fun `an ID of a purchase library is a guest`() {
        val transport = FakeTransport()
        val client = client(transport)
        val made = "\$RCAnonymousID:87c6049c58069238dce29853916d624c"
        client.identify(made)
        clock += 60_000
        client.identify("user_42")
        assertEquals(made, transport.logins().last().getString("previousAppUserId"))
    }

    @Test
    fun `two IDs in one go are one person`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.identify("abc")
        clock += 9_000
        client.identify("user_42")
        assertEquals("abc", transport.logins().last().getString("previousAppUserId"))
        assertEquals("soon", transport.logins().last().getString("previousReason"))
    }

    /** The first request can take longer than ten seconds, and the second call waits for it. */
    @Test
    fun `the time of the calls counts, not when they get their turn`() {
        val executor = HeldExecutor()
        val transport = FakeTransport().apply { onPost = { clock += 45_000 } }
        val client = TestSupport.makeClient(transport, store, now = { clock }, executor = executor)
        client.identify("abc")
        clock += 1_000
        client.identify("user_42")
        executor.go()
        assertEquals("soon", transport.logins().last().getString("previousReason"))
    }

    @Test
    fun `an ID of an earlier launch is not soon`() {
        client().identify("user_1")
        val transport = FakeTransport()
        val client = client(transport)
        client.identify("user_1")
        client.identify("user_2")
        assertFalse(transport.logins().last().has("previousAppUserId"))
    }

    @Test
    fun `another user starts with a fresh anonymous ID`() {
        val transport = FakeTransport()
        val client = client(transport)
        val anonymous = client.appUserId()
        client.identify("user_1")
        client.attributePurchase("token", "pro")
        clock += 60_000
        client.identify("user_2")

        val second = transport.logins().last()
        assertFalse(second.has("previousAppUserId"))
        assertFalse(second.has("previousReason"))
        val fresh = second.getString("anonymousAppUserId")
        assertTrue(fresh.startsWith("\$anon_"))
        assertNotEquals(anonymous, fresh)
        // The purchases of the device follow the user, as they always did.
        assertEquals("""{"token":"user_2"}""", store.get("rh_sent_txns"))
        val warning = lines.single { "without reset()" in it }
        assertFalse("user_1" in warning || "user_2" in warning || "\n" in warning)
    }

    @Test
    fun `a guest after an account is somebody new`() {
        val transport = FakeTransport()
        val client = client(transport)
        val anonymous = client.appUserId()
        client.identify("user_1")
        client.attributePurchase("token", "pro")
        client.identify("guest_1", Guest.YES)

        val second = transport.logins().last()
        assertEquals("guest_1", second.getString("appUserId"))
        assertFalse(second.has("previousAppUserId"))
        assertNotEquals(anonymous, second.getString("anonymousAppUserId"))
        // Like after reset(): what the last one bought is theirs.
        assertNull(store.get("rh_sent_txns"))
        assertTrue(lines.none { "without reset()" in it })
    }

    /** Some apps report the ID of the guest at every launch, and the one of the account a moment later. */
    @Test
    fun `an earlier ID is the user it became`() {
        client().apply {
            identify("guest_1", Guest.YES)
            identify("user_42")
        }
        clock += 86_400_000
        val transport = FakeTransport()
        val next = client(transport)
        next.identify("guest_1", Guest.YES)
        assertEquals("user_42", next.appUserId())
        // Said about an ID they no longer have.
        assertNull(store.get("rh_guest"))
        next.identify("user_42")
        assertEquals(listOf("user_42", "user_42"), transport.logins().all("appUserId"))
        assertTrue(transport.logins().none { it.has("anonymousAppUserId") })

        // Not any more once somebody signed out.
        next.reset()
        next.identify("user_9", Guest.NO)
        next.identify("guest_1")
        assertEquals("guest_1", next.appUserId())
        assertFalse(transport.logins().last().has("previousAppUserId"))
    }

    @Test
    fun `reset forgets who was there`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.identify("abc", Guest.YES)
        client.identify("guest_1", Guest.YES)
        client.attributePurchase("token", "pro")
        store.put("rh_paywall_cache", "{}")
        client.reset()
        for (key in listOf("rh_user_id", "rh_guest", "rh_earlier_ids", "rh_logins", "rh_sent_txns", "rh_paywall_cache")) {
            assertNull(key, store.get(key))
        }
        client.identify("user_42")
        assertFalse(transport.logins().last().has("previousAppUserId"))
        assertEquals(2, transport.logins().all("anonymousAppUserId").toSet().size)
    }

    // ── guests who keep their ID ────────────────────────────────────────────

    @Test
    fun `a guest who became an account under the same ID`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.identify("id_1", Guest.YES)
        clock += 60_000
        client.identify("id_1")
        clock += 60_000
        client.identify("id_2")
        assertFalse(transport.logins().last().has("previousAppUserId"))
    }

    /** Firebase can link an account to a guest, and the app has nothing to report then. */
    @Test
    fun `Firebase is asked again`() {
        var answer: Boolean? = true
        val client = client(guestAccount = { answer })
        val signals = listOf<HogClient.() -> Unit>({ flush() }, { enteredForeground() }, { enteredBackground() })
        for (signal in signals) {
            answer = true
            client.identify("id_1")
            client.signal()
            assertEquals("found", store.get("rh_guest"))
            answer = null // nobody is signed in to it, which says nothing
            client.signal()
            assertEquals("found", store.get("rh_guest"))
            answer = false
            client.signal()
            assertNull(store.get("rh_guest"))
        }
    }

    @Test
    fun `what the app says counts, and is not asked again`() {
        val client = client(guestAccount = { it == "firebase_1" })
        client.identify("firebase_1")
        assertEquals("found", store.get("rh_guest"))
        client.identify("firebase_1", Guest.of(false))
        assertEquals("no", store.get("rh_guest"))
        client.reset()
        client.identify("other", Guest.of(true))
        client.flush()
        assertEquals("yes", store.get("rh_guest"))
    }

    // ── a process that ends in between ──────────────────────────────────────

    @Test
    fun `a login survives the end of the process`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.identify("guest_1", Guest.YES)
        val anonymous = transport.logins().single().getString("anonymousAppUserId")
        client.track("before")
        // The batch with the event is under way when the process ends.
        var found: MemoryStore? = null
        transport.onPost = { found = found ?: store.copy() }
        client.identify("user_42")
        assertNull(store.get("rh_logins"))

        val next = FakeTransport()
        client(next, found!!).start()
        assertEquals(listOf("events", "identify"), next.paths())
        assertEquals("guest_1", next.requests[0].json.getJSONArray("events").getJSONObject(0).getString("appUserId"))
        val login = next.logins().single()
        assertEquals("user_42", login.getString("appUserId"))
        assertEquals("guest_1", login.getString("previousAppUserId"))
        assertEquals(anonymous, login.getString("anonymousAppUserId"))
        assertNull(found!!.get("rh_logins"))
    }

    @Test
    fun `the purchases follow a login that survived`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.attributePurchase("token", "pro")
        var found: MemoryStore? = null
        transport.onPost = { found = found ?: store.copy() }
        client.identify("user_42")

        val next = FakeTransport()
        client(next, found!!).start()
        assertEquals(listOf("identify", "attribute"), next.paths())
        assertEquals("user_42", next.requests.last().json.getString("appUserId"))
    }

    /** What storage holds after every write of [work]. */
    private fun momentsOf(work: (HogClient) -> Unit): List<MemoryStore> {
        val moments = mutableListOf<MemoryStore>()
        work(client(store = watched(moments)))
        return moments
    }

    private fun watched(moments: MutableList<MemoryStore>) = object : KeyValueStore {
        override fun get(key: String) = store.get(key)
        override fun put(key: String, value: String?) {
            store.put(key, value)
            moments.add(store.copy())
        }
    }

    @Test
    fun `a login is finished at the next launch, wherever the process ends`() {
        client().identify("guest_1", Guest.YES)
        val anonymous = store.get("rh_anon_id")
        val started = momentsOf { it.identify("user_42") }.filter { "user_42" in it.get("rh_logins").orEmpty() }
        assertTrue(started.size > 3)
        for (moment in started) {
            val next = FakeTransport()
            client(next, moment).start()
            assertEquals("user_42", moment.get("rh_user_id"))
            assertNull(moment.get("rh_guest"))
            assertEquals(listOf("user_42"), next.logins().all("appUserId"))
            assertEquals(listOf("guest_1"), next.logins().all("previousAppUserId"))
            assertEquals(listOf(anonymous), next.logins().all("anonymousAppUserId"))
        }
    }

    @Test
    fun `whoever comes next is nobody else when the process ends while somebody signs out`() {
        val first = client()
        first.identify("user_1")
        first.attributePurchase("token", "pro")
        val anonymous = store.get("rh_anon_id")
        val moments = momentsOf { it.reset() }
        assertTrue(moments.size > 4)
        for (moment in moments) {
            val next = FakeTransport()
            val client = client(next, moment)
            client.start()
            client.identify("user_9")
            client.flush()
            assertEquals(listOf("identify"), next.paths())
            assertEquals(listOf(null), next.logins().all("previousAppUserId"))
            assertNotEquals(anonymous, next.logins().single().getString("anonymousAppUserId"))
        }
    }

    /** The process can end after any write. Two people must never be taken for one then. */
    @Test
    fun `nothing is left behind that belongs to somebody else`() {
        val moments = mutableListOf<MemoryStore>()
        val client = client(store = watched(moments))
        client.identify("guest_1", Guest.YES)
        val anonymous = store.get("rh_anon_id")
        moments.clear()
        client.identify("user_42")
        val signedIn = moments.filter { it.get("rh_user_id") == "user_42" }
        assertTrue("user_42" in signedIn.first().get("rh_logins").orEmpty())
        assertTrue(signedIn.all { it.get("rh_guest") == null })

        moments.clear()
        client.reset()
        val gone = moments.filter { it.get("rh_user_id") == null }
        assertTrue(gone.isNotEmpty())
        assertTrue(gone.none { it.get("rh_anon_id") == anonymous })
    }

    @Test
    fun `a login nobody took is tried again`() {
        var full = true
        val storage = object : KeyValueStore {
            override fun get(key: String) = store.get(key)
            override fun put(key: String, value: String?) {
                if (!full || key != "rh_queue") store.put(key, value)
            }
        }
        val transport = FakeTransport(*IntArray(6) { net })
        val client = client(transport, storage)
        client.identify("user_42")
        // The server would make a second user of this.
        client.track("after")
        client.flush()
        assertEquals(listOf("identify"), transport.paths().distinct())
        assertTrue("user_42" in store.get("rh_logins").orEmpty())
        full = false
        val before = transport.requests.size
        client.flush()
        assertEquals(listOf("identify", "events"), transport.paths(before))
        assertNull(store.get("rh_logins"))
    }

    @Test
    fun `a login goes to the queue without a network`() {
        client(FakeTransport(net, net, net)).identify("user_42")
        assertNull(store.get("rh_logins"))
        assertEquals(listOf(Payloads.IDENTIFY_PATH), RequestQueue(store).load().map { it.path })
    }

    @Test
    fun `with broken storage a login goes out once`() {
        var found: MemoryStore? = null
        client(FakeTransport().apply { onPost = { found = found ?: store.copy() } }).identify("user_1")
        val stuck = object : KeyValueStore {
            override fun get(key: String) = found!!.get(key)
            override fun put(key: String, value: String?) = Unit
        }
        val transport = FakeTransport()
        val client = client(transport, stuck)
        client.start()
        assertEquals(listOf("user_1"), transport.logins().all("appUserId"))
        clock += 60_000
        client.identify("user_42")
        client.flush()
        assertEquals(listOf("user_1", "user_42"), transport.logins().all("appUserId"))
    }

    @Test
    fun `an ID with blanks around it`() {
        val asked = mutableListOf<String>()
        val transport = FakeTransport()
        client(transport, guestAccount = { asked.add(it); null }).identify(" user_42\n")
        assertEquals("user_42", transport.logins().single().getString("appUserId"))
        assertEquals(listOf("user_42"), asked.distinct())
    }

    // ── nothing gets there before the login ─────────────────────────────────

    @Test
    fun `nothing overtakes a login that waits in the queue`() {
        val transport = FakeTransport(*IntArray(10) { net })
        val client = client(transport)
        client.identify("user_42")
        client.attributePurchase("token", "pro")
        client.setUserProperties(mapOf("plan" to "pro"))
        client.track("tap")
        client.flush()
        assertEquals(listOf("identify"), transport.paths().distinct())
        assertEquals(
            listOf("identify", "attribute", "properties", "events"),
            RequestQueue(store).load().map { it.path.substringAfterLast('/') },
        )
        val before = transport.requests.size
        client.flush()
        assertEquals(listOf("identify", "attribute", "properties", "events"), transport.paths(before))
        assertTrue(RequestQueue(store).load().isEmpty())
    }

    @Test
    fun `a purchase from before a login does not overtake it`() {
        client().identify("guest_1", Guest.YES)
        val client = client(FakeTransport(*IntArray(20) { net }))
        client.attributePurchase("token", "pro")
        client.identify("user_42")
        val next = FakeTransport()
        client(next).flush()
        assertEquals(listOf("attribute", "identify", "attribute"), next.paths())
        assertEquals(listOf("guest_1", "user_42", "user_42"), next.requests.map { it.json }.all("appUserId"))
    }

    @Test
    fun `a login keeps its place in a full queue, and what the queue did not take comes after it`() {
        val queue = RequestQueue(store)
        repeat(100) {
            queue.append(PendingRequest(Payloads.PROPERTIES_PATH, "{\"appUserId\":\"user_0\",\"properties\":{\"p$it\":\"x\"}}"))
        }
        val client = client(FakeTransport(*IntArray(20) { net }))
        client.track("before")
        client.identify("user_42")
        for (plan in listOf("a", "b", "c")) client.setUserProperties(mapOf("plan" to plan))
        assertEquals(100, queue.load().size)
        assertEquals(1, queue.load().count { it.isLogin })

        val next = FakeTransport()
        client(next).flush()
        client(next).flush()
        val events = next.requests.last { it.url.endsWith("/events") }.json.getJSONArray("events")
        assertEquals("before", events.getJSONObject(0).getString("name"))
        assertEquals("user_42", events.getJSONObject(0).getString("appUserId"))
        assertTrue(next.paths().indexOf("identify") < next.paths().indexOf("events"))
    }

    // ── a user from before 0.13.0 ───────────────────────────────────────────

    @Test
    fun `a stored user who is none is forgotten`() {
        store.put("rh_user_id", "null")
        store.put("rh_anon_id", "\$anon_1")
        val transport = FakeTransport()
        val client = client(transport)
        client.start()
        assertNull(store.get("rh_user_id"))
        client.identify("user_42")
        assertEquals(listOf(null), transport.logins().all("previousAppUserId"))
        assertNotEquals("\$anon_1", transport.logins().single().getString("anonymousAppUserId"))
    }

    @Test
    fun `a stored user whose ID a purchase library made up is a guest`() {
        val made = "\$RCAnonymousID:87c6049c58069238dce29853916d624c"
        store.put("rh_user_id", made)
        val transport = FakeTransport()
        val client = client(transport)
        client.start()
        client.identify("user_42")
        assertEquals(listOf(made), transport.logins().all("previousAppUserId"))
        assertEquals(listOf("guest"), transport.logins().all("previousReason"))
    }

    // ── the open ping ───────────────────────────────────────────────────────

    @Test
    fun `an open carries the anonymous ID once there is a user`() {
        val transport = FakeTransport()
        val client = client(transport)
        val anonymous = client.appUserId()
        client.sendDailyOpen()
        clock += 86_400_000
        client.identify("user_42")
        client.sendDailyOpen()
        val opens = transport.requests.filter { it.url.endsWith("/open") }.map { it.json }
        assertEquals(listOf(anonymous, "user_42"), opens.all("appUserId"))
        assertEquals(listOf(null, anonymous), opens.all("anonymousAppUserId"))
    }
}
