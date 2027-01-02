package com.revenuehog.android.messages

import com.revenuehog.android.DeviceInfo
import com.revenuehog.android.FeedbackKind
import com.revenuehog.android.Logger
import com.revenuehog.android.MessageState
import com.revenuehog.android.MessageThread
import com.revenuehog.android.MessagesError
import com.revenuehog.android.MessagesResult
import com.revenuehog.android.SendMessageResult
import com.revenuehog.android.ThreadMessage
import com.revenuehog.android.TransportResponse
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.util.Date
import java.util.UUID
import java.util.concurrent.Executor

/** Who uses the app now, and how to reach the server. */
internal interface MessageHost {
    val device: DeviceInfo

    /** The user ID, or the anonymous one of somebody who has not signed in. */
    val userId: String
    val anonymousId: String
    val isSignedIn: Boolean
    val userHash: String?

    /** One try. Null when nobody answered. */
    fun exchange(path: String, keys: List<String>, body: JSONObject): TransportResponse?
}

/** Where the work is done. */
internal class MessageThreads(
    /** One message after the other. */
    val sending: Executor,
    /** A question must not wait for a message that does not get through. */
    val asking: Executor,
    /** Runs a task after so many ms. The result calls it off. */
    val later: (Long, () -> Unit) -> (() -> Unit),
)

/**
 * Messages between the person and the team, for one client. Any thread may call
 * it: [lock] covers what is known, and nobody holds it while a request is out.
 * All of this follows `docs/api-contract.md`, as the other SDKs do.
 */
internal class Messages(
    private val host: MessageHost,
    files: MessageFiles,
    private val hub: MessageHub,
    private val threads: MessageThreads,
    private val isInFront: () -> Boolean,
    private val now: () -> Long,
    private val log: Logger,
) {
    private val ring = files.ring
    private val outbox = files.outbox
    private val lock = Any()

    /**
     * What is known of the messages of the person who uses the app. Only in
     * memory: what the team wrote is nowhere on the device but on the screen.
     */
    private class Box(
        /** Whose they are ([person]). */
        val whose: String?,
    ) {
        var isOn = true
        var replies = false
        var isKnown = false
        var threads = emptyList<ToldThread>()
        val told = HashMap<String, List<ToldMessage>>()
        val revs = HashMap<String, Int>()

        /** The last message of each thread that was on the screen. */
        val seen = HashMap<String, Int>()
        var renamed = emptyMap<String, String>()

        /** Accepted and not kept. Whoever wrote them is not told. */
        var unkept = emptyList<OutgoingMessage>()
        var asked: Long? = null
        var hadNoAnswer = false

        /** The ID that the thread has by now. */
        fun current(threadId: String): String = renamed.endOf(threadId)
    }

    private var box = Box(null)

    /** The keys that the current ID had on this device before it came. They stay with it when another ID follows in one go. */
    private var earlierKeys = emptySet<String>()

    /** How often a second ID came in one go. */
    private var guesses = 0

    private var nextTry: (() -> Unit)? = null

    @Volatile
    private var isRetired = false

    /** Another client takes over. What waits is in the file. */
    fun retire() {
        isRetired = true
        synchronized(lock) { callOff() }
    }

    // ── keys ────────────────────────────────────────────────────────────────

    private val myKeys: List<String> get() = ring.owners()?.of(host.userId)?.keys.orEmpty()

    /**
     * The keys a request shows, for the one who has the key with this mark. That
     * need not be the one who uses the app now.
     */
    fun keysFor(mark: String): List<String> = ownerOf(mark)?.keys.orEmpty()

    private fun ownerOf(mark: String): KeyOwner? = ring.owners()?.find { owner -> owner.keys.any { AccessKey.mark(it) == mark } }

    /**
     * The keys of whoever is about to write, and a new one if there is none yet.
     * Empty when the device keeps none. Nobody could read the answer then.
     */
    fun keysForWriting(): List<String> = synchronized(lock) {
        val user = host.userId
        val isKept = ring.change { owners ->
            val fresh = if (owners.of(user)?.keys.isNullOrEmpty()) listOf(AccessKey.make()) else emptyList()
            KeyOwners.give(owners, fresh, now(), user)
        }
        if (isKept) myKeys else emptyList()
    }

    /** For the question whether an answer may still come. */
    private fun noteNewest(at: Long) {
        val user = host.userId
        ring.change { KeyOwners.give(it, emptyList(), at, user) }
    }

    // ── who ─────────────────────────────────────────────────────────────────

    /**
     * Somebody else is here after [change]. Nobody writes a message in the middle
     * of it.
     */
    fun startOver(change: () -> Unit) = synchronized(lock) { change() }

    /**
     * The person has another ID after [change], which puts [id] in the place of
     * the previous one and passes on the keys that are to stay with that one.
     * With [isGuess] it may be somebody else after all.
     */
    fun loggedIn(id: String, isGuess: Boolean, change: (staying: Set<String>) -> Unit) = synchronized(lock) {
        val keysOfNew = ring.owners()?.of(id)?.keys.orEmpty().toSet()
        if (isGuess) guesses++
        change(if (isGuess) earlierKeys else emptySet())
        earlierKeys = keysOfNew
    }

    /** All keys that an ID has, for a login that an earlier launch did not get to finish. */
    fun keysOf(id: String): Set<String> = ring.owners()?.of(id)?.keys.orEmpty().toSet()

    /** What they wrote as a guest stays theirs. */
    fun handOver(from: String, to: String, staying: Set<String>) {
        ring.change { KeyOwners.hand(it, from, to, staying) }
    }

    /**
     * The anonymous ID stays when a guest signs in, and is another one as soon as
     * somebody else is here. After a second ID in one go it is only a guess that
     * this is the same person, and no reason to show what the first one wrote.
     */
    val person: String get() = "${host.anonymousId} $guesses"

    /** Starts over when somebody else may be here. */
    private fun sortOut() {
        val here = person
        if (box.whose == here) return
        if (box.whose != null) hub.forgetDrafts()
        box = Box(here)
    }

    /**
     * After a login or `reset()`: the screen and the number are about somebody
     * else, or the same person can see more.
     */
    fun mayHaveChangedHands() {
        if (!hub.isUsed) return
        synchronized(lock) { box.asked = null }
        tell()
        lookForMessages()
    }

    private fun tell() = synchronized(lock) { if (hub.isUsed && !isRetired) hub.tell(news()) }

    fun news(): MessageNews = synchronized(lock) {
        sortOut()
        val at = now()
        val owner = ring.owners()?.of(host.userId)
        val marks = owner?.keys.orEmpty().mapTo(HashSet(), AccessKey::mark)
        val own = box.unkept.map { it to MessageState.SENT } +
            outbox.load().filter { it.person in marks }.map { it to MessageRules.state(it, at) }
        val arrived = box.told.values.flatten().mapNotNullTo(HashSet()) { it.clientId }
        val waiting = own.filter { (message) -> arrived.add(message.clientId) }
            .groupBy({ (message) -> box.current(message.threadId) }) { (message, state) ->
                ThreadMessage(message.clientId, ThreadMessage.Author.CUSTOMER, message.body, Date(message.at), state)
            }
        val messages = HashMap<String, List<ThreadMessage>>()
        val numbers = HashMap<String, Int>()
        val known = box.threads.map { thread ->
            val mine = waiting[thread.id].orEmpty()
            val seen = maxOf(thread.seenSeq, box.seen[thread.id] ?: 0)
            val told = box.told[thread.id]
            if (told != null) {
                messages[thread.id] = told.filter { !it.deleted }.map { one -> one.shown.also { numbers[it.id] = one.seq } } + mine
            }
            val unread = when {
                // The list can know of more than was fetched.
                told != null && (box.revs[thread.id] ?: 0) >= thread.rev -> MessageRules.unread(told, seen)
                seen >= thread.last.seq -> 0
                else -> thread.unread
            }
            MessageThread(thread.id, unread, mine.lastOrNull() ?: thread.last.shown)
        }
        val ids = box.threads.mapTo(HashSet()) { it.id }
        val begun = waiting.filterKeys { it !in ids }
        messages.putAll(begun)
        MessageNews(
            isOn = box.isOn,
            replies = box.replies,
            isKnown = box.isKnown,
            hasWritten = owner?.newest != null,
            threads = (known + begun.map { (id, mine) -> MessageThread(id, 0, mine.last()) })
                .sortedWith(compareBy<MessageThread> { it.last.date }.thenBy { it.id }.reversed()),
            messages = messages,
            numbers = numbers,
            renamed = box.renamed,
        )
    }

    // ── asking ──────────────────────────────────────────────────────────────

    /** Somebody listens to the hub. An app in which nobody ever does never asks for news. */
    fun use() {
        hub.use()
        tell()
    }

    /** The app shows the number of unread messages. */
    fun startUsing() {
        use()
        lookForMessages()
    }

    /**
     * The app was opened. What waits goes out, and if there is a chance of an
     * answer, the SDK asks once. Nobody else causes a request.
     */
    fun lookForMessages() {
        sendAgain()
        val at = now()
        synchronized(lock) {
            sortOut()
            // The start of the SDK and the first activity come together.
            val isRecent = box.asked?.let { at - it in -RECENT_MS..RECENT_MS } ?: false
            val newest = ring.owners()?.of(host.userId)?.newest
            if (isRecent || !MessageRules.asksAtStart(hub.isUsed, newest, at) || !isInFront()) return
            box.asked = at
        }
        threads.asking.execute { quietly { askForThreads() } }
    }

    private class NoMessages(val error: MessagesError) : Exception(error.name)

    /** One question, and what to do with what every answer says. */
    private fun question(path: String, threadId: String? = null, more: JSONObject.() -> Unit = { }): JSONObject {
        val (whose, keys, body) = synchronized(lock) {
            sortOut()
            box.asked = now()
            Triple(box.whose, myKeys, asking(threadId).apply(more))
        }
        val response = host.exchange(path, keys, body)
        val hadNoAnswer = synchronized(lock) {
            // Somebody else may be here by now, and may not see it.
            if (whose != person || isRetired) throw NoMessages(MessagesError.NO_ANSWER)
            sortOut()
            box.hadNoAnswer.also { box.hadNoAnswer = response == null }
        }
        when (response?.status) {
            in 200..299 -> {
                // There is a connection again.
                if (hadNoAnswer) sendAgain()
                return JSONObject(response!!.body)
            }
            403 -> {
                synchronized(lock) {
                    box.isOn = false
                    box.isKnown = true
                }
                noteOff(response)
                tell()
                throw NoMessages(MessagesError.NOT_FOUND)
            }
            410 -> throw NoMessages(MessagesError.NOT_FOUND)
            else -> {
                response?.let { log.warn("${it.status} from $path") }
                throw NoMessages(MessagesError.NO_ANSWER)
            }
        }
    }

    private fun asking(threadId: String?): JSONObject = JSONObject()
        .put("bundleId", host.device.bundleId)
        .put("platform", host.device.platform)
        .put("appUserId", host.userId)
        .put("userHash", host.userHash)
        .put("threadId", threadId)

    private fun noteOff(response: TransportResponse?) {
        val reason = runCatching { JSONObject(response!!.body).text("reason") }.getOrNull()
        log.warn("messages are off for this app: ${reason ?: "no reason given"}. They are switched on in the dashboard")
    }

    /** The threads of the person who uses the app. Waits for the server. */
    private fun askForThreads() {
        val asked = synchronized(lock) {
            sortOut()
            box.threads.mapTo(HashSet()) { it.id }
        }
        val answer = try {
            question(THREADS_PATH)
        } catch (no: NoMessages) {
            // Off, and nothing to read.
            if (no.error == MessagesError.NOT_FOUND) return
            throw no
        }
        val told = answer.getJSONArray("threads").map(ToldThread::of)
        synchronized(lock) {
            learnWhatIsOn(answer)
            box.threads = MessageRules.list(box.threads, told, asked)
            told.maxOfOrNull { it.last.at }?.let(::noteNewest)
            tell()
        }
        for (thread in told) repeatSeen(thread.id, thread.seenSeq)
    }

    private fun learnWhatIsOn(answer: JSONObject) {
        box.isOn = answer.getBoolean("on")
        box.replies = answer.getBoolean("replies")
        box.isKnown = true
    }

    /** What is new in a thread. Everything, the first time. Waits for the server. */
    private fun askForMessages(threadId: String) {
        val id = synchronized(lock) {
            sortOut()
            box.current(threadId)
        }
        if (OutgoingMessage.isNew(id)) return
        val after = synchronized(lock) { box.revs[id] ?: 0 }
        val answer = try {
            question(NEWS_PATH, id) { put("after", after) }
        } catch (no: NoMessages) {
            // Deleted, or never theirs.
            synchronized(lock) {
                if (no.error == MessagesError.NOT_FOUND && box.isOn) {
                    box.threads = box.threads.filter { it.id != id }
                    box.told.remove(id)
                    box.revs.remove(id)
                    tell()
                }
            }
            throw no
        }
        val messages = answer.getJSONArray("messages").map(ToldMessage::of)
        val rev = answer.getInt("rev")
        val seen = answer.getInt("seenSeq")
        synchronized(lock) {
            learnWhatIsOn(answer)
            learn(messages, id, rev, seen)
            box.revs[id] = maxOf(box.revs[id] ?: 0, rev)
            messages.lastOrNull()?.let { noteNewest(it.at) }
            tell()
        }
        repeatSeen(id, seen)
    }

    private fun <T> JSONArray.map(read: (JSONObject) -> T): List<T> = (0 until length()).map { read(getJSONObject(it)) }

    /** Puts messages where they belong, and the thread into the list. */
    private fun learn(messages: List<ToldMessage>, id: String, rev: Int? = null, seen: Int? = null) {
        val told = MessageRules.merged(box.told[id].orEmpty(), messages)
        box.told[id] = told
        val last = told.lastOrNull { !it.deleted } ?: return
        val old = box.threads.find { it.id == id }
        val upTo = maxOf(old?.seenSeq ?: 0, seen ?: 0)
        val new = ToldThread(id, maxOf(old?.rev ?: 0, rev ?: 0), upTo, MessageRules.unread(told, upTo), last)
        box.threads = box.threads.filter { it.id != id } + new
    }

    /**
     * The person saw the thread up to the message with this number, or up to the
     * newest one that is known.
     */
    fun markSeen(threadId: String, upTo: Int? = null) {
        val (id, server) = synchronized(lock) {
            sortOut()
            val id = box.current(threadId)
            val thread = box.threads.find { it.id == id }
            val seq = upTo ?: box.told[id]?.lastOrNull()?.seq ?: thread?.last?.seq ?: return
            if (seq <= (box.seen[id] ?: 0)) return
            box.seen[id] = seq
            tell()
            id to (thread?.seenSeq ?: 0)
        }
        threads.asking.execute { quietly { repeatSeen(id, server) } }
    }

    /**
     * Tells the server how far the person has read, unless it knows. What does not
     * get there goes along with the next question.
     */
    private fun repeatSeen(id: String, server: Int) {
        val (whose, keys, body) = synchronized(lock) {
            val seq = box.seen[id] ?: return
            if (seq <= server || box.whose != person) return
            Triple(box.whose, myKeys, asking(id).put("seq", seq))
        }
        val status = host.exchange(SEEN_PATH, keys, body)?.status
        if (status !in 200..299) return
        synchronized(lock) {
            if (whose != box.whose) return
            box.threads = box.threads.map { if (it.id == id) it.copy(seenSeq = maxOf(it.seenSeq, body.getInt("seq"))) else it }
        }
    }

    /** [onResult] gets the threads, the one with the newest message first. */
    fun threads(onResult: (MessagesResult<List<MessageThread>>) -> Unit) = ask(onResult) {
        askForThreads()
        news().threads
    }

    /** [onResult] gets the messages of a thread, the oldest first, with the ones that are still on their way. */
    fun messages(threadId: String, onResult: (MessagesResult<List<ThreadMessage>>) -> Unit) = ask(onResult) {
        askForMessages(threadId)
        val news = news()
        news.messages[news.renamed.endOf(threadId)] ?: throw NoMessages(MessagesError.NOT_FOUND)
    }

    private fun <T> ask(onResult: (MessagesResult<T>) -> Unit, work: () -> T) = threads.asking.execute {
        val result = try {
            MessagesResult.Success(work())
        } catch (no: NoMessages) {
            MessagesResult.Failure(no.error)
        } catch (t: Throwable) {
            // An answer that is none, like the page of a hotel's Wi-Fi.
            log.warn("the messages could not be read: ${t.message}")
            MessagesResult.Failure(MessagesError.NO_ANSWER)
        }
        quietly { onResult(result) }
    }

    // ── writing ─────────────────────────────────────────────────────────────

    /** What became of a text: a message, or a reason why it is none. */
    sealed class Written {
        data class Message(val message: OutgoingMessage) : Written()

        data class Refused(val reason: String) : Written()
    }

    /**
     * Writes a message down and tries to send it. Null as [threadId] begins a new
     * thread.
     */
    fun send(text: String, threadId: String?, kind: FeedbackKind?, onResult: (SendMessageResult) -> Unit) {
        val message = when (val written = write(text, threadId, kind)) {
            is Written.Message -> written.message
            is Written.Refused -> return onResult(SendMessageResult.Rejected(written.reason))
        }
        sendWaiting {
            val left = outbox.load().find { it.clientId == message.clientId }
            onResult(
                when {
                    left == null -> SendMessageResult.Sent(synchronized(lock) { box.current(message.threadId) })
                    left.isStopped -> SendMessageResult.Rejected("the server does not take it")
                    else -> SendMessageResult.Queued(left.threadId)
                },
            )
        }
    }

    /**
     * The first half of [send]. It waits for no request, and from here on the
     * message is on the screen.
     */
    fun write(text: String, threadId: String?, kind: FeedbackKind?): Written = synchronized(lock) {
        val body = text.trim()
        if (body.isEmpty()) return refuse("the message is empty")
        if (body.length > MessageRules.MOST_CHARACTERS) {
            return refuse("the message is too long (max ${MessageRules.MOST_CHARACTERS})")
        }
        sortOut()
        val key = keysForWriting().firstOrNull() ?: return refuse("the device keeps no key for the answer")
        val clientId = UUID.randomUUID().toString()
        val message = OutgoingMessage(
            clientId = clientId,
            body = body,
            threadId = threadId?.let(box::current) ?: OutgoingMessage.newThread(clientId),
            person = AccessKey.mark(key),
            kind = kind?.wire,
            metadata = deviceContext(),
            at = now(),
        )
        var hasRoom = true
        val isKept = outbox.change { messages ->
            hasRoom = messages.count { it.person == message.person } < MessageRules.MOST_OUTGOING
            if (hasRoom) messages + message else messages
        }
        if (!hasRoom) return refuse("too many messages are waiting")
        if (!isKept) return refuse("the message could not be written down")
        tell()
        Written.Message(message)
    }

    private fun refuse(reason: String): Written {
        log.warn("sendMessage: $reason")
        return Written.Refused(reason)
    }

    /** The same as with feedback, for the one who answers. */
    private fun deviceContext(): Map<String, String> = with(host.device) {
        listOf("osVersion" to osVersion, "deviceModel" to deviceModel, "locale" to locale, "appVersion" to appVersion)
            .mapNotNull { (name, value) -> value?.let { name to it } }
            .toMap()
    }

    /** The person tapped on a message that did not arrive. */
    fun sendAnew(clientId: String) {
        outbox.change { all -> all.map { if (it.clientId == clientId) MessageRules.anew(it, now()) else it } }
        tell()
        sendWaiting()
    }

    /** The person gave up a message that did not arrive. */
    fun drop(clientId: String) {
        outbox.change { all -> all.filter { it.clientId != clientId } }
        tell()
    }

    /** Another round for everything that waits, whoever wrote it. */
    fun sendAgain() {
        if (isRetired || outbox.load().isEmpty()) return
        outbox.change { all -> all.map { MessageRules.again(it, now()) } }
        tell()
        sendWaiting()
    }

    /** Sends what is due, and then does what comes [after]. */
    fun sendWaiting(after: () -> Unit = { }) = threads.sending.execute {
        quietly(::pass)
        quietly(after)
    }

    /** On one thread, so never two at a time. */
    private fun pass() {
        synchronized(lock) { callOff() }
        val tries = HashMap<String, Int>()
        while (!isRetired) {
            val message = MessageRules.next(outbox.load(), now()) ?: break
            // A thread that is gone costs a second try. Anything beyond is an
            // error, and so is a file that does not change. The same message
            // would go out forever, so it waits for the next start of the app.
            val number = (tries[message.clientId] ?: 0) + 1
            tries[message.clientId] = number
            if (number > 2 || !sendOut(message)) return tell()
            tell()
        }
        tell()
        tryLater()
    }

    private fun callOff() {
        nextTry?.invoke()
        nextTry = null
    }

    private fun tryLater() {
        val due = MessageRules.first(outbox.load()).mapNotNull(MessageRules::due).minOrNull() ?: return
        synchronized(lock) {
            callOff()
            if (!isRetired) nextTry = threads.later((due - now()).coerceIn(500, 3_600_000)) { sendWaiting() }
        }
    }

    /**
     * Returns false when the outbox could not be changed after that, and the same
     * message would be next again.
     */
    private fun sendOut(message: OutgoingMessage): Boolean {
        // Null when somebody else wrote it, who is not to be seen here.
        var whose: String? = null
        val (owner, body) = synchronized(lock) {
            sortOut()
            val owner = ownerOf(message.person) ?: return sendNothing(message)
            if (owner.id == host.userId) whose = box.whose
            owner to writing(message, owner)
        }
        val response = host.exchange(WRITE_PATH, owner.keys, body)
        val isSuccess = response?.status in 200..299
        val stored = try {
            if (isSuccess) JSONObject(response!!.body).takeIf { it.opt("ok") == true } else null
        } catch (_: JSONException) {
            null
        }
        val told = try {
            stored?.optJSONObject("message")?.let(ToldMessage::of)
        } catch (_: JSONException) {
            null
        }
        // A page of a hotel's Wi-Fi or a company's proxy is no answer of the server.
        val isOurs = !isSuccess || stored != null
        val answer = if (isOurs) MessageRules.answer(response?.status, told != null, response?.retryAfter) else MessageRules.answer(null)
        val threadId = stored?.text("threadId") ?: message.threadId
        val at = now()
        val isWritten = outbox.change { all ->
            all.mapNotNull { if (it.clientId == message.clientId) MessageRules.after(answer, it, at) else it }.map {
                when {
                    it.person != message.person -> it
                    answer == Answer.Off -> it.copy(rests = true)
                    it.threadId != message.threadId -> it
                    // All of them go on together in the new one.
                    answer == Answer.Gone -> it.copy(threadId = OutgoingMessage.newThread(message.clientId))
                    answer == Answer.Stored -> it.copy(threadId = threadId)
                    else -> it
                }
            }
        }
        synchronized(lock) {
            sortOut()
            if (whose != null && whose == box.whose) learn(answer, message, threadId, told, stored)
        }
        when (answer) {
            Answer.Stored, Answer.Accepted -> log.debug("a message arrived")
            Answer.Off -> noteOff(response)
            Answer.Gone -> log.info("the thread of a message is gone, so it begins a new one")
            is Answer.Later -> log.debug("a message waits: ${response?.status ?: "no connection"}")
            Answer.Refused -> log.error("${response?.status} from $WRITE_PATH, a message was not taken")
        }
        return isWritten
    }

    /** There is no key for this message. */
    private fun sendNothing(message: OutgoingMessage): Boolean {
        if (ring.owners() == null) {
            // Nobody can say now. The next start of the app may know more.
            return outbox.change { all -> all.map { if (it.person == message.person) it.copy(rests = true) else it } }
        }
        // The key is lost. So nobody would see the message again, or the answer.
        log.warn("a message is dropped, because its key is not there any more")
        return outbox.change { all -> all.filter { it.person != message.person } }
    }

    private fun writing(message: OutgoingMessage, owner: KeyOwner): JSONObject {
        val isHere = owner.id == host.userId
        val isNew = OutgoingMessage.isNew(message.threadId)
        return JSONObject()
            .put("bundleId", host.device.bundleId)
            .put("platform", host.device.platform)
            .put("appUserId", owner.id)
            // The server keeps it with a user it creates, as on `identify`.
            .put("anonymousAppUserId", if (isHere && host.isSignedIn) host.anonymousId else null)
            .put("userHash", if (isHere) host.userHash else null)
            .put("clientId", message.clientId)
            .put("threadId", if (isNew) null else message.threadId)
            .put("message", message.body)
            .put("kind", if (isNew) message.kind else null)
            .put("metadata", if (isNew && message.metadata.isNotEmpty()) JSONObject(message.metadata) else null)
    }

    private fun learn(answer: Answer, message: OutgoingMessage, threadId: String, told: ToldMessage?, stored: JSONObject?) {
        when (answer) {
            Answer.Stored -> {
                box.isOn = true
                box.replies = stored?.optBoolean("replies", box.replies) ?: box.replies
                if (threadId != message.threadId) box.renamed += message.threadId to threadId
                // The rest of a thread that was not opened yet is still to be asked
                // for, so its `rev` stays behind.
                if (threadId in box.told || OutgoingMessage.isNew(message.threadId)) {
                    learn(listOf(told!!), threadId)
                } else {
                    box.threads = box.threads.map { if (it.id == threadId) it.copy(last = told!!) else it }
                }
            }
            Answer.Accepted -> box.unkept += message
            Answer.Off -> {
                box.isOn = false
                box.isKnown = true
            }
            Answer.Gone -> {
                box.threads = box.threads.filter { it.id != message.threadId }
                box.told.remove(message.threadId)
                box.renamed += message.threadId to OutgoingMessage.newThread(message.clientId)
            }
            is Answer.Later, Answer.Refused -> Unit
        }
    }

    /** Nothing in here may ever reach the app. */
    private fun quietly(work: () -> Unit) {
        try {
            work()
        } catch (_: NoMessages) {
        } catch (t: Throwable) {
            log.error("swallowed: ${t.message}")
        }
    }

    companion object {
        const val WRITE_PATH = "/api/sdk/v1/messages"
        const val THREADS_PATH = "/api/sdk/v1/threads"
        const val NEWS_PATH = "/api/sdk/v1/threads/messages"
        const val SEEN_PATH = "/api/sdk/v1/threads/seen"

        private const val RECENT_MS = 10_000L
    }
}
