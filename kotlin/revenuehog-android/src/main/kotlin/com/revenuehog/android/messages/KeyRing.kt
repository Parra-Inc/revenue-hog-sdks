package com.revenuehog.android.messages

import org.json.JSONArray
import org.json.JSONObject

/** The keys that open the messages of one person on this device. */
internal data class KeyOwner(
    /** The user ID, or the anonymous one of somebody who has not signed in. */
    val id: String,
    /** The first one is for what is written next. */
    val keys: List<String> = emptyList(),
    /** When the last message came or went, as far as this device knows. In ms. */
    val newest: Long? = null,
)

/** What happens to the keys of everybody who wrote on this device. */
internal object KeyOwners {
    /** As many as a request may show. */
    const val MOST_KEYS = 5

    /** People who wrote on one device. The ones who did so the longest ago go. */
    const val MOST_OWNERS = 20

    fun give(owners: List<KeyOwner>, keys: List<String>, newest: Long?, to: String): List<KeyOwner> {
        val before = owners.of(to) ?: KeyOwner(to)
        val all = (before.keys + keys).distinct()
        val owner = before.copy(
            // The one that writes stays, and the oldest of the others go.
            keys = if (all.size > MOST_KEYS) all.take(1) + all.takeLast(MOST_KEYS - 1) else all,
            newest = listOfNotNull(before.newest, newest).maxOrNull(),
        )
        return (owners.filter { it.id != to } + owner).takeLast(MOST_OWNERS)
    }

    /**
     * Somebody has another ID from now on: a guest who signs in. What they wrote
     * goes with them, next to what the new ID has written here before. Nothing
     * stays under the old one, which may be the ID that the app gives to everybody
     * who has not signed in on this device. Except for the keys in [staying],
     * which are somebody's who may be another person.
     */
    fun hand(owners: List<KeyOwner>, from: String, to: String, staying: Set<String> = emptySet()): List<KeyOwner> {
        val owner = owners.of(from)
        if (from == to || owner == null) return owners
        val (left, moving) = owner.keys.partition { it in staying }
        val rest = owners.mapNotNull { if (it.id != from) it else owner.copy(keys = left).takeIf { left.isNotEmpty() } }
        return if (moving.isEmpty() && staying.isNotEmpty()) rest else give(rest, moving, owner.newest, to)
    }

    fun parse(text: String): List<KeyOwner> = try {
        val all = JSONArray(text.ifEmpty { "[]" })
        (0 until all.length()).map { i ->
            val json = all.getJSONObject(i)
            val keys = json.getJSONArray("keys")
            KeyOwner(
                json.getString("id"),
                (0 until keys.length()).map(keys::getString),
                if (json.isNull("newest")) null else json.getLong("newest"),
            )
        }
    } catch (_: Throwable) {
        emptyList()
    }

    fun write(owners: List<KeyOwner>): String = JSONArray(
        owners.map { JSONObject().put("id", it.id).put("keys", JSONArray(it.keys)).put("newest", it.newest) },
    ).toString()
}

internal fun List<KeyOwner>.of(id: String): KeyOwner? = find { it.id == id }

/**
 * The keys of everybody who wrote on this device. They stay at `reset()`, each
 * under the ID of its owner. There is one of these in a process, however many
 * clients it has.
 */
internal class KeyRing(private val kept: Kept) {
    /** Null when nobody can say now. */
    @Synchronized
    fun owners(): List<KeyOwner>? = kept.read()?.let(KeyOwners::parse)

    /** Returns whether the keys are written down the way [change] left them. */
    @Synchronized
    fun change(change: (List<KeyOwner>) -> List<KeyOwner>): Boolean {
        val before = owners() ?: return false
        val after = change(before)
        return after == before || kept.write(KeyOwners.write(after))
    }
}
