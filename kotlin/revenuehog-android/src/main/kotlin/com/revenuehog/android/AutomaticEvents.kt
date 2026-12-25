package com.revenuehog.android

import org.json.JSONArray
import org.json.JSONObject
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * What the SDK records by itself, in groups an app can choose from with
 * [Options.automaticEvents]. No group holds any content: no text, no whole
 * links and nothing a permission protects.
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

    /**
     * Someone opened the app from a notification. Pushes that Firebase shows
     * itself are seen, others need [RevenueHog.notificationOpened].
     */
    NOTIFICATIONS(AutomaticGate.NOTIFICATION_OPENED),

    /**
     * A link opened the app: that it did, which of the app's own domains it
     * was on, and `utm_source` and `utm_campaign`. Never the rest of it. A tap
     * on one of the app's own short links is also counted for that link.
     */
    LINKS(AutomaticGate.LINK_OPENED),

    /** Sign-ins, see [RevenueHog.signInFinished]. Never who signed in. */
    SIGN_IN("rh_sign_in_finished"),

    /** How many of the app's widgets are on the home screen. Sent with [SESSIONS], so it needs them. */
    WIDGETS(AutomaticGate.WIDGETS),

    /**
     * Which screens people see and which one they leave the app from. Off
     * until the app asks for it. Activities are counted by the name of their
     * class, everything else with [RevenueHog.screen]. Needs [SESSIONS].
     */
    SCREENS(AutomaticGate.SCREENS),

    /** How long the app takes to start. Off until the app asks for it. Needs [SESSIONS]. */
    LAUNCH_TIME(AutomaticGate.LAUNCH_TIME),

    /**
     * That the app crashed, stopped responding or ran out of memory, and in
     * which version. Off until the app asks for it. Android 11 and later.
     */
    STABILITY("rh_app_crashed", "rh_app_hung", "rh_app_out_of_memory"),

    /** That something was copied in the app, never what. Off until the app asks for it. */
    COPIES("rh_content_copied"),
    ;

    companion object {
        /**
         * The groups that are on unless an app chooses its own: all but
         * [SCREENS], [LAUNCH_TIME], [STABILITY] and [COPIES]. One more is
         * `AutomaticEvent.STANDARD + AutomaticEvent.SCREENS`.
         */
        @JvmField
        val STANDARD: Set<AutomaticEvent> =
            Collections.unmodifiableSet(values().toSet() - setOf(SCREENS, LAUNCH_TIME, STABILITY, COPIES))
    }
}

/** Who a person signs in with, for [RevenueHog.signInFinished]. */
enum class SignInProvider(internal val wire: String) {
    GOOGLE("google"),
    APPLE("apple"),
    FACEBOOK("facebook"),
    MICROSOFT("microsoft"),
    GITHUB("github"),
    X("x"),
    DISCORD("discord"),
    PASSKEY("passkey"),

    /** Any other way, also with a mail address and a password. */
    OTHER("other"),
}

/** How a sign-in ended, for [RevenueHog.signInFinished]. */
enum class SignInResult(internal val wire: String) {
    FINISHED("finished"),

    /** The person closed it. */
    CANCELLED("cancelled"),
    FAILED("failed"),
}

/**
 * How often automatic events were switched off in this process. What was
 * recorded before the last time is thrown away, also when they are on again.
 * All clients share it: after a second `configure()` the first one may still
 * wait for an answer.
 */
internal class Refusals {
    private val counter = AtomicInteger()

    val count: Int get() = counter.get()

    /** The [count] up to which everything that waited is gone. SDK thread only. */
    var handled = 0

    fun add() {
        counter.incrementAndGet()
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

    /** When each of [ONCE] was last recorded. */
    private val recordedAt = HashMap<String, Long>()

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

    /** Whether the options leave [name] on. Reads no storage either. */
    fun isChosen(name: String): Boolean = name in chosen

    /** Whether the app lets the SDK record [name]. */
    fun allowedByApp(name: String): Boolean = enabled && isChosen(name)

    /** Whether the app and the server let the SDK record [name]. */
    fun allows(name: String): Boolean {
        if (!allowedByApp(name)) return false
        val off = serverOff()
        return EVERYTHING !in off && name !in off
    }

    /**
     * Whether one more event is recorded, which counts it. [now] is the wall
     * clock, [tick] a clock that never jumps when it happened. The day is the
     * one it is recorded on: a crash of yesterday is only heard of today.
     */
    @Synchronized
    fun admit(name: String, now: Long, tick: Long): Boolean {
        if (!allows(name)) return false
        // Two reports of one tap, from a button and the screen behind it.
        if (name in ONCE && isJustRecorded(name, tick)) return false
        // The link is what the notification opened, not an open of its own.
        if (name == LINK_OPENED && isJustRecorded(NOTIFICATION_OPENED, tick)) return false
        val day = ChurnSurveyRules.utcDay(now)
        val counts = counts(day)
        val before = counts.optInt(name)
        if (before >= MAX_PER_DAY) return false
        store.put(KEY_COUNTS, counts.put(name, before + 1).toString())
        if (name in ONCE) recordedAt[name] = tick
        return true
    }

    private fun isJustRecorded(name: String, tick: Long): Boolean = recordedAt[name]?.let { tick - it < REPEAT_MS } == true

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
        /** What the server calls the daily totals in its list, and the parts of them it can switch off alone. */
        const val SESSION = "rh_session"
        const val WIDGETS = "rh_widgets"
        const val SCREENS = "rh_screens"
        const val LAUNCH_TIME = "rh_launch_time"
        val EXTRAS = listOf(WIDGETS, SCREENS, LAUNCH_TIME)

        const val SUBSCRIPTION_OPENED = "rh_manage_subscription_opened"
        const val NOTIFICATION_OPENED = "rh_notification_opened"
        const val LINK_OPENED = "rh_opened_from_link"
        const val MAX_PER_DAY = 50

        /** Of these, one within [REPEAT_MS] of the last is the same one again. */
        private val ONCE = setOf(SUBSCRIPTION_OPENED, NOTIFICATION_OPENED, LINK_OPENED)
        private const val EVERYTHING = "*"
        private const val REPEAT_MS = 5_000L
        private const val KEY_SWITCHED_OFF = "rh_automatic_off"
        private const val KEY_SERVER_OFF = "rh_automatic_server_off"
        private const val KEY_COUNTS = "rh_automatic_counts"

        fun isAutomatic(name: String): Boolean = name.startsWith("rh_")
    }
}
