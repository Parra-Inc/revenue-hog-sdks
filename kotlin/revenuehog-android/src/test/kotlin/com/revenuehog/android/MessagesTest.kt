package com.revenuehog.android

import com.revenuehog.android.messages.MessageFiles
import com.revenuehog.android.messages.MessageHub
import com.revenuehog.android.messages.MessageNews
import com.revenuehog.android.messages.MessageThreads
import com.revenuehog.android.messages.Messages
import com.revenuehog.android.messages.MessagesModel
import com.revenuehog.android.messages.endOf
import com.revenuehog.android.messages.of
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.concurrent.Executor

class MessagesTest {
    private var clock = 1_798_884_000_000L
    private val store = MemoryStore()
    private val keys = MemoryKept()
    private val outgoing = MemoryKept()
    private val files = MessageFiles(keys, outgoing)

    /** Requests go out when a test says so, as they do beside the calls in an app. */
    private val sending = HeldExecutor()
    private val asking = HeldExecutor()

    /** In how many ms the outbox wants to try again by itself. */
    private var nextTry: Long? = null

    private fun client(
        transport: Transport, hub: MessageHub = MessageHub(), isInFront: Boolean = true,
        files: MessageFiles = this.files, executor: Executor = Executor { it.run() }, stateExecutor: Executor = executor,
    ) = TestSupport.makeClient(
        transport, store, now = { clock }, messageFiles = files, messageHub = hub, isInFront = { isInFront },
        executor = executor, stateExecutor = stateExecutor,
        messageThreads = MessageThreads(sending, asking) { ms, _ ->
            nextTry = ms
            { nextTry = null }
        },
    )

    private fun go() {
        sending.go()
        asking.go()
        sending.go()
    }

    private fun <T> HogClient.ask(work: Messages.() -> T): T {
        var result: T? = null
        withMessages { result = work() }
        @Suppress("UNCHECKED_CAST")
        return result as T
    }

    private fun HogClient.send(text: String, thread: String? = null, kind: FeedbackKind? = null): SendMessageResult {
        var result: SendMessageResult? = null
        withMessages { send(text, thread, kind) { result = it } }
        go()
        return result!!
    }

    private fun HogClient.sendAgain() {
        withMessages { sendAgain() }
        go()
    }

    private fun HogClient.askForThreads(): MessagesResult<List<MessageThread>> {
        var result: MessagesResult<List<MessageThread>>? = null
        withMessages { threads { result = it } }
        go()
        return result!!
    }

    private fun HogClient.askForMessages(thread: String): MessagesResult<List<ThreadMessage>> {
        var result: MessagesResult<List<ThreadMessage>>? = null
        withMessages { messages(thread) { result = it } }
        go()
        return result!!
    }

    private val HogClient.news: MessageNews get() = ask { news() }
    private val MessageNews.texts: Map<String, List<String>> get() = messages.mapValues { (_, all) -> all.map { it.text } }
    private val MessageNews.states: List<MessageState> get() = messages.values.single().map { it.state }

    private fun told(seq: Int, author: String, body: String, clientId: String? = null, deleted: Boolean = false) =
        JSONObject().put("id", "m$seq").put("seq", seq).put("author", author).put("body", body)
            .put("at", "2027-01-02T09:0$seq:00.000Z").put("deleted", deleted).put("clientId", clientId ?: JSONObject.NULL)
            .toString()

    private fun list(vararg threads: String) =
        """{"ok":true,"on":true,"replies":true,"team":"Acme","threads":[${threads.joinToString(",")}]}"""

    private fun thread(id: String, rev: Int, seen: Int = 0, unread: Int = 0, last: String) =
        """{"id":"$id","rev":$rev,"seenSeq":$seen,"unread":$unread,"last":$last}"""

    private fun newsBody(rev: Int, vararg messages: String, seen: Int = 0) =
        """{"ok":true,"on":true,"replies":true,"rev":$rev,"seenSeq":$seen,"messages":[${messages.joinToString(",")}]}"""

    // ── the screen ──────────────────────────────────────────────────────────

    private fun model(client: HogClient?, hub: MessageHub) =
        MessagesModel(hub, { client }, { it() }, { _, _ -> { } }, { clock }).also { it.start() }

    @Test
    fun `the screen knows a message at once`() {
        val hub = MessageHub()
        val server = Server().apply { isOffline = true }
        val model = model(client(server, hub), hub)
        var thread: String? = null
        model.send("Hello", null, null) { thread = it }
        // Nothing has gone out yet.
        assertTrue(server.requests.isEmpty())
        assertEquals(listOf("Hello"), model.messages(thread).map { it.text })
        assertTrue(model.isThere(thread!!))
        assertFalse(model.isMissing(thread!!))
        model.send("  ", null, null) { assertNull(it) }
    }

    @Test
    fun `the next person sees no draft`() {
        val hub = MessageHub()
        val client = client(Server(), hub)
        val model = model(client, hub)
        client.identify("u1")
        var thread: String? = null
        model.send("Mine", null, null) { thread = it }
        go()
        val person = model.person
        model.setDraft(thread, "Not yet sent")
        assertEquals("Not yet sent", model(client, hub).draft(thread))
        client.reset()
        assertEquals("", model.draft(thread))
        assertTrue(model.news.threads.isEmpty())
        assertFalse(person == model.person)
    }

    @Test
    fun `the screen asks for what is open, and for nothing behind it`() {
        val hub = MessageHub()
        val server = Server().apply { list = list(thread("t1", 1, last = told(1, "customer", "Hi"))) }
        val client = client(server, hub)
        var pauses = 0
        var next: (() -> Unit)? = null
        val model = MessagesModel(hub, { client }, { it() }, { _, task ->
            pauses++
            next = task;
            { next = null }
        }, { clock })
        model.start()
        model.askAbout(MessagesModel.Subject(null))
        model.askAbout(MessagesModel.Subject(null))
        go()
        assertEquals(listOf("/threads"), server.paths)
        next!!()
        go()
        assertEquals(listOf("/threads", "/threads"), server.paths)
        model.askAbout(MessagesModel.Subject("t1"))
        assertNull(next)
        go()
        assertEquals("/threads/messages", server.paths.last())
        model.stop()
        assertNull(next)
        assertEquals(3, pauses)
    }

    @Test
    fun `without the SDK the screen says that nothing could be loaded`() {
        val model = model(null, MessageHub())
        model.ask(MessagesModel.Subject(null))
        assertTrue(model.failed)
        model.send("Hi", null, null) { assertNull(it) }
    }

    // ── writing ─────────────────────────────────────────────────────────────

    @Test
    fun `the first message begins a thread`() {
        val server = Server()
        val client = client(server)
        assertEquals(SendMessageResult.Sent("t1"), client.send("  It crashes  ", kind = FeedbackKind.BUG))

        val request = server.requests.last()
        assertEquals("https://example.test/api/sdk/v1/messages", request.url)
        assertEquals("It crashes", request.json.getString("message"))
        assertEquals("bug", request.json.getString("kind"))
        assertFalse(request.json.has("threadId"))
        assertEquals("2.1.0", request.json.getJSONObject("metadata").getString("appVersion"))
        assertEquals(43, request.headers.getValue(KEY_HEADER).length)
        assertTrue(files.outbox.load().isEmpty())
        assertEquals("", outgoing.text)

        // The next one goes into the same thread with the same key.
        assertEquals(SendMessageResult.Sent("t1"), client.send("Again", "t1", FeedbackKind.IDEA))
        val next = server.requests.last()
        assertEquals("t1", next.json.getString("threadId"))
        assertFalse(next.json.has("metadata"))
        assertFalse(next.json.has("kind"))
        assertEquals(request.headers[KEY_HEADER], next.headers[KEY_HEADER])
    }

    @Test
    fun `what is not sent`() {
        val server = Server()
        val client = client(server)
        for (text in listOf("", " \n ", "a".repeat(5_001), "👩‍👩‍👧".repeat(700))) {
            assertTrue(text, client.send(text) is SendMessageResult.Rejected)
        }
        assertTrue(server.requests.isEmpty())
        assertEquals(SendMessageResult.Sent("t1"), client.send("a".repeat(5_000)))
    }

    @Test
    fun `without a connection it waits and goes out when the app is opened`() {
        val offline = client(Server().apply { isOffline = true })
        val thread = (offline.send("Hi") as SendMessageResult.Queued).threadId
        assertTrue(thread.startsWith("new:"))
        assertEquals(listOf(thread), offline.news.threads.map { it.id })
        assertEquals(listOf(MessageState.SENDING), offline.news.states)
        assertEquals(2_000L, nextTry)
        offline.retire()
        assertNull(nextTry)

        // The app was ended, and starts again a day later.
        clock += 86_400_000
        val server = Server()
        val next = client(server)
        next.enteredForeground()
        go()
        assertEquals(listOf("Hi"), server.written.map { it.json.getString("message") })
        assertEquals(listOf("t1"), next.news.threads.map { it.id })
        assertEquals(listOf(MessageState.SENT), next.news.states)
        assertEquals("t1", next.news.renamed.endOf(thread))
    }

    /** Two that were written offline belong together. */
    @Test
    fun `the second message of a thread that is not there yet`() {
        val server = Server().apply { isOffline = true }
        val client = client(server)
        val thread = (client.send("One") as SendMessageResult.Queued).threadId
        client.send("Two", thread)
        server.isOffline = false
        client.sendAgain()
        val sent = server.written.takeLast(2).map { it.json }
        assertEquals(listOf("One", "Two"), sent.map { it.getString("message") })
        assertEquals(listOf("", "t1"), sent.map { it.optString("threadId") })
        assertEquals(mapOf("t1" to listOf("One", "Two")), client.news.texts)
        assertEquals(1, client.news.threads.size)
    }

    @Test
    fun `the server says when`() {
        val server = Server().apply { says = TransportResponse(429, "", retryAfter = 3_600) }
        val client = client(server)
        assertTrue(client.send("Hi") is SendMessageResult.Queued)
        client.sendAgain()
        assertEquals(1, server.written.size)
        assertEquals(listOf(MessageState.WAITING), client.news.states)
        clock += 3_601_000
        client.sendAgain()
        assertEquals(2, server.written.size)
    }

    @Test
    fun `seconds that make no sense`() {
        assertEquals(60L, retryAfter(" 60 "))
        assertEquals(0L, retryAfter("-5"))
        assertEquals(365 * 86_400L, retryAfter("9223372036854775807"))
        for (header in listOf(null, "", "Infinity", "NaN", "1.5", "Sat, 02 Jan 2027 10:00:00 GMT")) assertNull(retryAfter(header))
    }

    @Test
    fun `an app that takes no messages keeps the text`() {
        val client = client(Server().apply { says = TransportResponse(403, """{"error":"messages_off","reason":"messages_off"}""") })
        assertTrue(client.send("Hi") is SendMessageResult.Queued)
        assertFalse(client.news.isOn)
        assertEquals(listOf(listOf("Hi")), client.news.texts.values.toList())
        assertEquals(1, files.outbox.load().size)
        assertNull(nextTry)
    }

    @Test
    fun `a thread that is gone goes on as a new one`() {
        val server = Server("t2").apply { gone = setOf("t1") }
        val client = client(server)
        assertEquals(SendMessageResult.Sent("t2"), client.send("Still there?", "t1"))
        assertEquals(listOf("t1", ""), server.written.map { it.json.optString("threadId") })
        assertEquals(listOf("t2"), client.news.threads.map { it.id })
        assertEquals("t2", client.news.renamed.endOf("t1"))
    }

    /** A server that keeps saying so must not be asked forever. */
    @Test
    fun `a server that only says gone`() {
        val server = Server().apply { says = TransportResponse(410, "") }
        client(server).send("Hi", "t1")
        assertEquals(2, server.written.size)
        // The next start of the app is soon enough.
        assertNull(nextTry)
    }

    /** With a full disk the message stays in the file after it has arrived. */
    @Test
    fun `what cannot be crossed out is not sent over and over`() {
        val server = Server().apply { onWrite = { outgoing.isFull = true } }
        client(server).send("Hi")
        assertEquals(1, files.outbox.load().size)
        assertEquals(1, server.written.size)
        assertNull(nextTry)
    }

    @Test
    fun `what cannot be written down is refused`() {
        outgoing.isFull = true
        assertTrue(client(Server()).send("Hi") is SendMessageResult.Rejected)
        outgoing.isFull = false
        keys.isLocked = true
        assertTrue(client(Server()).send("Hi") is SendMessageResult.Rejected)
    }

    /** Nobody could be shown it any more, and nobody could read the answer. */
    @Test
    fun `a message without its key is forgotten`() {
        val server = Server().apply { isOffline = true }
        val client = client(server)
        client.send("Hi")
        keys.text = ""
        server.isOffline = false
        val before = server.written.size
        client.sendAgain()
        assertEquals(before, server.written.size)
        assertTrue(files.outbox.load().isEmpty())
    }

    @Test
    fun `a message whose key cannot be read now waits`() {
        val server = Server().apply { isOffline = true }
        val client = client(server)
        client.send("Hi")
        server.isOffline = false
        keys.isLocked = true
        client.sendAgain()
        assertNull(nextTry)
        assertEquals(1, server.written.size)
        keys.isLocked = false
        client.sendAgain()
        assertEquals(2, server.written.size)
        assertTrue(files.outbox.load().isEmpty())
    }

    /** Blocked people are not told. */
    @Test
    fun `what is accepted and not kept looks sent`() {
        val client = client(Server().apply { says = TransportResponse(200, """{"ok":true}""") })
        assertTrue(client.send("Hi") is SendMessageResult.Sent)
        assertEquals(listOf(MessageState.SENT), client.news.states)
    }

    /** A page of a company's proxy, for example. Nobody has the message then. */
    @Test
    fun `a 200 that is no answer of ours is no answer`() {
        for (body in listOf("", "<html>Blocked</html>", "[]", "{}", "{\"ok\":false}", "{\"ok\":\"true\"}")) {
            val server = Server().apply { says = TransportResponse(200, body, retryAfter = 3_600) }
            val client = client(server)
            assertTrue(body, client.send("Hi") is SendMessageResult.Queued)
            assertEquals(body, listOf(MessageState.SENDING), client.news.states)
            assertEquals(body, 2_000L, nextTry)
            server.says = null
            client.sendAgain()
            assertEquals(body, 2, server.written.size)
            assertTrue(body, files.outbox.load().isEmpty())
            client.reset()
        }
    }

    /** It is ours, and it would say the same every time. */
    @Test
    fun `a message in the answer that cannot be read is not sent forever`() {
        val server = Server().apply { says = TransportResponse(200, "{\"ok\":true,\"threadId\":\"t1\",\"message\":{\"id\":7}}") }
        assertEquals(SendMessageResult.Sent("t1"), client(server).send("Hi", "t1"))
        assertEquals(1, server.written.size)
        assertTrue(files.outbox.load().isEmpty())
    }

    @Test
    fun `a refused message waits for the person`() {
        val server = Server().apply { says = TransportResponse(400, "") }
        val client = client(server)
        assertTrue(client.send("Hi") is SendMessageResult.Rejected)
        client.sendAgain()
        assertEquals(1, server.written.size)
        val message = files.outbox.load().single()
        assertTrue(message.isStopped)
        assertEquals(listOf(MessageState.NOT_SENT), client.news.states)
        client.ask { sendAnew(message.clientId) }
        go()
        assertEquals(2, server.written.size)
        client.ask { drop(message.clientId) }
        assertTrue(files.outbox.load().isEmpty())
    }

    @Test
    fun `only so many wait`() {
        val client = client(Server().apply { says = TransportResponse(403, "") })
        for (n in 1..50) assertTrue("$n", client.send("$n", "t1") is SendMessageResult.Queued)
        assertTrue(client.send("51", "t1") is SendMessageResult.Rejected)
        assertEquals(50, files.outbox.load().size)
    }

    // ── who ─────────────────────────────────────────────────────────────────

    @Test
    fun `a message goes with the guest who signs in`() {
        val server = Server().apply { isOffline = true }
        val client = client(server)
        client.send("As a guest")
        val anonymous = client.appUserId()
        client.identify("u1")
        assertEquals(listOf(listOf("As a guest")), client.news.texts.values.toList())
        server.isOffline = false
        client.sendAgain()
        val request = server.written.last().json
        assertEquals("u1", request.getString("appUserId"))
        assertEquals(anonymous, request.getString("anonymousAppUserId"))
    }

    @Test
    fun `what the last person wrote goes out as theirs and is not shown`() {
        val server = Server().apply { isOffline = true }
        val client = client(server)
        client.identify("u1", userHash = "a".repeat(64))
        client.send("Mine")
        client.reset()
        assertTrue(client.news.threads.isEmpty())
        client.identify("u2")
        server.isOffline = false
        client.sendAgain()
        val request = server.written.last().json
        assertEquals("u1", request.getString("appUserId"))
        assertFalse(request.has("userHash"))
        assertFalse(request.has("anonymousAppUserId"))
        assertTrue(client.news.threads.isEmpty())
    }

    @Test
    fun `an answer for the last person is not shown`() {
        val server = Server().apply { list = list(thread("t1", 1, unread = 1, last = told(1, "team", "Hi"))) }
        val client = client(server)
        client.ask { keysForWriting() }
        server.onList = { client.reset() }
        assertEquals(MessagesResult.Failure(MessagesError.NO_ANSWER), client.askForThreads())
        assertEquals(MessageNews(), client.news)
    }

    /** The same while a message is on its way. */
    @Test
    fun `a message that arrives after the sign-out is not shown`() {
        val server = Server()
        val client = client(server)
        client.identify("u1")
        server.onWrite = { client.reset() }
        client.send("Mine")
        assertEquals(1, server.written.size)
        assertTrue(files.outbox.load().isEmpty())
        assertTrue(client.news.threads.isEmpty())
    }

    /** An app that gives no `isGuest` and passes the next user's ID at once. */
    @Test
    fun `a second ID in one go does not show what the first one wrote before`() {
        val server = Server()
        val client = client(server)
        client.identify("u1")
        client.send("Mine")
        client.reset()
        client.identify("u1")
        server.list = list(thread("t1", 1, last = told(1, "customer", "Mine")))
        client.askForThreads()
        assertEquals(listOf("t1"), client.news.threads.map { it.id })
        server.isOffline = true
        client.identify("u2")
        assertTrue(client.news.threads.isEmpty())
        assertEquals(emptyList<String>(), files.ring.owners()!!.of("u2")?.keys.orEmpty())
    }

    /** The app is ended between any two writes of a login. */
    @Test
    fun `a login that is finished at the next launch takes the messages along`() {
        val moments = mutableListOf<Triple<MemoryStore, String, String>>()
        val watched = object : KeyValueStore by store {
            override fun put(key: String, value: String?) {
                moments.add(Triple(store.copy(), keys.text, outgoing.text))
                store.put(key, value)
            }
        }
        val server = Server().apply { isOffline = true }
        val client = TestSupport.makeClient(server, watched, now = { clock }, messageFiles = files)
        client.withMessages { send("As a guest", null, null) { } }
        val key = files.ring.owners()!!.single().keys
        moments.clear()
        client.identify("u1")
        assertTrue(moments.size > 3)
        for ((settings, keysThen, messagesThen) in moments) {
            val then = MessageFiles(MemoryKept().apply { text = keysThen }, MemoryKept().apply { text = messagesThen })
            val next = TestSupport.makeClient(Server(), settings, now = { clock }, messageFiles = then)
            next.start()
            next.enteredForeground()
            // Whether the login was written down or not, the key is where the person is.
            assertEquals(key, then.ring.owners()!!.single().let { if (it.id == next.appUserId()) it.keys else emptyList() })
            assertTrue(then.outbox.load().isEmpty())
        }
    }

    @Test
    fun `a message after a login that waits is the one of the new user`() {
        val network = HeldExecutor()
        val server = Server()
        val client = client(server, executor = network, stateExecutor = { it.run() })
        client.identify("u1")
        client.withMessages { send("Mine", null, null) { } }
        client.reset()
        client.withMessages { send("Anonymous", null, null) { } }
        assertTrue(files.outbox.load().isEmpty())
        network.go()
        go()
        assertEquals(listOf("u1", client.appUserId()), server.written.map { it.json.getString("appUserId") })
        // Nobody is about to change now, so it does not wait for the network.
        client.withMessages { write("At once", null, null) }
        assertEquals(1, files.outbox.load().size)
    }

    // ── reading ─────────────────────────────────────────────────────────────

    /** The list was asked for, and then the first message arrived. */
    @Test
    fun `a late list keeps what was written meanwhile`() {
        val server = Server().apply { list = list() }
        val client = client(server)
        server.onList = {
            server.onList = { }
            client.withMessages { send("Hi", null, null) { } }
            sending.go()
        }
        client.askForThreads()
        assertEquals(mapOf("t1" to listOf("Hi")), client.news.texts)
        // The next list knows of it. Without it, it was deleted.
        client.askForThreads()
        assertTrue(client.news.threads.isEmpty())
    }

    @Test
    fun `reading a thread`() {
        val server = Server()
        val hub = MessageHub().apply { use() }
        val client = client(server, hub)
        server.list = list(thread("t1", 2, unread = 1, last = told(2, "team", "Which version?")))
        client.askForThreads()
        assertEquals(1, hub.news.unread)
        assertEquals("Which version?", hub.news.threads.first().last.text)
        assertNull(hub.news.messages["t1"])

        server.news = newsBody(2, told(1, "customer", "It crashes", "c1"), told(2, "team", "Which version?"))
        val messages = client.askForMessages("t1").getOrNull()!!
        assertEquals(listOf("c1", "m2"), messages.map { it.id })
        assertEquals(1_798_880_460_000L, messages.first().date.time)
        assertEquals(0, server.requests.last().json.getInt("after"))
        assertEquals(1, hub.news.unread)
        assertEquals(mapOf("c1" to 1, "m2" to 2), hub.news.numbers)

        client.ask { markSeen("t1") }
        assertEquals(0, hub.news.unread)
        go()
        assertEquals("/threads/seen", server.paths.last())
        assertEquals(2, server.requests.last().json.getInt("seq"))
        // Once is enough, and it never goes back.
        val count = server.requests.size
        client.ask { markSeen("t1") }
        client.ask { markSeen("t1", 1) }
        go()
        assertEquals(count, server.requests.size)

        server.news = newsBody(5, told(2, "team", "", deleted = true), told(3, "team", "What iOS?"), seen = 2)
        client.askForMessages("t1")
        assertEquals(2, server.requests.last().json.getInt("after"))
        assertEquals(listOf("It crashes", "What iOS?"), hub.news.texts["t1"])
        assertEquals(1, hub.news.unread)
    }

    @Test
    fun `a thread that was deleted leaves the list`() {
        val server = Server().apply {
            list = list(thread("t1", 1, last = told(1, "customer", "Hi")))
            gone = setOf("t1")
        }
        val client = client(server)
        client.askForThreads()
        assertEquals(MessagesResult.Failure(MessagesError.NOT_FOUND), client.askForMessages("t1"))
        assertTrue(client.news.threads.isEmpty())
    }

    @Test
    fun `an answer that is none`() {
        val client = client(Server().apply { list = "<html>Welcome to the hotel</html>" })
        assertEquals(MessagesResult.Failure(MessagesError.NO_ANSWER), client.askForThreads())
    }

    @Test
    fun `what was seen without a connection is told later`() {
        val server = Server().apply { list = list(thread("t1", 2, unread = 1, last = told(2, "team", "Hello"))) }
        val client = client(server)
        client.askForThreads()
        server.isOffline = true
        client.ask { markSeen("t1") }
        go()
        server.isOffline = false
        client.askForThreads()
        assertEquals("/threads/seen", server.paths.last())
        assertEquals(0, client.news.unread)
    }

    @Test
    fun `an answer after none sends what waits`() {
        val server = Server().apply { isOffline = true }
        val client = client(server)
        client.send("Hi")
        client.askForThreads()
        server.isOffline = false
        server.list = list()
        client.askForThreads()
        assertTrue(files.outbox.load().isEmpty())
    }

    // ── when to ask ─────────────────────────────────────────────────────────

    @Test
    fun `only an app that shows messages asks at start`() {
        val server = Server()
        val client = client(server)
        fun look(work: Messages.() -> Unit = { lookForMessages() }): Int {
            client.ask(work)
            go()
            return server.requests.size
        }
        client.ask { keysForWriting() }
        assertEquals(0, look())
        assertEquals(1, look { startUsing() })
        assertEquals(listOf("/threads"), server.paths)
        // The start of the SDK and the first activity are one.
        assertEquals(1, look())
        clock += 3_600_000
        assertEquals(2, look())
        clock += 61L * 86_400_000
        assertEquals(2, look())
    }

    @Test
    fun `somebody who never wrote causes no request`() {
        val server = Server()
        val client = client(server)
        client.ask { startUsing() }
        client.identify("u1")
        client.ask { startUsing() }
        go()
        assertFalse(server.paths.any { "threads" in it })
    }

    @Test
    fun `a start in the background does not ask`() {
        val server = Server()
        val client = client(server, isInFront = false)
        client.ask { keysForWriting() }
        client.ask { startUsing() }
        go()
        assertTrue(server.requests.isEmpty())
    }

    @Test
    fun `the unread number, each time it changes`() {
        val hub = MessageHub()
        val numbers = mutableListOf<Int>()
        val stop = hub.unread(numbers::add)
        val last = ThreadMessage("m1", ThreadMessage.Author.TEAM, "Hi", java.util.Date(clock), MessageState.SENT)
        hub.tell(MessageNews(threads = listOf(MessageThread("t1", 2, last))))
        hub.tell(MessageNews(threads = listOf(MessageThread("t1", 2, last)), isKnown = true))
        stop()
        hub.tell(MessageNews())
        assertEquals(listOf(0, 2), numbers)
    }

    // ── feedback, and leaving ───────────────────────────────────────────────

    @Test
    fun `feedback can be answered`() {
        val server = Server().apply { isOffline = true }
        val client = client(server)
        client.sendFeedback(FeedbackKind.BUG, "It crashes", null, null, null) { assertEquals(FeedbackResult.Queued, it) }
        val key = files.ring.owners()!!.single().keys.single()
        assertFalse(key in store.get("rh_queue")!!)
        client.reset()
        server.isOffline = false
        client.flush()
        val sent = server.requests.filter { it.url.endsWith("/feedback") }
        assertEquals(4, sent.size)
        assertEquals(setOf(key), sent.map { it.headers[KEY_HEADER] }.toSet())
        assertEquals(36, sent.map { it.json.getString("clientId") }.toSet().single().length)
    }

    @Test
    fun `feedback without a place for the key arrives all the same`() {
        keys.isLocked = true
        val server = Server()
        client(server).sendFeedback(FeedbackKind.IDEA, "Dark mode", null, null, null) { assertTrue("$it", it is FeedbackResult.Sent) }
        assertNull(server.requests.last().headers[KEY_HEADER])
    }

    @Test
    fun `nothing of it stays without tracking`() {
        val stop = StopSwitch()
        val client = client(Server().apply { isOffline = true }, files = files.until(stop))
        client.send("Hi")
        assertTrue(keys.text.isNotEmpty() && outgoing.text.isNotEmpty())
        stop.stop()
        UntrackedInstall("https://example.test", "com.example.app", store, files, Logger(LogLevel.SILENT), FakeTransport()).erase()
        assertTrue(client.send("Hi") is SendMessageResult.Rejected)
        assertEquals("", keys.text + outgoing.text)
    }

    /** A message and something else are out with the same token when the server drops it. */
    @Test
    fun `a 401 on two threads enrolls once`() {
        store.put("rh_device_token", "dt_old")
        val server = Server()
        val enrolled = mutableListOf<String>()
        val transport = object : Transport by server {
            override fun post(url: String, body: String, headers: Map<String, String>) = postForBody(url, body, headers, 0).status

            override fun postForBody(url: String, body: String, headers: Map<String, String>, timeoutMs: Int): TransportResponse = when {
                url.endsWith("/attest/challenge") -> TransportResponse(
                    200, """{"challenge":"YWJj","playIntegrity":{"cloudProjectNumber":"1"}}""",
                )
                url.endsWith("/attest") -> TransportResponse(200, """{"deviceToken":"dt_new"}""").also { enrolled.add(url) }
                else -> {
                    val answer = server.postForBody(url, body, headers, timeoutMs)
                    if (headers["Authorization"] == "Bearer dt_old") TransportResponse(401, "") else answer
                }
            }
        }
        val client = TestSupport.makeClient(
            transport, store, now = { clock }, messageFiles = files, integrity = FakeIntegrityService(),
            messageThreads = MessageThreads(sending, asking) { _, _ -> { } },
        )
        server.onWrite = {
            server.onWrite = { }
            client.identify("u1")
        }
        assertEquals(SendMessageResult.Sent("t1"), client.send("Hi"))
        assertEquals(1, enrolled.size)
        val sent = server.requests.filter { it.url.endsWith("/messages") || it.url.endsWith("/identify") }
        assertEquals(listOf("dt_old", "dt_old", "dt_new", "dt_new"), sent.map { it.headers["Authorization"]?.removePrefix("Bearer ") })
    }

    private companion object {
        const val KEY_HEADER = "X-RevenueHog-Access-Key"
    }

    /** Stores messages like the server. */
    private class Server(private val thread: String = "t1") : Transport {
        val requests = mutableListOf<Recorded>()
        var isOffline = false
        var gone = emptySet<String>()

        /** Instead of an answer to a message. */
        var says: TransportResponse? = null
        var list: String? = null
        var news: String? = null
        var onList: () -> Unit = { }
        var onWrite: () -> Unit = { }

        val written get() = requests.filter { it.url.endsWith("/messages") && !it.url.endsWith("/threads/messages") }
        val paths get() = requests.map { it.url.substringAfter("/v1") }

        override fun postForBody(url: String, body: String, headers: Map<String, String>, timeoutMs: Int): TransportResponse {
            val request = Recorded(url, body, headers)
            requests.add(request)
            if (isOffline) throw IOException("network down")
            val named = request.json.optString("threadId").ifEmpty { null }
            if (url.endsWith("/threads")) {
                val answer = list
                onList()
                return TransportResponse(200, answer.orEmpty())
            }
            if (url.endsWith("/threads/seen")) return TransportResponse(200, """{"ok":true}""")
            if (url.endsWith("/threads/messages")) {
                return if (named in gone) TransportResponse(410, """{"error":"gone"}""") else TransportResponse(200, news.orEmpty())
            }
            if (!url.endsWith("/messages")) return TransportResponse(200, """{"ok":true}""")
            onWrite()
            says?.let { return it }
            if (named in gone) return TransportResponse(410, "")
            val number = requests.size
            val message = JSONObject().put("id", "m$number").put("seq", number).put("author", "customer")
                .put("body", request.json.getString("message")).put("at", "2027-01-02T10:00:00.000Z").put("deleted", false)
                .put("clientId", request.json.getString("clientId"))
            val answer = JSONObject().put("ok", true).put("threadId", named ?: thread).put("replies", true).put("message", message)
            return TransportResponse(200, answer.toString())
        }

        override fun post(url: String, body: String, headers: Map<String, String>): Int = postForBody(url, body, headers, 0).status

        override fun get(url: String, headers: Map<String, String>) = TransportResponse(200, "")
    }
}
