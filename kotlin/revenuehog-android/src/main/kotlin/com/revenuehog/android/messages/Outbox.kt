package com.revenuehog.android.messages

import org.json.JSONArray

/**
 * Messages that the server does not have yet, in a file of their own. The request
 * queue gives up what is old when it is full, and drops what the server refuses.
 * A text that somebody wrote has to stay, and they have to see that it did not
 * arrive. There is one of these in a process, as of [KeyRing].
 */
internal class Outbox(private val kept: Kept) {
    fun load(): List<OutgoingMessage> = read().orEmpty()

    /** Null when nobody can say now. Writing would replace what is there. */
    @Synchronized
    private fun read(): List<OutgoingMessage>? = kept.read()?.let { text ->
        try {
            val all = JSONArray(text.ifEmpty { "[]" })
            (0 until all.length()).map { OutgoingMessage.of(all.getJSONObject(it)) }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    /** Returns whether the file holds what [change] left. */
    @Synchronized
    fun change(change: (List<OutgoingMessage>) -> List<OutgoingMessage>): Boolean {
        val before = read() ?: return false
        val after = change(before)
        if (after == before) return true
        return kept.write(if (after.isEmpty()) "" else JSONArray(after.map { it.toJson() }).toString())
    }
}
