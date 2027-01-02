package com.revenuehog.android

import com.revenuehog.android.messages.AccessKey
import com.revenuehog.android.messages.KeyOwner
import com.revenuehog.android.messages.KeyOwners
import com.revenuehog.android.messages.MessageFiles
import com.revenuehog.android.messages.MessageRules
import com.revenuehog.android.messages.OutgoingMessage
import com.revenuehog.android.messages.ToldMessage
import com.revenuehog.android.messages.of
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class MessageRulesTest {
    /** The cases every SDK runs. */
    private val cases = JSONObject(File("../../docs/messages.json").readText())
    private val start = 1_798_884_000_000L

    private fun list(name: String, atLeast: Int): List<JSONObject> =
        cases.getJSONArray(name).objects().also { assertTrue(name, it.size >= atLeast) }

    private fun JSONArray.objects() = (0 until length()).map(::getJSONObject)
    private fun JSONArray.strings() = (0 until length()).map(::getString)
    private fun JSONObject.ms(name: String): Long? = if (isNull(name)) null else (getDouble(name) * 1_000).toLong()
    private fun JSONObject.word(name: String): String? = if (isNull(name)) null else getString(name)

    private fun message(id: String = "a", thread: String = "t1", person: String = "u1") =
        OutgoingMessage(clientId = id, body = "Hi", threadId = thread, person = person, at = start)

    @Test
    fun `the limits`() {
        val limits = cases.getJSONObject("limits")
        assertEquals(limits.getInt("characters"), MessageRules.MOST_CHARACTERS)
        assertEquals(limits.getInt("outgoing"), MessageRules.MOST_OUTGOING)
        assertEquals(limits.getInt("keys"), KeyOwners.MOST_KEYS)
        val pauses = limits.getJSONArray("pauses")
        assertEquals((0 until pauses.length()).map { pauses.getLong(it) * 1_000 }, MessageRules.PAUSES_MS)
        assertEquals(limits.ms("triesFor"), MessageRules.TRIES_FOR_MS)
        assertEquals(limits.ms("asksFor"), MessageRules.ASKS_FOR_MS)
    }

    /** Runs them through the real logins, which decide who somebody is. */
    @Test
    fun `whose keys a request shows`() {
        for (one in list("keys", 7)) {
            var clock = start
            val files = MessageFiles(MemoryKept(), MemoryKept())
            val client = TestSupport.makeClient(FakeTransport(), now = { clock }, messageFiles = files)
            val names = mutableMapOf<String, String>()
            one.getJSONArray("steps").objects().forEachIndexed { index, step ->
                val name = "${one.getString("case")}, step ${index + 1}"
                clock += step.ms("after") ?: 0
                when (step.getString("do")) {
                    "write" -> client.withMessages { keysForWriting() }
                    "reset" -> client.reset()
                    "login" -> client.identify(
                        step.getString("id"),
                        if (!step.has("isGuest")) null else if (step.getBoolean("isGuest")) Guest.YES else Guest.NO,
                    )
                    else -> error(name)
                }
                val keys = files.ring.owners()!!.of(client.appUserId())?.keys.orEmpty()
                keys.forEach { names.getOrPut(it) { "k${names.size + 1}" } }
                assertEquals(name, step.getJSONArray("keys").strings(), keys.map { names[it] })
            }
        }
    }

    @Test
    fun sending() {
        for (one in list("outbox", 9)) {
            var message: OutgoingMessage? = message()
            one.getJSONArray("steps").objects().forEachIndexed { index, step ->
                val name = "${one.getString("case")}, step ${index + 1}"
                val now = start + step.ms("at")!!
                val before = message!!
                message = when {
                    step.optBoolean("opened") -> MessageRules.again(before, now)
                    step.optBoolean("tapped") -> MessageRules.anew(before, now)
                    else -> {
                        assertTrue(name, MessageRules.due(before)!! <= now)
                        val status = if (step.isNull("status")) null else step.getInt("status")
                        val answer = MessageRules.answer(status, step.optBoolean("message"), step.ms("retryAfter")?.div(1_000))
                        MessageRules.after(answer, before, now)
                    }
                }
                val states = mapOf(
                    MessageState.SENT to "sent", MessageState.SENDING to "sending",
                    MessageState.WAITING to "waiting", MessageState.NOT_SENT to "notSent",
                )
                assertEquals(name, step.word("state"), message?.let { states[MessageRules.state(it, now)] })
                val isNew = step.optBoolean("opensNew") || (message != null && before.threadId == "new:a")
                assertEquals(name, isNew, message?.threadId == "new:a")
                // "At once" is any time that is over.
                assertEquals(name, step.ms("next"), message?.let(MessageRules::due)?.let { maxOf(it, now) - start })
            }
        }
    }

    @Test
    fun `the order`() {
        for (one in list("order", 6)) {
            val outbox = one.getJSONArray("outbox").objects().map {
                message(it.getString("id"), it.getString("thread"), it.word("person") ?: "u1")
                    .copy(rests = it.optBoolean("rests"), isStopped = it.optBoolean("stopped"))
            }
            assertEquals(one.getString("case"), one.word("next"), MessageRules.next(outbox, start)?.clientId)
        }
    }

    @Test
    fun news() {
        fun JSONArray.told() = objects().map {
            ToldMessage(
                id = "m${it.getInt("seq")}", seq = it.getInt("seq"),
                author = ThreadMessage.Author.valueOf(it.getString("author").uppercase()),
                body = it.getString("body"), at = 0, deleted = it.optBoolean("deleted"),
            )
        }
        for (one in list("news", 4)) {
            val all = MessageRules.merged(one.getJSONArray("known").told(), one.getJSONArray("news").told())
            assertEquals(one.getString("case"), one.getJSONArray("shown").strings(), all.filter { !it.deleted }.map { it.body })
            assertEquals(one.getString("case"), one.getInt("unread"), MessageRules.unread(all, one.getInt("seen")))
        }
    }

    @Test
    fun `how often the screen asks`() {
        for (one in list("pauses", 6)) {
            assertEquals("${one.get("quiet")}", one.ms("pause"), MessageRules.pause(one.ms("quiet")!!))
        }
    }

    @Test
    fun `whether the start of the app asks`() {
        for (one in list("asksAtStart", 5)) {
            val asks = MessageRules.asksAtStart(one.getBoolean("uses"), one.ms("newest")?.plus(start), start)
            assertEquals(one.getString("case"), one.getBoolean("asks"), asks)
        }
    }

    @Test
    fun `a key is 32 random bytes`() {
        val keys = List(50) { AccessKey.make() }
        assertEquals(50, keys.toSet().size)
        for (key in keys) {
            assertTrue(key, key.matches(Regex("[A-Za-z0-9_-]{43}")))
            assertEquals(16, AccessKey.mark(key).length)
            assertFalse(AccessKey.mark(key) in key)
        }
        // The same as in the other SDKs: the beginning of the SHA-256 in base64url.
        assertEquals("ungWv48Bz-pBQUDe", AccessKey.mark("abc"))
    }

    @Test
    fun `only so many people and keys are kept`() {
        var owners = emptyList<KeyOwner>()
        for (n in 1..25) owners = KeyOwners.give(owners, listOf("k$n"), null, "u$n")
        assertEquals((6..25).map { "u$it" }, owners.map { it.id })
        owners = KeyOwners.give(owners, (1..9).map { "x$it" }, null, "u25")
        assertEquals(listOf("k25", "x6", "x7", "x8", "x9"), owners.of("u25")?.keys)
    }

    @Test
    fun `keys and messages come back from the file as they were`() {
        val owners = listOf(KeyOwner("u1", listOf("a", "b"), 5), KeyOwner("u2", emptyList(), null))
        assertEquals(owners, KeyOwners.parse(KeyOwners.write(owners)))
        assertEquals(emptyList<KeyOwner>(), KeyOwners.parse("{ not ours"))
        for (one in listOf(message(), message().copy(kind = "bug", metadata = mapOf("locale" to "de"), tries = 2, pausesUntil = 7, notBefore = 9, rests = true, isStopped = true))) {
            assertEquals(one, OutgoingMessage.of(JSONObject(one.toJson().toString())))
        }
    }
}
