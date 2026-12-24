package com.revenuehog.android

/**
 * Tiny persistence seam. Production uses SharedPreferences (see
 * [RevenueHog.configure]); JVM unit tests use an in-memory map.
 */
interface KeyValueStore {
    fun get(key: String): String?

    /** `null` removes the key. */
    fun put(key: String, value: String?)
}

/**
 * Writes [value] and reads it back, because a store may keep a failure to
 * itself. Returns whether the write landed. Whatever sends until storage is
 * empty has to know, or it would send the same thing forever.
 */
internal fun KeyValueStore.putChecked(key: String, value: String?): Boolean {
    put(key, value)
    return get(key) == value
}
