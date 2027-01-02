package com.revenuehog.android.messages

import com.revenuehog.android.FeedbackKind
import com.revenuehog.android.HogClient
import com.revenuehog.android.MessagesError
import com.revenuehog.android.MessagesResult
import com.revenuehog.android.ThreadMessage

/**
 * What the screen knows, and what it asks for. One for the list and all threads
 * that are opened from it. Main thread only.
 */
internal class MessagesModel(
    private val hub: MessageHub,
    private val client: () -> HogClient?,
    private val onMain: (() -> Unit) -> Unit,
    /** Runs a task on the main thread after so many ms. The result calls it off. */
    val later: (Long, () -> Unit) -> (() -> Unit),
    /** In ms. */
    private val now: () -> Long,
) {
    /** What the open page is about: a thread, or all of them. */
    data class Subject(val threadId: String?)

    var news = hub.news
        private set

    /** The last question had no answer. */
    var failed = false
        private set

    /** The thread that the server does not know, or not for this person. */
    private var missing: String? = null

    /** Something of this is different. */
    var onChange: () -> Unit = { }

    /** When the last message came or went, or the screen was opened. */
    private var lastChange = now()
    private var subject: Subject? = null

    /** Another one with each subject, so that the questions about the one before it end. */
    private var round = 0
    private var nextQuestion: (() -> Unit)? = null
    private var stopListening: (() -> Unit)? = null

    fun start() {
        if (stopListening != null) return
        hub.use()
        // An app that shows nothing of the messages until now has not heard of those that wait.
        client()?.withMessages { use() }
        stopListening = hub.listen { onMain { learn(hub.news) } }
    }

    fun stop() {
        askAbout(null)
        stopListening?.invoke()
        stopListening = null
    }

    private fun learn(next: MessageNews) {
        if (stopListening == null || next == news) return
        if (next.threads.map { it.last.id } != news.threads.map { it.last.id }) lastChange = now()
        news = next
        onChange()
    }

    /** The ID that a thread has by now. */
    fun current(threadId: String): String = news.renamed.endOf(threadId)

    fun isThere(threadId: String): Boolean = current(threadId).let { id -> news.threads.any { it.id == id } }

    /** Whether the thread was deleted, or belongs to somebody else. */
    fun isMissing(threadId: String): Boolean = !isThere(threadId) && (news.isKnown || missing == current(threadId))

    fun messages(threadId: String?): List<ThreadMessage> = threadId?.let { news.messages[current(it)] }.orEmpty()

    // ── asking ──────────────────────────────────────────────────────────────

    /** Asks as long as the subject stays the same, often at first and then less. Null asks about nothing. */
    fun askAbout(subject: Subject?) {
        if (subject == this.subject) return
        this.subject = subject
        round++
        nextQuestion?.invoke()
        nextQuestion = null
        lastChange = now()
        if (subject != null) goOn(subject, round)
    }

    private fun goOn(subject: Subject, round: Int) {
        ask(subject) {
            if (round != this.round) return@ask
            nextQuestion = later(MessageRules.pause(now() - lastChange)) { if (round == this.round) goOn(subject, round) }
        }
    }

    fun ask(subject: Subject, then: () -> Unit = { }) {
        fun answered(result: MessagesResult<*>) {
            val error = (result as? MessagesResult.Failure)?.error
            val hasFailed = error != null && error != MessagesError.NOT_FOUND
            val isMissing = error == MessagesError.NOT_FOUND && subject.threadId != null
            if (isMissing) missing = subject.threadId?.let(::current)
            if (hasFailed != failed || isMissing) {
                failed = hasFailed
                onChange()
            }
            then()
        }
        val client = client() ?: return answered(MessagesResult.Failure(MessagesError.NOT_RUNNING))
        client.withMessages {
            val onResult = { result: MessagesResult<*> -> onMain { answered(result) } }
            if (subject.threadId == null) threads(onResult) else messages(subject.threadId, onResult)
        }
    }

    // ── doing ───────────────────────────────────────────────────────────────

    /**
     * [done] gets the thread as soon as the message is written down. Null when it
     * could not be, and then the text belongs back in the field.
     */
    fun send(text: String, threadId: String?, kind: FeedbackKind?, done: (String?) -> Unit) {
        lastChange = now()
        val client = client() ?: return done(null)
        client.withMessages {
            val written = (write(text, threadId, kind) as? Messages.Written.Message)?.message
            onMain {
                // The page must not look for a thread that it has not heard of.
                learn(hub.news)
                done(written?.threadId)
            }
            if (written != null) sendWaiting()
        }
    }

    fun sendAnew(message: ThreadMessage) = act { sendAnew(message.id) }

    fun drop(message: ThreadMessage) = act { drop(message.id) }

    fun markSeen(threadId: String, upTo: Int) = act { markSeen(threadId, upTo) }

    private fun act(work: Messages.() -> Unit) {
        client()?.withMessages(work)
    }

    fun draft(threadId: String?): String = hub.draft(threadId.orEmpty())

    fun setDraft(threadId: String?, text: String) = hub.setDraft(threadId.orEmpty(), text)

    /** Names whoever uses the app, for what the system keeps while the app is not in memory. */
    val person: String? get() = client()?.messagesPerson
}
