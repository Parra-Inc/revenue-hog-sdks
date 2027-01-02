package com.revenuehog.android

import com.revenuehog.android.capture.OwnApp
import com.revenuehog.android.messages.MessageFiles
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AutomaticEventsTest {
    private val net = TestSupport.NETWORK_ERROR
    private val store = MemoryStore()

    // 2026-12-11 12:00:00 UTC
    private var clock = 1_796_990_400_000L

    private fun client(
        transport: FakeTransport,
        debuggable: Boolean = false,
        enabled: Boolean = true,
        groups: Set<AutomaticEvent> = AutomaticEvent.STANDARD,
        eventFlushDelayMs: Long = -1,
        onAutomaticEvents: (Boolean) -> Unit = { },
        app: OwnApp = OwnApp(),
    ) = TestSupport.makeClient(
        transport, store,
        now = { clock }, debuggable = debuggable, enableAutomaticEvents = enabled, automaticEvents = groups,
        eventFlushDelayMs = eventFlushDelayMs, onAutomaticEvents = onAutomaticEvents, app = app,
    )

    private fun JSONObject.list(key: String): List<JSONObject> {
        val items = optJSONArray(key) ?: return emptyList()
        return (0 until items.length()).map { items.getJSONObject(it) }
    }

    private fun FakeTransport.batches() = requests.filter { it.url.endsWith("/events") }.map { it.json }
    private fun FakeTransport.events() = batches().flatMap { it.list("events") }
    private fun FakeTransport.sessions() = batches().flatMap { it.list("sessions") }

    /** Name and properties, as "name {"key":value}". */
    private fun List<JSONObject>.short() = map { event ->
        listOfNotNull(event.getString("name"), event.optJSONObject("properties")?.toString()).joinToString(" ")
    }

    private fun recorded(work: HogClient.() -> Unit): List<String> {
        val transport = FakeTransport()
        client(transport).apply(work).flush()
        return transport.events().short()
    }

    // ── on the wire ─────────────────────────────────────────────────────────

    @Test
    fun `every event has an id of its own, and the batch says the environment`() {
        val transport = FakeTransport()
        client(transport, debuggable = true).apply {
            track("tap")
            recordAutomatic("rh_restore_finished", mapOf("ok" to true))
            flush()
        }
        val batch = transport.batches().single()
        assertEquals(setOf("bundleId", "platform", "environment", "events"), batch.keySet())
        assertEquals("Sandbox", batch.getString("environment"))
        val (tap, restore) = batch.list("events")
        assertEquals(setOf("id", "name", "at", "appUserId"), tap.keySet())
        assertEquals(setOf("id", "name", "at", "appUserId", "properties"), restore.keySet())
        assertTrue(restore.getJSONObject("properties").getBoolean("ok"))
        for (event in listOf(tap, restore)) assertTrue(Regex("[a-z0-9-]{36}").matches(event.getString("id")))
        assertTrue(tap.getString("id") != restore.getString("id"))
    }

    @Test
    fun `a release build says nothing about its environment, like the open ping`() {
        val transport = FakeTransport()
        client(transport).apply {
            sendDailyOpen()
            track("tap")
            flush()
        }
        assertEquals(listOf(false, false), transport.requests.map { it.json.has("environment") })
    }

    @Test
    fun `a queued batch keeps its ids and its environment`() {
        val transport = FakeTransport(net, net, net, net, 200)
        val client = client(transport, debuggable = true)
        client.track("tap")
        client.flush()
        client.flush()
        val copies = transport.batches()
        assertEquals(5, copies.size)
        assertEquals(1, copies.map { it.toString() }.toSet().size)
    }

    @Test
    fun `track still refuses names that start with rh_`() {
        assertTrue(recorded { track("rh_restore_finished", mapOf("ok" to true)) }.isEmpty())
    }

    @Test
    fun `an event happened when it was called, not when the thread got to it`() {
        val transport = FakeTransport()
        val busy = HeldExecutor()
        val client = TestSupport.makeClient(transport, store, now = { clock }, executor = busy)
        val called = clock
        client.track("tap")
        clock += 20_000
        client.recordAutomatic("rh_restore_finished", mapOf("ok" to true))
        client.flush()
        clock += 20_000
        busy.go()
        assertEquals(listOf(called, called + 20_000), transport.events().map { it.getLong("at") })
    }

    @Test
    fun `events of an older version get an id that stays the same`() {
        store.put("rh_event_buffer", """[{"name":"old","at":1,"appUserId":"u"},{"id":"abc","name":"new","at":2,"appUserId":"u"}]""")
        val transport = FakeTransport(net, net, net)
        client(transport).start()
        val ids = transport.batches().map { batch -> batch.list("events").map { it.getString("id") } }
        assertEquals(4, ids.size)
        assertEquals(1, ids.toSet().size)
        assertEquals("abc", ids[0][1])
        assertEquals(36, ids[0][0].length)
    }

    @Test
    fun `a process that ends while sending loses nothing`() {
        // The process can end between any two writes, so an event has to be
        // in the buffer or in the queue after each of them.
        val places = mutableListOf<String>()
        fun look(moment: String) = listOf("rh_event_buffer", "rh_queue").filter { "tap" in store.get(it).orEmpty() }
            .let { places.add("$moment ${it.joinToString("+") { key -> key.removePrefix("rh_") }}") }
        val watched = object : KeyValueStore {
            override fun get(key: String): String? = store.get(key)
            override fun put(key: String, value: String?) {
                store.put(key, value)
                if (key == "rh_event_buffer" || key == "rh_queue") look("write")
            }
        }
        val answers = ArrayDeque(listOf(net, net, net, 200))
        val transport = object : Transport {
            override fun post(url: String, body: String, headers: Map<String, String>): Int {
                look("request")
                return answers.removeFirst().also { if (it == net) throw java.io.IOException("offline") }
            }
        }
        val client = HogClient(
            options = Options(baseUrl = "https://example.test", logLevel = LogLevel.SILENT),
            device = DeviceInfo("com.example.app"), store = watched, transport = transport, executor = { it.run() },
            sleep = { }, logSink = { }, eventFlushDelayMs = -1, enrollmentExecutor = { it.run() },
            messageFiles = MessageFiles(MemoryKept(), MemoryKept()),
        )
        client.track("tap")
        client.enteredBackground()
        assertEquals(
            listOf(
                "write event_buffer",
                "request event_buffer", "request event_buffer", "request event_buffer",
                "write event_buffer+queue", "write queue",
                "request queue",
                "write ",
            ),
            places,
        )
    }

    // ── going to the background ─────────────────────────────────────────────

    @Test
    fun `leaving the app sends what is buffered, with the session`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.enteredForeground()
        client.track("tap")
        clock += 42_000
        assertTrue(transport.requests.isEmpty())
        client.enteredBackground()
        val batch = transport.batches().single()
        assertEquals(listOf("tap"), batch.list("events").short())
        val session = batch.list("sessions").single()
        assertEquals(client.appUserId(), session.getString("appUserId"))
        assertEquals("2026-12-11", session.getString("day"))
        assertTrue(Regex("[0-9a-f]{16}").matches(session.getString("key")))
        assertEquals(listOf(1, 1, 42), listOf("sessions", "cold", "seconds").map { session.getInt(it) })
    }

    @Test
    fun `a session alone goes out with an empty list of events`() {
        val transport = FakeTransport()
        client(transport).apply {
            enteredForeground()
            enteredBackground()
        }
        val batch = transport.batches().single()
        assertEquals(0, batch.getJSONArray("events").length())
        assertEquals(1, batch.getJSONArray("sessions").length())
    }

    @Test
    fun `leaving the app with nothing to say sends nothing`() {
        val transport = FakeTransport()
        client(transport, enabled = false).apply {
            enteredForeground()
            enteredBackground()
        }
        assertTrue(transport.requests.isEmpty())
    }

    @Test
    fun `the start of a session waits for the next batch`() {
        val transport = FakeTransport()
        val client = client(transport, eventFlushDelayMs = 10)
        client.enteredForeground()
        assertTrue("no request of its own", transport.requests.isEmpty())
        client.track("tap")
        val batch = transport.batches().single()
        assertEquals(listOf("tap"), batch.list("events").short())
        assertEquals(1, batch.list("sessions").single().getInt("sessions"))
    }

    @Test
    fun `totals are sent until the server took them, once per flush and never queued`() {
        val transport = FakeTransport(net, net, net, net, net, 503)
        val client = client(transport)
        client.enteredForeground()
        client.track("tap")
        clock += 5_000
        client.enteredBackground()
        assertEquals("three tries for the event, one more from the queue", 4, transport.batches().size)
        assertFalse("sessions" in store.get("rh_queue")!!)

        client.flush()
        assertEquals("the totals alone", 0, transport.batches().last { it.has("sessions") }.getJSONArray("events").length())
        client.flush()
        client.flush()
        val before = transport.batches().size
        client.flush()
        assertEquals("the server has them", before, transport.batches().size)
        assertEquals(1, transport.sessions().map { it.toString() }.toSet().size)
    }

    @Test
    fun `totals a server refuses for good are not sent forever`() {
        val transport = FakeTransport(400)
        val client = client(transport)
        client.enteredForeground()
        client.enteredBackground()
        client.flush()
        assertEquals(1, transport.batches().size)
    }

    @Test
    fun `only the first batch of a flush carries the totals`() {
        val transport = FakeTransport(net, net, net)
        val client = client(transport)
        repeat(19) { client.track("tap") }
        client.enteredForeground()
        repeat(60) { client.track("tap") }
        assertTrue(transport.batches().count { it.has("sessions") } >= 1)
        val sizes = transport.batches().map { it.getJSONArray("events").length() }
        assertTrue("$sizes", sizes.all { it <= 50 })
    }

    @Test
    fun `the next launch sends what the last process left`() {
        client(FakeTransport()).enteredForeground()
        val transport = FakeTransport()
        client(transport).start()
        assertEquals(1, transport.sessions().single().getInt("sessions"))
    }

    @Test
    fun `sessions and the switch reach the disk while a request holds the thread up`() {
        val transport = FakeTransport()
        val network = HeldExecutor()
        val client = TestSupport.makeClient(transport, store, now = { clock }, executor = network, stateExecutor = { it.run() })
        client.start()
        client.enteredForeground()
        assertEquals("1/1/0", Sessions(store, { clock }).pending().single().numbers)
        clock += 9_000
        client.enteredBackground()
        assertEquals("1/1/9", Sessions(store, { clock }).pending().single().numbers)
        client.setAutomaticEventsEnabled(false)
        assertTrue(Sessions(store, { clock }).pending().isEmpty())
        assertFalse(AutomaticGate(Options(), store).enabled)
        network.go()
        assertTrue(transport.sessions().isEmpty())
    }

    // ── who ─────────────────────────────────────────────────────────────────

    @Test
    fun `a login keeps the record, a logout closes it`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.enteredForeground()
        val anonymous = client.appUserId()
        clock += 5_000
        client.enteredBackground()
        clock += 2_000
        client.enteredForeground()
        client.identify("user_42")
        clock += 5_000
        client.enteredBackground()
        clock += 60_000
        client.enteredForeground()
        client.reset()
        clock += 3_000
        client.enteredBackground()

        val sent = transport.sessions().map { it.getString("appUserId") to Triple(it.getInt("sessions"), it.getInt("cold"), it.getInt("seconds")) }
        assertEquals(anonymous to Triple(1, 1, 5), sent[0])
        assertEquals("user_42" to Triple(1, 1, 10), sent[1])
        assertEquals("user_42" to Triple(2, 1, 10), sent[2])
        assertEquals(client.appUserId() to Triple(1, 0, 3), sent[3])
        val keys = transport.sessions().map { it.getString("key") }
        assertEquals("one key until the logout", 1, keys.take(3).toSet().size)
        assertTrue(keys[3] != keys[0])
    }

    @Test
    fun `a guest who signs in keeps the record`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.identify("guest_1", Guest.YES)
        client.enteredForeground()
        clock += 60_000
        client.enteredBackground()
        clock += 1_000
        client.enteredForeground()
        client.identify("user_42")
        clock += 2_000
        client.enteredBackground()
        val sent = transport.sessions()
        assertEquals(listOf("guest_1" to 60, "user_42" to 62), sent.map { it.getString("appUserId") to it.getInt("seconds") })
        assertEquals(1, sent.map { it.getString("key") }.toSet().size)
    }

    @Test
    fun `at a login the events go before the identify and the totals after it`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.track("tap")
        client.enteredForeground()
        client.identify("user_42")
        assertEquals(listOf("events", "identify"), transport.requests.map { it.url.substringAfterLast('/') })
        assertTrue(transport.sessions().isEmpty())
        client.enteredBackground()
        assertEquals(listOf("events", "identify", "events"), transport.requests.map { it.url.substringAfterLast('/') })
        assertEquals("user_42", transport.sessions().single().getString("appUserId"))
    }

    @Test
    fun `a login that waited offline goes out before what came after it`() {
        val transport = FakeTransport(net, net, net)
        val client = client(transport)
        client.enteredForeground()
        client.identify("user_42")
        client.track("tap")
        val before = transport.requests.size
        client.enteredBackground()
        val sent = transport.requests.drop(before)
        assertEquals(listOf("identify", "events"), sent.map { it.url.substringAfterLast('/') })
        assertEquals("user_42", transport.sessions().single().getString("appUserId"))
    }

    @Test
    fun `totals stay as long as a login waits`() {
        val transport = FakeTransport(*IntArray(40) { net })
        val client = client(transport)
        client.enteredForeground()
        client.identify("user_42")
        client.track("tap")
        client.enteredBackground()
        // The events join the queue behind it, without the totals.
        assertTrue(transport.batches().isEmpty())
        val queued = RequestQueue(store).load()
        assertEquals(listOf(Payloads.IDENTIFY_PATH, Payloads.EVENTS_PATH), queued.map { it.path })
        assertFalse(JSONObject(queued.last().body).has("sessions"))
        assertEquals(1, Sessions(store, { clock }).pending().size)
    }

    @Test
    fun `another user closes the record, the same one does not`() {
        val client = client(FakeTransport(net, net, net, net, net, net, net, net, net, net, net, net))
        client.identify("a")
        client.enteredForeground()
        client.identify("a")
        clock += 14_000
        client.identify("b")
        clock += 2_000
        client.enteredBackground()
        val totals = Sessions(store, { clock }).pending()
        assertEquals(listOf("a 1/1/14", "b 1/1/2"), totals.map { "${it.appUserId} ${it.numbers}" })
        assertEquals(2, totals.map { it.key }.toSet().size)
    }

    // ── switches ────────────────────────────────────────────────────────────

    @Test
    fun `switching off throws away what waits, and keeps the app's own events`() {
        val transport = FakeTransport(net, net, net, net, net, net)
        val client = client(transport)
        client.enteredForeground()
        client.track("queued")
        client.recordAutomatic("rh_restore_finished", mapOf("ok" to true))
        client.flush()
        client.recordAutomatic("rh_purchase_started")
        client.track("buffered")
        client.recordAutomatic("rh_purchase_cancelled")

        client.setAutomaticEventsEnabled(false)
        client.recordAutomatic("rh_purchase_started")
        clock += 5_000
        client.enteredBackground()
        val sent = transport.batches().takeLast(2)
        assertEquals(listOf("buffered", "queued"), sent.flatMap { it.list("events") }.short())
        assertTrue(sent.none { it.has("sessions") })
        assertNull(store.get("rh_sessions"))
        assertNull(store.get("rh_queue"))
        assertNull(store.get("rh_event_buffer"))
    }

    @Test
    fun `a queued batch of nothing but automatic events goes as a whole`() {
        val client = client(FakeTransport(net, net, net, net))
        client.recordAutomatic("rh_purchase_started")
        client.flush()
        assertEquals(1, RequestQueue(store).load().size)
        client.setAutomaticEventsEnabled(false)
        assertTrue(RequestQueue(store).load().isEmpty())
    }

    @Test
    fun `switched off in the middle of a flush, nothing automatic follows`() {
        lateinit var client: HogClient
        val transport = object : Transport {
            val names = mutableListOf<List<String>>()
            override fun post(url: String, body: String, headers: Map<String, String>): Int {
                names.add(JSONObject(body).list("events").short())
                client.setAutomaticEventsEnabled(false)
                return 200
            }
        }
        val waiting = org.json.JSONArray()
        repeat(60) { waiting.put(JSONObject().put("id", "$it").put("name", if (it < 55) "tap" else "rh_purchase_started").put("at", 1).put("appUserId", "u")) }
        store.put("rh_event_buffer", waiting.toString())
        val executor = HeldExecutor()
        client = HogClient(
            options = Options(baseUrl = "https://example.test", logLevel = LogLevel.SILENT),
            device = DeviceInfo("com.example.app"), store = store, transport = transport, executor = executor,
            logSink = { }, eventFlushDelayMs = -1, enrollmentExecutor = { it.run() },
            messageFiles = MessageFiles(MemoryKept(), MemoryKept()),
        )
        client.flush()
        executor.go()
        assertEquals(listOf(List(50) { "tap" }, List(5) { "tap" }), transport.names)
    }

    /** The first attempt has left already. The next one goes without what was taken back. */
    @Test
    fun `a no reaches a request that waits for its next attempt`() {
        for (agreesAgain in listOf(false, true)) {
            val store = MemoryStore()
            val transport = FakeTransport(503)
            val network = HeldExecutor()
            val client = TestSupport.makeClient(transport, store, now = { clock }, executor = network, stateExecutor = { it.run() })
            client.enteredForeground()
            client.track("tap")
            client.recordAutomatic("rh_restore_finished")
            client.flush()
            transport.onPost = {
                if (transport.requests.size == 1) {
                    client.setAutomaticEventsEnabled(false)
                    if (agreesAgain) client.setAutomaticEventsEnabled(true)
                }
            }
            network.go()

            assertEquals(listOf(listOf("tap", "rh_restore_finished"), listOf("tap")), transport.batches().map { it.list("events").short() })
            assertEquals(listOf(1, 0), transport.batches().map { it.list("sessions").size })
            assertNull(store.get("rh_event_buffer"))
            assertEquals("new totals wait", if (agreesAgain) 1 else 0, Sessions(store, { clock }).pending().size)
        }
    }

    /** The process may end before the queue is cleaned up, so they are not even written to it. */
    @Test
    fun `a no during the last attempt reaches what is queued`() {
        val queued = mutableListOf<String>()
        val store = object : KeyValueStore by store {
            override fun put(key: String, value: String?) {
                if (key == "rh_queue" && value != null) queued += value
                this@AutomaticEventsTest.store.put(key, value)
            }
        }
        val transport = FakeTransport(net, net, net)
        val network = HeldExecutor()
        val client = TestSupport.makeClient(transport, store, now = { clock }, executor = network)
        client.track("tap")
        client.recordAutomatic("rh_restore_finished")
        client.flush()
        transport.onPost = { if (transport.requests.size == 3) client.setAutomaticEventsEnabled(false) }
        network.go()
        val both = listOf("tap", "rh_restore_finished")
        assertEquals(listOf(both, both, both, listOf("tap")), transport.batches().map { it.list("events").short() })
        assertTrue(queued.isNotEmpty() && queued.none { "rh_restore_finished" in it })
    }

    @Test
    fun `nothing is left of a request that waits`() {
        val transport = FakeTransport(net, net)
        val network = HeldExecutor()
        val client = TestSupport.makeClient(transport, store, now = { clock }, executor = network)
        client.recordAutomatic("rh_restore_finished")
        client.flush()
        transport.onPost = { client.setAutomaticEventsEnabled(false) }
        network.go()
        assertEquals(1, transport.requests.size)
        assertNull(store.get("rh_event_buffer"))
        assertNull(store.get("rh_queue"))
    }

    /** It waits for a new token here. */
    @Test
    fun `a no reaches a batch from the queue that waits`() {
        for (agreesAgain in listOf(false, true)) {
            val store = MemoryStore()
            TestSupport.makeClient(FakeTransport(net, net, net, net), store).apply {
                track("tap")
                recordAutomatic("rh_restore_finished")
                flush()
            }
            assertEquals(1, RequestQueue(store).load().size)

            store.put("rh_device_token", "dt_old")
            val transport = FakeTransport(401)
            val network = HeldExecutor()
            val client = TestSupport.makeClient(transport, store, executor = network, integrity = FakeIntegrityService())
            client.flush()
            transport.onPost = {
                if (transport.requests.size == 1) {
                    client.setAutomaticEventsEnabled(false)
                    if (agreesAgain) client.setAutomaticEventsEnabled(true)
                }
            }
            network.go()
            assertEquals("Bearer dt_old", transport.requests.first().headers["Authorization"])
            assertEquals(listOf(listOf("tap", "rh_restore_finished"), listOf("tap")), transport.batches().map { it.list("events").short() })
            assertNull(store.get("rh_queue"))
        }
    }

    @Test
    fun `what waits for its turn when somebody says no is not recorded after a yes`() {
        val transport = FakeTransport()
        val network = HeldExecutor()
        val client = TestSupport.makeClient(transport, store, now = { clock }, executor = network)
        client.track("tap")
        client.flush()
        transport.onPost = {
            if (transport.requests.size == 1) {
                client.recordAutomatic("rh_restore_finished")
                client.setAutomaticEventsEnabled(false)
                client.setAutomaticEventsEnabled(true)
                client.recordAutomatic("rh_purchase_cancelled")
            }
        }
        network.go()
        client.flush()
        network.go()
        assertEquals(listOf("tap", "rh_purchase_cancelled"), transport.events().short())
    }

    /** An app that calls `configure()` again has two clients for a while, and only the second one hears it. */
    @Test
    fun `a no reaches a request of the client before`() {
        val transport = FakeTransport(503)
        val network = HeldExecutor()
        val refusals = Refusals()
        val (first, second) = List(2) {
            TestSupport.makeClient(transport, store, now = { clock }, executor = network, refusals = refusals)
        }
        first.track("tap")
        first.recordAutomatic("rh_restore_finished")
        first.flush()
        transport.onPost = {
            if (transport.requests.size == 1) {
                second.setAutomaticEventsEnabled(false)
                second.setAutomaticEventsEnabled(true)
                second.recordAutomatic("rh_purchase_cancelled")
            }
        }
        network.go()
        assertEquals(listOf(listOf("tap", "rh_restore_finished"), listOf("tap")), transport.batches().map { it.list("events").short() })
        // The timer of the first one takes nothing away that is new.
        first.flush()
        network.go()
        assertEquals(listOf("rh_purchase_cancelled"), transport.batches().last().list("events").short())
    }

    @Test
    fun `off and on again still throws away, and records from then on`() {
        val transport = FakeTransport()
        val busy = HeldExecutor()
        val client = TestSupport.makeClient(transport, store, now = { clock }, executor = busy)
        client.enteredForeground()
        client.recordAutomatic("rh_restore_finished", mapOf("ok" to true))
        clock += 10_000
        client.setAutomaticEventsEnabled(false)
        client.recordAutomatic("rh_purchase_started")
        clock += 10_000
        client.setAutomaticEventsEnabled(true)
        client.recordAutomatic("rh_purchase_cancelled")
        clock += 10_000
        client.enteredBackground()
        busy.go()
        assertEquals(listOf("rh_purchase_cancelled"), transport.events().short())
        assertEquals("a new record", 1, transport.sessions().map { it.getString("key") }.toSet().size)
    }

    @Test
    fun `the switch is told to whoever watches the system`() {
        val heard = mutableListOf<Boolean>()
        client(FakeTransport(), onAutomaticEvents = { heard.add(it) }).apply {
            start()
            setAutomaticEventsEnabled(false)
        }
        client(FakeTransport(), onAutomaticEvents = { heard.add(it) }).apply {
            start()
            setAutomaticEventsEnabled(true)
        }
        assertEquals(listOf(true, false, false, true), heard)
    }

    @Test
    fun `switched on while the app is on screen counts from then on`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.setAutomaticEventsEnabled(false)
        client.start()
        client.enteredForeground()
        clock += 60_000
        client.setAutomaticEventsEnabled(true)
        clock += 7_000
        client.enteredBackground()
        val session = transport.sessions().single()
        assertEquals(listOf(1, 1, 7), listOf("sessions", "cold", "seconds").map { session.getInt(it) })
    }

    @Test
    fun `an app update that leaves groups out sends nothing of them any more`() {
        client(FakeTransport()).apply {
            enteredForeground()
            recordAutomatic("rh_restore_finished", mapOf("ok" to true))
            recordAutomatic("rh_permission_answered", mapOf("permission" to "push", "answer" to "allowed", "where" to "prompt"))
            track("tap")
        }
        val transport = FakeTransport()
        client(transport, groups = setOf(AutomaticEvent.PURCHASES)).start()
        assertEquals(listOf("""rh_restore_finished {"ok":true}""", "tap"), transport.events().short())
        assertTrue(transport.sessions().isEmpty())
    }

    @Test
    fun `the server's list is read from the open ping and remembered`() {
        val transport = FakeTransport().apply { bodies.add("""{"ok":true,"automaticOff":["rh_session","rh_restore_finished"]}""") }
        client(transport).apply {
            sendDailyOpen()
            enteredForeground()
            recordAutomatic("rh_restore_finished", mapOf("ok" to true))
            recordAutomatic("rh_purchase_started")
            enteredBackground()
        }
        assertEquals(listOf("rh_purchase_started"), transport.events().short())
        assertTrue(transport.sessions().isEmpty())

        val next = FakeTransport()
        client(next).apply {
            recordAutomatic("rh_restore_finished", mapOf("ok" to true))
            flush()
        }
        assertTrue("also in the next process", next.requests.isEmpty())
    }

    @Test
    fun `nobody has to watch for what the server's list stops`() {
        val all = AutomaticEvent.values().toSet()
        val names = all.flatMap { it.names.asList() }
        val transport = FakeTransport()

        /** What the launch after the one that got [list] watches for. */
        fun watched(list: String, groups: Set<AutomaticEvent> = all): List<String> {
            transport.bodies.add("""{"ok":true,"automaticOff":$list}""")
            client(transport).run {
                track("tap")
                flush()
            }
            return client(FakeTransport(), groups = groups).let { next -> names.filter(next::mayRecord) }
        }
        assertEquals(names, watched("[]"))
        assertEquals(emptyList<String>(), watched("""["*"]"""))
        assertEquals(names - "rh_content_copied", watched("""["rh_content_copied"]"""))
        assertEquals(
            "three of them travel with the sessions",
            names - setOf("rh_session", "rh_widgets", "rh_screens", "rh_launch_time"),
            watched("""["rh_session"]"""),
        )
        assertEquals("nor for what the app did not ask for", listOf("rh_content_copied"), watched("[]", setOf(AutomaticEvent.COPIES)))
    }

    @Test
    fun `what the server switched off is not sent any more, and totals wait`() {
        val transport = FakeTransport(net, net, net, net)
        val client = client(transport)
        client.enteredForeground()
        client.recordAutomatic("rh_purchase_started")
        client.recordAutomatic("rh_restore_finished", mapOf("ok" to true))
        client.track("queued")
        client.flush()
        client.recordAutomatic("rh_purchase_started")
        client.recordAutomatic("rh_restore_finished", mapOf("ok" to false))
        transport.bodies.add("""{"ok":true,"automaticOff":["rh_purchase_started","rh_session"]}""")
        client.sendDailyOpen()
        val before = transport.batches().size
        client.enteredBackground()
        val sent = transport.batches().drop(before)
        assertEquals(
            listOf("""rh_restore_finished {"ok":false}""", """rh_restore_finished {"ok":true}""", "queued"),
            sent.flatMap { it.list("events") }.short(),
        )
        assertTrue(sent.none { it.has("sessions") })

        transport.bodies.add("""{"ok":true,"automaticOff":[]}""")
        client.track("tap")
        client.flush()
        assertTrue("the answer comes after the batch", transport.sessions().size == 3)
        client.flush()
        assertEquals("they were kept", 4, transport.sessions().size)
    }

    @Test
    fun `a list that arrives with a batch leaves nothing half done`() {
        val waiting = org.json.JSONArray()
        repeat(60) { waiting.put(JSONObject().put("id", "$it").put("name", if (it % 2 == 0) "tap" else "rh_purchase_started").put("at", 1).put("appUserId", "u")) }
        store.put("rh_event_buffer", waiting.toString())
        val transport = FakeTransport()
        transport.bodies.add("""{"ok":true,"automaticOff":["*"]}""")
        client(transport).flush()
        assertEquals(listOf(50, 5), transport.batches().map { it.list("events").size })
        assertEquals(listOf("tap"), transport.batches().last().list("events").short().distinct())

        // The same with a batch from the queue: delivered once, and out of the queue.
        store.put("rh_automatic_server_off", null)
        val batch = JSONObject().put("bundleId", "b").put("events", org.json.JSONArray(listOf(
            JSONObject().put("id", "a").put("name", "tap"), JSONObject().put("id", "b").put("name", "rh_purchase_started"),
        )))
        repeat(2) { RequestQueue(store).append(PendingRequest(Payloads.EVENTS_PATH, batch.put("n", it).toString())) }
        val next = FakeTransport()
        next.bodies.add("""{"ok":true,"automaticOff":["*"]}""")
        client(next).flush()
        assertEquals(listOf(2, 1), next.batches().map { it.list("events").size })
        assertTrue(RequestQueue(store).load().isEmpty())
    }

    @Test
    fun `the server's list is read from a batch, also from a queued one`() {
        val transport = FakeTransport(net, net, net, net, 200, 200, 200)
        val client = client(transport)
        client.track("tap")
        client.flush()
        transport.bodies.add("""{"ok":true,"automaticOff":["*"]}""")
        client.flush()
        client.recordAutomatic("rh_purchase_started")
        client.track("tap")
        transport.bodies.add("""{"ok":true}""")
        client.flush()
        client.recordAutomatic("rh_purchase_started")
        client.track("tap")
        transport.bodies.add("""{"ok":true,"automaticOff":[]}""")
        client.flush()
        client.recordAutomatic("rh_purchase_started")
        client.flush()
        assertEquals(1, transport.events().short().count { it == "rh_purchase_started" })
        assertEquals("rh_purchase_started", transport.events().short().last())
    }

    @Test
    fun `answers that are no JSON or no success change nothing`() {
        val transport = FakeTransport(200, 400, 200)
        transport.bodies.addAll(listOf("<html>", """{"automaticOff":["*"]}""", """{"automaticOff":"*"}"""))
        val client = client(transport)
        repeat(3) {
            client.track("tap")
            client.flush()
        }
        client.recordAutomatic("rh_purchase_started")
        client.flush()
        assertEquals("rh_purchase_started", transport.events().short().last())
    }

    @Test
    fun `the server stops a session that is running and lets it go on`() {
        val transport = FakeTransport()
        val client = client(transport)
        client.enteredForeground()
        clock += 5_000
        transport.bodies.add("""{"ok":true,"automaticOff":["rh_session"]}""")
        client.sendDailyOpen()
        clock += 100_000
        transport.bodies.add("""{"ok":true,"automaticOff":[]}""")
        client.track("tap")
        client.flush()
        clock += 5_000
        client.enteredBackground()
        val last = transport.sessions().last()
        assertEquals(listOf(1, 1, 10), listOf("sessions", "cold", "seconds").map { last.getInt(it) })
    }

    @Test
    fun `fifty of one name per day, whoever reports them`() {
        val transport = FakeTransport()
        val client = client(transport)
        repeat(60) { client.recordAutomatic("rh_restore_finished", mapOf("ok" to true)) }
        client.flush()
        assertEquals(50, transport.events().size)
    }

    // ── what the capture saw ────────────────────────────────────────────────

    private val everything = AutomaticEvent.values().toSet()

    private fun waiting() = Sessions(store, { clock }).pending().map { it.extras.toString() }

    @Test
    fun `widgets and launches go into the totals, all else is an event`() {
        val transport = FakeTransport()
        client(transport, groups = everything).apply {
            start()
            enteredForeground()
            recordCaptured("rh_widgets", mapOf("count" to 2), clock)
            recordCaptured("rh_launch_time", mapOf("ms" to 840L), clock)
            recordCaptured("rh_content_copied", emptyMap(), clock)
            clock += 5_000
            enteredBackground()
        }
        assertEquals(listOf("rh_content_copied"), transport.events().short())
        val session = transport.sessions().single()
        assertEquals(listOf(5, 2, 1, 840), listOf("seconds", "widgets", "launches", "launchMs").map { session.getInt(it) })
    }

    @Test
    fun `a crash keeps the time it happened, and counts for the day it is told`() {
        val transport = FakeTransport()
        val yesterday = clock - 86_400_000L
        client(transport, groups = everything).apply {
            repeat(49) { recordAutomatic("rh_content_copied") }
            recordCaptured("rh_app_crashed", mapOf("version" to "2.1.0"), yesterday)
            repeat(5) { recordAutomatic("rh_content_copied") }
            flush()
        }
        assertEquals(50, transport.events().count { it.getString("name") == "rh_content_copied" })
        val crash = transport.events().single { it.getString("name") == "rh_app_crashed" }
        assertEquals(yesterday, crash.getLong("at"))
        assertEquals("""{"version":"2.1.0"}""", crash.getJSONObject("properties").toString())
    }

    @Test
    fun `what the app did not ask for is not recorded, whoever reports it`() {
        val transport = FakeTransport()
        client(transport).apply {
            start()
            enteredForeground()
            screen("Home")
            screens { resumed(1, "MainActivity") }
            recordCaptured("rh_widgets", mapOf("count" to 1), clock)
            recordCaptured("rh_launch_time", mapOf("ms" to 840L), clock)
            recordCaptured("rh_app_crashed", emptyMap(), clock)
            recordCaptured("rh_content_copied", emptyMap(), clock)
            enteredBackground()
        }
        assertTrue(transport.events().isEmpty())
        assertEquals(1, transport.sessions().single().getInt("widgets"))
        assertFalse(transport.sessions().single().has("screens"))
        assertFalse(transport.sessions().single().has("launches"))
    }

    @Test
    fun `without sessions there is nothing to carry the rest`() {
        val transport = FakeTransport()
        client(transport, groups = everything - AutomaticEvent.SESSIONS).apply {
            start()
            enteredForeground()
            screen("Home")
            recordCaptured("rh_widgets", mapOf("count" to 1), clock)
            enteredBackground()
        }
        assertTrue(transport.requests.isEmpty())
        assertNull(store.get("rh_sessions"))
    }

    @Test
    fun `the server switches off parts of the totals alone, and back on`() {
        val transport = FakeTransport()
        val client = client(transport, groups = everything)
        client.start()
        client.enteredForeground()
        client.recordCaptured("rh_widgets", mapOf("count" to 2), clock)
        client.recordCaptured("rh_launch_time", mapOf("ms" to 840L), clock)
        client.screen("Home")
        assertEquals(listOf("widgets=2 launches=1/840 screens={Home=1/0}"), waiting())

        transport.bodies.add("""{"ok":true,"automaticOff":["rh_screens","rh_widgets"]}""")
        client.sendDailyOpen()
        assertEquals("what waited is gone", listOf("launches=1/840"), waiting())
        client.screen("Paywall")
        client.recordCaptured("rh_widgets", mapOf("count" to 3), clock)
        transport.bodies.add("""{"ok":true}""")
        client.enteredBackground()
        val sent = transport.sessions().last()
        assertEquals(listOf(false, false, true), listOf("widgets", "screens", "launches").map { sent.has(it) })

        clock += 1_000
        client.enteredForeground()
        client.track("tap")
        transport.bodies.add("""{"ok":true,"automaticOff":[]}""")
        client.flush()
        assertEquals("what is known counts again", listOf("widgets=3 launches=1/840 screens={Paywall=1/0}"), waiting())
    }

    @Test
    fun `switching off forgets all of it, and switching on begins with the screen that is showing`() {
        val client = client(FakeTransport(), groups = everything)
        client.start()
        client.enteredForeground()
        client.recordCaptured("rh_widgets", mapOf("count" to 2), clock)
        client.screen("Home")
        client.setAutomaticEventsEnabled(false)
        client.screen("Settings")
        client.recordCaptured("rh_launch_time", mapOf("ms" to 840L), clock)
        assertNull(store.get("rh_sessions"))
        client.setAutomaticEventsEnabled(true)
        assertEquals(listOf("screens={Settings=1/0}"), waiting())
    }

    // ── opens from outside ──────────────────────────────────────────────────

    private val acme = OwnApp("com.acme.notes", linkDomains = { listOf("acme.com", "*.acme.link") })

    /** What [work] records in an app that opens links to acme.com. */
    private fun opened(work: HogClient.() -> Unit): List<String> {
        val transport = FakeTransport()
        client(transport, app = acme).apply(work).flush()
        return transport.events().map { event ->
            val properties = event.getJSONObject("properties")
            event.getString("name") + properties.keySet().sorted().joinToString("") { " $it=${properties.get(it)}" }
        }
    }

    @Test
    fun `a notification says what is known about it`() {
        assertEquals(
            listOf(
                "rh_notification_opened button=false cold=true remote=true",
                "rh_notification_opened cold=false",
                "rh_notification_opened button=true cold=false remote=false",
            ),
            opened {
                notificationOpened(cold = true, remote = true, button = false)
                notificationOpened(cold = true, remote = null, button = null)
                clock += 5_000
                notificationOpened(cold = false, remote = null, button = null)
                clock += 5_000
                notificationOpened(cold = false, remote = false, button = true)
            },
        )
    }

    @Test
    fun `a link says its domain only when it is the app's own`() {
        assertEquals(
            listOf(
                "rh_opened_from_link campaign=spring cold=true host=acme.com kind=web source=mail",
                "rh_opened_from_link cold=false host=acme.link kind=web",
                "rh_opened_from_link cold=false kind=web",
                "rh_opened_from_link cold=false kind=app source=qr",
            ),
            opened {
                for ((i, address) in listOf(
                    "https://acme.com/orders/81?utm_source=mail&utm_campaign=spring",
                    "https://globex.acme.link/a",
                    "https://example.com/private",
                    "acme://orders/81?utm_source=qr",
                ).withIndex()) {
                    openedFromLink(address, cold = i == 0)
                    clock += 5_000
                }
            },
        )
    }

    @Test
    fun `links that are no open from outside are not recorded`() {
        assertEquals(
            listOf("rh_notification_opened cold=true"),
            opened {
                openedFromLink("acme://auth?code=1&state=2", cold = false, activity = "com.acme.notes.MainActivity")
                openedFromLink("content://media/1", cold = true)
                openedFromLink("acme://paid", cold = false, activity = "com.stripe.android.StripeBrowserLauncherActivity")
                notificationOpened(cold = true, remote = null, button = null)
                openedFromLink("https://acme.com/orders/81", cold = true, activity = "com.acme.notes.MainActivity")
            },
        )
        assertEquals(
            listOf("rh_opened_from_link cold=true host=acme.com kind=web"),
            opened { openedFromLink("https://acme.com", cold = true, activity = "com.acme.notes.LinkActivity") },
        )
    }

    @Test
    fun `nobody looks at a link when links are off`() {
        var asked = 0
        val app = OwnApp("com.acme.notes", linkDomains = { asked++; emptyList() })
        val transport = FakeTransport()
        client(transport, groups = AutomaticEvent.STANDARD - AutomaticEvent.LINKS, app = app).apply {
            openedFromLink("https://acme.com", cold = true)
            flush()
        }
        assertTrue(transport.requests.isEmpty())
        assertEquals(0, asked)
    }

    @Test
    fun `sign-ins have the names the server knows`() {
        assertEquals(
            listOf("google", "apple", "facebook", "microsoft", "github", "x", "discord", "passkey", "other"),
            SignInProvider.values().map { it.wire },
        )
        assertEquals(listOf("finished", "cancelled", "failed"), SignInResult.values().map { it.wire })
    }

    // ── purchases ───────────────────────────────────────────────────────────

    @Test
    fun `an outcome without a product gets the one that was started last`() {
        assertEquals(
            listOf(
                """rh_purchase_started {"product":"pro_yearly"}""",
                """rh_purchase_cancelled {"product":"pro_yearly"}""",
                """rh_purchase_cancelled {"product":"other"}""",
                """rh_purchase_failed {"reason":"network","product":"pro_yearly"}""",
            ),
            recorded {
                purchaseStarted("pro_yearly")
                purchaseAnswered(null, 1)
                purchaseAnswered("other", 1)
                purchaseAnswered(null, 12)
            },
        )
    }

    @Test
    fun `a started purchase lends its product for half an hour`() {
        assertEquals(
            listOf("""rh_purchase_started {"product":"a"}""", """rh_purchase_cancelled {"product":"a"}""", "rh_purchase_cancelled"),
            recorded {
                purchaseStarted("a")
                clock += 30 * 60_000L
                purchaseAnswered(null, 1)
                clock += 1
                purchaseAnswered(null, 1)
            },
        )
    }

    @Test
    fun `a later purchase without a product does not borrow an older one`() {
        assertEquals(
            listOf("""rh_purchase_started {"product":"a"}""", "rh_purchase_started", "rh_purchase_cancelled"),
            recorded {
                purchaseStarted("a")
                purchaseStarted(null)
                purchaseAnswered(null, 1)
            },
        )
    }

    @Test
    fun `the listener and the app about the same purchase count once`() {
        val listener = PurchaseEnds.Source.LISTENER
        assertEquals(
            listOf(
                """rh_purchase_cancelled {"product":"a"}""",
                "rh_purchase_cancelled",
                """rh_purchase_cancelled {"product":"a"}""",
                """rh_purchase_cancelled {"product":"b"}""",
                """rh_purchase_cancelled {"product":"a"}""",
            ),
            recorded {
                // One knows the product, the other does not.
                purchaseAnswered("a", 1, listener)
                purchaseAnswered(null, 1)
                purchaseAnswered(null, 1, listener)
                purchaseAnswered("a", 1)
                // Two products are two purchases, and so is one half a minute later.
                purchaseAnswered("a", 1, listener)
                purchaseAnswered("b", 1)
                clock += 30_001
                purchaseAnswered("a", 1)
            },
        )
    }

    @Test
    fun `each report answers for one echo`() {
        assertEquals(
            List(2) { """rh_purchase_cancelled {"product":"a"}""" },
            recorded {
                repeat(2) {
                    purchaseAnswered("a", 1, PurchaseEnds.Source.LISTENER)
                    purchaseAnswered("a", 1)
                }
            },
        )
    }

    @Test
    fun `a purchase that went through is not recorded`() {
        assertTrue(recorded { purchaseAnswered("pro_yearly", 0) }.isEmpty())
    }

    @Test
    fun `a product ID the server would refuse is left out`() {
        val long = "a".repeat(191)
        assertEquals(
            listOf("com.example.pro:monthly", "pro", long),
            listOf("com.example.pro:monthly", "  pro\n", long).map { EventRules.productId(it) },
        )
        for (bad in listOf(null, "", "  ", "pro yearly", "größe", "a".repeat(192))) assertNull(bad, EventRules.productId(bad))
        assertEquals(listOf("rh_purchase_started"), recorded { purchaseStarted("pro yearly") })
    }

    @Test
    fun `switching off forgets the product too`() {
        assertEquals(
            listOf("rh_purchase_cancelled"),
            recorded {
                purchaseStarted("a")
                setAutomaticEventsEnabled(false)
                setAutomaticEventsEnabled(true)
                purchaseAnswered(null, 1)
            },
        )
    }
}
