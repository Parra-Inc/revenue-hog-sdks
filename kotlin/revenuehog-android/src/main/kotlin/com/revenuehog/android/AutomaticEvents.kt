package com.revenuehog.android

import org.json.JSONArray
import org.json.JSONObject
import java.util.Collections
import java.util.concurrent.atomic.AtomicReference

/**
 * What the SDK records by itself, in groups an app can choose from with
 * [Options.automaticEvents]. No group holds any content: no text, no links and
 * nothing a permission protects.
 */
enum class AutomaticEvent(internal vararg val names: String) {
    /**
     * Whether the rating prompt appeared and how long it stayed, after a call
     * to [RevenueHog.reviewPromptRequested]. Nobody can know the stars.
     */
    REVIEW_PROMPT("rh_review_prompt_shown", "rh_review_prompt_closed", "rh_review_prompt_not_shown"),

    /** How often and how long the app is used, as totals per day. */
    SESSIONS(AutomaticGate.SESSION),

    /** How people answer the questions for the permissions the app declares. */
    PERMISSIONS("rh_permission_answered"),

    /**
     * Purchases that were started, cancelled or failed, and restores. A
     * finished purchase is never recorded, the server learns it from Google.
     */
    PURCHASES("rh_purchase_started", "rh_purchase_cancelled", "rh_purchase_failed", "rh_restore_finished"),

    /** The app opened subscription management, see [RevenueHog.manageSubscriptionOpened]. */
    MANAGE_SUBSCRIPTION(AutomaticGate.SUBSCRIPTION_OPENED),
    ;

    companion object {
        /** The groups that are on unless an app chooses its own. All of them today. */
        @JvmField
        val STANDARD: Set<AutomaticEvent> = Collections.unmodifiableSet(values().toSet())
    }
}

/**
 * Decides whether an automatic event is recorded. The app's options, the run
 * time switch and the server all have to allow it, and every name has a limit
 * per day.
 */
internal class AutomaticGate(options: Options, private val store: KeyValueStore) {
    /** What the options leave on. */
    private val chosen: Set<String> =
        if (options.enableAutomaticEvents) options.automaticEvents.flatMapTo(HashSet()) { it.names.asList() } else emptySet()

    /** The run time switch. Null until someone sets it or a background thread reads it. */
    private val switch = AtomicReference<Boolean?>(null)

    private var serverOff: Set<String>? = null
    private var subscriptionOpenedAt: Long? = null

    /** The run time switch. Setting it takes effect at once, [rememberSwitch] keeps it. */
    var enabled: Boolean
        get() {
            if (switch.get() == null) switch.compareAndSet(null, store.get(KEY_SWITCHED_OFF) == null)
            return switch.get() != false
        }
        set(value) = switch.set(value)

    /** Switched off for sure. Reads no storage, so the main thread may ask. */
    val isKnownOff: Boolean get() = switch.get() == false

    fun rememberSwitch(enabled: Boolean) = store.put(KEY_SWITCHED_OFF, if (enabled) null else "1")

    /** Whether the app lets the SDK record [name]. */
    fun allowedByApp(name: String): Boolean = enabled && name in chosen

    /** Whether the app and the server let the SDK record [name]. */
    fun allows(name: String): Boolean {
        if (!allowedByApp(name)) return false
        val off = serverOff()
        return EVERYTHING !in off && name !in off
    }

    /**
     * Whether one more event is recorded, which counts it. [at] is the wall
     * clock when it happened, [tick] a clock that never jumps.
     */
    @Synchronized
    fun admit(name: String, at: Long, tick: Long): Boolean {
        if (!allows(name)) return false
        if (name == SUBSCRIPTION_OPENED) {
            // Two calls for one tap, from a button and the screen behind it.
            subscriptionOpenedAt?.let { if (tick - it < REPEAT_MS) return false }
        }
        val day = ChurnSurveyRules.utcDay(at)
        val counts = counts(day)
        val before = counts.optInt(name)
        if (before >= MAX_PER_DAY) return false
        store.put(KEY_COUNTS, counts.put(name, before + 1).toString())
        if (name == SUBSCRIPTION_OPENED) subscriptionOpenedAt = tick
        return true
    }

    private fun counts(day: String): JSONObject {
        val stored = try {
            JSONObject(store.get(KEY_COUNTS) ?: "{}")
        } catch (_: Throwable) {
            JSONObject()
        }
        return if (stored.optString("day") == day) stored else JSONObject().put("day", day)
    }

    /**
     * Takes the list from an answer. No list changes nothing, and an empty one
     * switches everything back on. Returns whether something changed.
     */
    @Synchronized
    fun serverSays(names: JSONArray?): Boolean {
        val off = names?.strings() ?: return false
        if (off == serverOff()) return false
        serverOff = off
        store.put(KEY_SERVER_OFF, if (off.isEmpty()) null else JSONArray(off).toString())
        return true
    }

    @Synchronized
    private fun serverOff(): Set<String> = serverOff ?: try {
        JSONArray(store.get(KEY_SERVER_OFF) ?: "[]").strings()
    } catch (_: Throwable) {
        emptySet()
    }.also { serverOff = it }

    private fun JSONArray.strings(): Set<String> = (0 until length()).mapNotNullTo(LinkedHashSet()) { opt(it) as? String }

    companion object {
        /** What the server calls the daily totals in its list. */
        const val SESSION = "rh_session"
        const val SUBSCRIPTION_OPENED = "rh_manage_subscription_opened"
        const val MAX_PER_DAY = 50
        private const val EVERYTHING = "*"
        private const val REPEAT_MS = 5_000L
        private const val KEY_SWITCHED_OFF = "rh_automatic_off"
        private const val KEY_SERVER_OFF = "rh_automatic_server_off"
        private const val KEY_COUNTS = "rh_automatic_counts"

        fun isAutomatic(name: String): Boolean = name.startsWith("rh_")
    }
}
