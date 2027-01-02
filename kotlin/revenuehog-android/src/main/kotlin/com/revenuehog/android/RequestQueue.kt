package com.revenuehog.android

import com.revenuehog.android.messages.text
import org.json.JSONArray
import org.json.JSONObject

internal data class PendingRequest(
    val path: String,
    val body: String,
    /** The mark of the access key it goes out with (`AccessKey.mark`). The key itself is not in here. */
    val access: String? = null,
)

/**
 * FIFO queue of undelivered requests, persisted through the [KeyValueStore].
 * Identify and attribute are idempotent, and every event and all feedback carry
 * an id, so their replays are safe. Only touched from the client's
 * single-threaded executor.
 */
internal class RequestQueue(
    private val store: KeyValueStore,
    private val maxCount: Int = 100,
) {
    fun load(): List<PendingRequest> = try {
        val raw = store.get(KEY) ?: return emptyList()
        val array = JSONArray(raw)
        (0 until array.length()).mapNotNull { i ->
            val item = array.optJSONObject(i) ?: return@mapNotNull null
            PendingRequest(item.getString("path"), item.getString("body"), item.text("access"))
        }
    } catch (_: Throwable) {
        emptyList()
    }

    /** Writes the queue. Returns whether the write landed. */
    fun save(items: List<PendingRequest>): Boolean = try {
        if (items.isEmpty()) {
            store.putChecked(KEY, null)
        } else {
            val array = JSONArray()
            for (item in items) {
                array.put(JSONObject().put("path", item.path).put("body", item.body).put("access", item.access))
            }
            store.putChecked(KEY, array.toString())
        }
    } catch (_: Throwable) {
        // storage failed: never crash the host
        false
    }

    /**
     * Appends [item], keeping the queue to [maxCount]. Event batches and taps on
     * links make the room, oldest first; only when none is queued does the
     * oldest request go. They never make room for themselves: a full queue does
     * not take them. So a backlog of events can never cost a purchase's attribution or
     * feedback its place. A login never goes, because one person would be two
     * users without it. Returns whether [item] was written.
     */
    fun append(item: PendingRequest): Boolean {
        val items = load().toMutableList()
        if (items.size >= maxCount && item.isOnlyEvents) return false
        items.add(item)
        while (items.size > maxCount) {
            val spare = items.indexOfFirst { it.isOnlyEvents }
            val victim = if (spare == -1) items.indexOfFirst { !it.isLogin } else spare
            items.removeAt(maxOf(victim, 0))
        }
        return item in items && save(items)
    }

    /**
     * Removes the head if it is still [item]. A flush only ever delivers the
     * head and nothing is put in front of it, so a different head means an
     * append over the cap evicted [item] while it was out for delivery.
     * Returns false only when the removal could not be written.
     */
    fun removeHead(item: PendingRequest): Boolean {
        val items = load()
        if (items.firstOrNull() != item) return true
        return save(items.drop(1))
    }

    /** Keeps only the queued events and taps that [stays] accepts, and drops a batch that ends up empty. */
    fun keepEvents(stays: (JSONObject) -> Boolean) {
        val items = load()
        val kept = items.mapNotNull { it.keepEvents(stays) }
        if (kept != items) save(kept)
    }

    fun clear() = save(emptyList())

    private companion object {
        const val KEY = "rh_queue"
    }
}

internal val PendingRequest.isEventBatch: Boolean
    get() = path == Payloads.EVENTS_PATH

internal val PendingRequest.isLinkTap: Boolean
    get() = path == Payloads.LINK_TAP_PATH

/** What a full queue gives up first (see [RequestQueue.append]). */
internal val PendingRequest.isOnlyEvents: Boolean
    get() = isEventBatch || isLinkTap

/** A login, which makes one user of two. The current user reported again, or their attributes, are none. */
internal val PendingRequest.isLogin: Boolean
    get() = path == Payloads.IDENTIFY_PATH && try {
        JSONObject(body).has("anonymousAppUserId")
    } catch (_: Throwable) {
        false
    }

/**
 * The request with only the events that [stays] accepts. Null for a batch that
 * ends up empty. A tap on a link goes as its event would.
 */
internal fun PendingRequest.keepEvents(stays: (JSONObject) -> Boolean): PendingRequest? {
    if (isLinkTap) return takeIf { stays(JSONObject().put("name", AutomaticGate.LINK_OPENED)) }
    if (!isEventBatch) return this
    return try {
        val json = JSONObject(body)
        val events = json.getJSONArray("events").let { all -> (0 until all.length()).map(all::getJSONObject) }
        val kept = events.filter(stays)
        when {
            kept.size == events.size -> this
            kept.isEmpty() -> null
            else -> copy(body = json.put("events", JSONArray(kept)).toString())
        }
    } catch (_: Throwable) {
        this
    }
}
