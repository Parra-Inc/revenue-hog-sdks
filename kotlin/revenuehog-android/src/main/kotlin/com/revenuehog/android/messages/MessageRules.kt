package com.revenuehog.android.messages

import com.revenuehog.android.MessageState
import com.revenuehog.android.ThreadMessage
import org.json.JSONException
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.text.ParseException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** What opens the messages that were written with a key. A user ID opens nothing, because anybody can send one. */
internal object AccessKey {
    private val random = SecureRandom()

    /** 32 random bytes, which are 43 characters. */
    fun make(): String = base64url(ByteArray(32).also(random::nextBytes))

    /** Names a key in a file without giving it away. */
    fun mark(key: String): String =
        base64url(MessageDigest.getInstance("SHA-256").digest(key.toByteArray())).take(16)

    /** `java.util.Base64` came with Android 8. */
    private fun base64url(bytes: ByteArray): String = buildString {
        var bits = 0
        var held = 0
        for (byte in bytes) {
            bits = (bits shl 8) or (byte.toInt() and 0xff)
            held += 8
            while (held >= 6) {
                held -= 6
                append(ALPHABET[(bits shr held) and 63])
            }
            bits = bits and ((1 shl held) - 1)
        }
        if (held > 0) append(ALPHABET[(bits shl (6 - held)) and 63])
    }

    private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
}

/**
 * A message on its way. It is written down before it is sent, and it leaves the
 * file when the server has it. Times are in ms.
 */
internal data class OutgoingMessage(
    /** Made here. The server stores the same one once, however often it arrives. */
    val clientId: String,
    val body: String,
    /**
     * The thread it belongs to. `new:` and the [clientId] of the first message as
     * long as the server does not know the thread.
     */
    val threadId: String,
    /**
     * Who wrote it: the mark of their key ([AccessKey.mark]). The key goes with
     * them when a guest signs in, and so does the message.
     */
    val person: String,
    val kind: String? = null,
    val metadata: Map<String, String> = emptyMap(),
    /** When it was written, by the clock of this device. */
    val at: Long,
    /** When the sending began, for the week after which it ends. */
    val since: Long = at,
    /** How often it failed in this round. */
    val tries: Int = 0,
    /** The pause between two tries. */
    val pausesUntil: Long? = null,
    /** The round is over. The next start of the app begins another one. */
    val rests: Boolean = false,
    /** What the server asked for. Nothing makes that shorter. */
    val notBefore: Long? = null,
    /** Only the person starts it again. */
    val isStopped: Boolean = false,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("clientId", clientId)
        .put("body", body)
        .put("threadId", threadId)
        .put("person", person)
        .put("kind", kind)
        .put("metadata", JSONObject(metadata))
        .put("at", at)
        .put("since", since)
        .put("tries", tries)
        .put("pausesUntil", pausesUntil)
        .put("rests", rests)
        .put("notBefore", notBefore)
        .put("isStopped", isStopped)

    companion object {
        fun of(json: JSONObject) = OutgoingMessage(
            clientId = json.getString("clientId"),
            body = json.getString("body"),
            threadId = json.getString("threadId"),
            person = json.getString("person"),
            kind = json.text("kind"),
            metadata = json.optJSONObject("metadata")?.let { all ->
                all.keys().asSequence().associateWith(all::getString)
            }.orEmpty(),
            at = json.getLong("at"),
            since = json.getLong("since"),
            tries = json.optInt("tries"),
            pausesUntil = json.time("pausesUntil"),
            rests = json.optBoolean("rests"),
            notBefore = json.time("notBefore"),
            isStopped = json.optBoolean("isStopped"),
        )

        fun newThread(clientId: String): String = "new:$clientId"

        fun isNew(threadId: String): Boolean = threadId.startsWith("new:")

        private fun JSONObject.time(name: String): Long? = if (isNull(name)) null else getLong(name)
    }
}

/** What the server said about a message. */
internal sealed class Answer {
    object Stored : Answer()

    /** Nobody gets to see it, and the writer is not told. */
    object Accepted : Answer()

    /** The app takes no messages. */
    object Off : Answer()

    /** There is no such thread for this device. */
    object Gone : Answer()

    /** Nobody answered, or not now. Perhaps the server said for how many seconds. */
    data class Later(val seconds: Long?) : Answer()

    /** It will never be taken. */
    object Refused : Answer()
}

/** What the three SDKs do alike with messages. Their tests run the same cases (`docs/messages.json`). */
internal object MessageRules {
    /** The server takes no longer one. It counts UTF-16 units, as `length` does. */
    const val MOST_CHARACTERS = 5_000

    /** More than these do not wait on the device. */
    const val MOST_OUTGOING = 50

    /** Between the tries of one round. */
    val PAUSES_MS = listOf(2_000L, 10_000L, 60_000L)
    const val TRIES_FOR_MS = 7 * 86_400_000L
    const val ASKS_FOR_MS = 60 * 86_400_000L

    fun answer(status: Int?, hasMessage: Boolean = false, retryAfter: Long? = null): Answer = when (status) {
        null -> Answer.Later(null)
        in 200..299 -> if (hasMessage) Answer.Stored else Answer.Accepted
        403 -> Answer.Off
        410 -> Answer.Gone
        429, in 500..599 -> Answer.Later(retryAfter)
        else -> Answer.Refused
    }

    /** The message after that answer. Null when it is done. */
    fun after(answer: Answer, message: OutgoingMessage, now: Long): OutgoingMessage? {
        val next = message.copy(pausesUntil = null)
        return when (answer) {
            Answer.Stored, Answer.Accepted -> null
            Answer.Gone -> next.copy(threadId = OutgoingMessage.newThread(message.clientId))
            Answer.Off -> next.copy(rests = true)
            Answer.Refused -> next.copy(isStopped = true)
            is Answer.Later -> {
                if (answer.seconds != null) return next.copy(notBefore = now + answer.seconds * 1_000)
                val pause = PAUSES_MS.getOrNull(message.tries)
                next.copy(tries = message.tries + 1, pausesUntil = pause?.let { now + it }, rests = pause == null)
            }
        }
    }

    /** The app was opened, or the server can be reached again: another round. */
    fun again(message: OutgoingMessage, now: Long): OutgoingMessage = when {
        message.isStopped -> message
        now - message.since > TRIES_FOR_MS -> message.copy(isStopped = true)
        else -> message.copy(tries = 0, rests = false, pausesUntil = null)
    }

    /** The person wants it sent after all. */
    fun anew(message: OutgoingMessage, now: Long): OutgoingMessage = again(message.copy(since = now, isStopped = false), now)

    fun state(message: OutgoingMessage, now: Long): MessageState = when {
        message.isStopped -> MessageState.NOT_SENT
        message.rests || (message.notBefore ?: now) > now -> MessageState.WAITING
        else -> MessageState.SENDING
    }

    /** When it may go out. Null when nothing but another round brings it back. */
    fun due(message: OutgoingMessage): Long? =
        if (message.isStopped || message.rests) null else maxOf(message.pausesUntil ?: 0, message.notBefore ?: 0)

    /**
     * The message of each thread that goes first. Within a thread they keep their
     * order, and one that was given up holds up nobody.
     */
    fun first(outbox: List<OutgoingMessage>): List<OutgoingMessage> =
        outbox.filter { !it.isStopped }.distinctBy { it.person to it.threadId }

    /** The message that goes out now. */
    fun next(outbox: List<OutgoingMessage>, now: Long): OutgoingMessage? =
        first(outbox).firstOrNull { message -> due(message)?.let { it <= now } ?: false }

    /**
     * What is there after an answer with news. A message that changed replaces the
     * one with its number, and the number is the order.
     */
    fun merged(known: List<ToldMessage>, news: List<ToldMessage>): List<ToldMessage> =
        (known + news).associateBy { it.seq }.values.sortedBy { it.seq }

    /**
     * The list of threads after an answer. [asked] are the ones that were known
     * when the question went out. What came since then is newer than the answer,
     * and a thread that began since then is not missing because it was deleted.
     */
    fun list(mine: List<ToldThread>, told: List<ToldThread>, asked: Set<String>): List<ToldThread> {
        val known = mine.associateBy { it.id }
        val named = told.mapTo(HashSet()) { it.id }
        return told.map { thread ->
            val own = known[thread.id] ?: return@map thread
            if (compareValuesBy(own, thread, { it.rev }, { it.last.seq }) > 0) own else thread
        } + mine.filter { it.id !in named && it.id !in asked }
    }

    /** How many messages of the team were never on the screen. */
    fun unread(messages: List<ToldMessage>, seen: Int): Int =
        messages.count { it.author == ThreadMessage.Author.TEAM && !it.deleted && it.seq > seen }

    /**
     * Until the open screen asks again. [quiet] is how long ago it was opened, or
     * the last message came or went. Both in ms.
     */
    fun pause(quiet: Long): Long = when {
        quiet < 30_000 -> 3_000
        quiet < 120_000 -> 10_000
        else -> 30_000
    }

    /**
     * Whether the start of the app is worth a question: the app shows messages or
     * their number, and this person has written in the last 60 days, or got an
     * answer. Everybody else never asks.
     */
    fun asksAtStart(usesMessages: Boolean, newest: Long?, now: Long): Boolean =
        usesMessages && newest != null && now - newest < ASKS_FOR_MS
}

/** A message as the server tells it. */
internal data class ToldMessage(
    val id: String,
    /** Its number in the thread. */
    val seq: Int,
    val author: ThreadMessage.Author,
    val body: String,
    val at: Long,
    /** The team took it back, and the text is gone. */
    val deleted: Boolean = false,
    /** The ID that the device gave it, for its own messages. */
    val clientId: String? = null,
) {
    val shown: ThreadMessage get() = ThreadMessage(clientId ?: id, author, body, Date(at), MessageState.SENT)

    companion object {
        /** Throws [JSONException] when it is none. */
        fun of(json: JSONObject) = ToldMessage(
            id = json.getString("id"),
            seq = json.getInt("seq"),
            author = when (val name = json.getString("author")) {
                "customer" -> ThreadMessage.Author.CUSTOMER
                "team" -> ThreadMessage.Author.TEAM
                else -> throw JSONException("no author: $name")
            },
            body = json.getString("body"),
            at = time(json.getString("at")),
            deleted = json.optBoolean("deleted"),
            clientId = json.text("clientId"),
        )

        private fun time(text: String): Long {
            for (pattern in listOf("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", "yyyy-MM-dd'T'HH:mm:ss'Z'")) {
                val format = SimpleDateFormat(pattern, Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
                try {
                    return format.parse(text)!!.time
                } catch (_: ParseException) {
                }
            }
            throw JSONException("no time: $text")
        }
    }
}

/** A thread as the server tells it. */
internal data class ToldThread(
    val id: String,
    /** Goes up with every change in the thread. */
    val rev: Int,
    val seenSeq: Int,
    val unread: Int,
    val last: ToldMessage,
) {
    companion object {
        fun of(json: JSONObject) = ToldThread(
            json.getString("id"), json.getInt("rev"), json.getInt("seenSeq"), json.getInt("unread"),
            ToldMessage.of(json.getJSONObject("last")),
        )
    }
}

/** Null when it is missing, and when it is `null`, which `optString` turns into a text. */
internal fun JSONObject.text(name: String): String? = if (isNull(name)) null else getString(name)
