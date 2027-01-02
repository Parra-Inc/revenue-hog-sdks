package com.revenuehog.android.messages

import com.revenuehog.android.MessageThread
import com.revenuehog.android.ThreadMessage

/** What the app shows of the messages, and all it has to know. */
internal data class MessageNews(
    /** The app takes new messages. */
    val isOn: Boolean = true,
    /** Somebody can answer in the thread. */
    val replies: Boolean = false,
    /** The server has answered since the app was started. */
    val isKnown: Boolean = false,
    /** This person has written from this device, or got an answer. */
    val hasWritten: Boolean = false,
    /** The one with the newest message first. */
    val threads: List<MessageThread> = emptyList(),
    /** By thread, as far as they were asked for. */
    val messages: Map<String, List<ThreadMessage>> = emptyMap(),
    /** The place in its thread of each message that the server has, by its ID. */
    val numbers: Map<String, Int> = emptyMap(),
    /** Threads that have another ID since their first message arrived. */
    val renamed: Map<String, String> = emptyMap(),
) {
    val unread: Int get() = threads.sumOf { it.unread }
}

/** Follows a thread that got its ID, and then perhaps was gone and began anew. */
internal fun Map<String, String>.endOf(id: String): String {
    var end = id
    repeat(size + 1) { end = this[end] ?: end }
    return end
}

/**
 * Tells everybody who listens what is new. It outlives the client, because an
 * app may call `configure()` again while a screen is open.
 */
internal class MessageHub {
    private val listeners = mutableListOf<(MessageNews) -> Unit>()
    private val drafts = HashMap<String, String>()

    @get:Synchronized
    var news = MessageNews()
        private set

    /** Whether the app has shown messages, or their number, since it was started. */
    @get:Synchronized
    var isUsed = false
        private set

    @Synchronized
    fun use() {
        isUsed = true
    }

    /**
     * What somebody has typed and not sent, by thread, for when the screen is
     * opened again. Gone with the person and with the app.
     */
    @Synchronized
    fun draft(thread: String): String = drafts[thread].orEmpty()

    @Synchronized
    fun setDraft(thread: String, text: String) {
        if (text.isEmpty()) drafts.remove(thread) else drafts[thread] = text
    }

    @Synchronized
    fun forgetDrafts() = drafts.clear()

    fun tell(news: MessageNews) {
        val all = synchronized(this) {
            if (news == this.news) return
            this.news = news
            listeners.toList()
        }
        all.forEach { it(news) }
    }

    /** Begins with what is known now. The result ends it. */
    fun listen(listener: (MessageNews) -> Unit): () -> Unit {
        val now = synchronized(this) {
            listeners.add(listener)
            news
        }
        listener(now)
        return { synchronized(this) { listeners.remove(listener) } }
    }

    /** The unread number, now and each time it changes. */
    fun unread(listener: (Int) -> Unit): () -> Unit {
        var told: Int? = null
        val lock = Any()
        return listen { news ->
            val isNew = synchronized(lock) { (told != news.unread).also { told = news.unread } }
            if (isNew) listener(news.unread)
        }
    }
}
