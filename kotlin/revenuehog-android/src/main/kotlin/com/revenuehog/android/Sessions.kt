package com.revenuehog.android

import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom

/** The totals of one record, as the server takes them. */
internal data class SessionTotals(
    val appUserId: String,
    val day: String,
    val key: String,
    val sessions: Int,
    val cold: Int,
    val seconds: Long,
    val extras: SessionExtras = SessionExtras(),
) {
    /**
     * What the server has to know. A record that changed in none of these is
     * not sent again. Without extras it is the text 0.11.0 stored.
     */
    val numbers: String get() = "$sessions/$cold/$seconds $extras".trimEnd()

    fun toJson(): JSONObject = JSONObject()
        .put("appUserId", appUserId)
        .put("day", day)
        .put("key", key)
        .put("sessions", sessions)
        .put("cold", cold)
        .put("seconds", seconds)
        .also(extras::putInto)
}

/**
 * How often and how long the app is used. Sessions happen all the time, so
 * they are added up per user and UTC day, and only the totals are sent, as
 * often as it takes. The server keeps the highest numbers of each key, so a
 * total that arrives twice counts once, and a lost one is made up for by the
 * next. The same records hold the widgets in use, the time launches took and
 * the screens people saw. Widgets and screens can go down again, so there the
 * server believes the copy with more sessions, or with more seconds in them.
 *
 * One instance lives as long as the process, because the session under way
 * does. The totals live in [store]. Two threads use it, so every function
 * holds the lock of the instance.
 */
internal class Sessions(
    private val store: KeyValueStore,
    private val now: () -> Long,
    private val newKey: () -> String = ::randomKey,
) {
    private var onScreen = false
    private var leftAt: Long? = null

    /** The session under way is the first of its process. */
    private var cold = true

    /** The session under way is part of the open record. */
    private var counted = false

    /** The moment up to which its time is added up. Null while no time is recorded. */
    private var addedUntil: Long? = null

    /** Sessions are recorded for somebody, whether or not the app is on screen. */
    private var recording = false

    /** The extras that may be recorded, by the names of their switches. Null until [allow] says it. */
    private var allowed: Set<String>? = null

    /** How many widgets there were at the last look. */
    private var widgets: Int? = null

    /** Works out which screen is showing. Use it only under the lock of this instance. */
    val screens = Screens(::show)

    /** The screen that is showing, and whether the open record has its view. */
    private var screen: String? = null
    private var viewed = false

    /** The screen that got the last exit, for as long as coming back takes it away again. */
    private var exited: String? = null

    /**
     * The app came to the foreground: a new session, or the last one after a
     * short break. [user] is null while sessions are switched off. [at] is the
     * wall clock, [tick] a clock that never jumps and goes on in deep sleep.
     */
    @Synchronized
    fun appeared(user: String?, at: Long, tick: Long) {
        if (!onScreen) {
            onScreen = true
            val left = leftAt
            if (left == null || tick - left > BREAK_MS) {
                cold = left == null
                counted = false
                // The activity that is about to resume says what this session begins with.
                screen = null
                viewed = false
            } else {
                exited?.let { name -> edit { update(AutomaticGate.SCREENS) { it.returnedTo(name) } } }
            }
            exited = null
        }
        refresh(user, at, tick)
    }

    @Synchronized
    fun left(tick: Long) {
        if (!onScreen) return
        screens.settle()
        edit {
            addTime(tick)
            exited = screen?.takeIf { name -> viewed && update(AutomaticGate.SCREENS) { it.leftFrom(name) } }
        }
        onScreen = false
        leftAt = tick
    }

    /**
     * Adds up the time so far. From here on the session under way is recorded
     * for [user], or not at all when that is null. Counts it unless it already
     * was: a session that began while recording was off counts when it is
     * switched on.
     */
    @Synchronized
    fun refresh(user: String?, at: Long, tick: Long) = edit {
        addTime(tick)
        recording = user != null
        if (user == null || !onScreen) return@edit
        addedUntil = tick
        if (!counted) count(user, ChurnSurveyRules.utcDay(at))
        // A new record knows as much as the one before it.
        widgets?.let { count -> update(AutomaticGate.WIDGETS) { it.copy(widgets = count) } }
        view()
    }

    private fun Book.count(user: String, day: String) {
        counted = true
        val record = openRecord()?.takeIf { it.appUserId == user && it.day == day }
            ?: Record(user, day, newKey()).also {
                records.add(it)
                open = it.key
            }
        if (record.sessions < MAX_SESSIONS) {
            record.sessions++
            if (cold) record.cold++
        }
    }

    /**
     * Says which extras may be recorded, by the names of their switches. The
     * others are thrown away, also where they wait to be sent.
     */
    @Synchronized
    fun allow(switches: Set<String>) {
        if (switches == allowed) return
        allowed = switches
        if (AutomaticGate.SCREENS !in switches) viewed = false
        edit { for (record in records) record.extras = record.extras.only(switches) }
    }

    /** So many of the app's widgets are in use. */
    @Synchronized
    fun widgets(count: Int) {
        widgets = count
        edit { update(AutomaticGate.WIDGETS) { it.copy(widgets = count) } }
    }

    /** The app took so long to start. */
    @Synchronized
    fun launched(ms: Long) = edit { update(AutomaticGate.LAUNCH_TIME) { it.launched(ms) } }

    /** From [screens]: this one is showing. The same one again is no new view, unless a session began. */
    private fun show(name: String) {
        if (name == screen && viewed) return
        screen = name
        viewed = false
        // Named before the app is on screen, it gets its view with the session.
        if (onScreen && recording) edit { view() }
    }

    private fun Book.view() {
        val name = screen ?: return
        if (!viewed) viewed = update(AutomaticGate.SCREENS) { it.viewed(name) }
    }

    /** Changes one of the extras of the open record, if it may be recorded. Returns whether it did. */
    private fun Book.update(switch: String, change: (SessionExtras) -> SessionExtras): Boolean {
        val record = openRecord()
        if (record == null || !recording || !counted || switch !in allowed.orEmpty()) return false
        val before = record.extras
        record.extras = change(before)
        return record.extras != before
    }

    /** An anonymous user logged in: the same person, so the records move and keep their keys. */
    @Synchronized
    fun loggedIn(anonymousId: String, userId: String) = edit {
        for (record in records) if (record.appUserId == anonymousId) record.appUserId = userId
    }

    /** Someone else uses the app now. A new record begins, and the session under way is its first. */
    @Synchronized
    fun switchedUser(user: String?, at: Long, tick: Long) {
        screens.settle()
        edit {
            addTime(tick)
            open = null
        }
        counted = false
        viewed = false
        exited = null
        refresh(user, at, tick)
    }

    /** Throws away everything recorded so far. */
    @Synchronized
    fun forget() {
        store.put(KEY, null)
        counted = false
        addedUntil = null
        widgets = null
        screens.forget()
        screen = null
        viewed = false
        exited = null
    }

    /** The totals the server does not have yet. */
    @Synchronized
    fun pending(): List<SessionTotals> =
        load().records.filter { it.totals().numbers != it.accepted }.map { it.totals() }

    /** The server has these. Totals that grew in the meantime stay pending. */
    @Synchronized
    fun accepted(sent: List<SessionTotals>) {
        if (sent.isEmpty()) return
        edit { for (totals in sent) records.find { it.key == totals.key }?.accepted = totals.numbers }
    }

    // ── the records ─────────────────────────────────────────────────────────

    private class Record(
        var appUserId: String,
        val day: String,
        val key: String,
        var sessions: Int = 0,
        var cold: Int = 0,
        var ms: Long = 0,
        /** [SessionTotals.numbers] as the server last took them. */
        var accepted: String? = null,
        var extras: SessionExtras = SessionExtras(),
    ) {
        fun totals() =
            SessionTotals(appUserId, day, key, sessions, cold, (ms / 1_000).coerceAtMost(MAX_SECONDS), extras)
    }

    /** [open] is the key of the record that goes on growing. The others only wait to be sent. */
    private class Book(var open: String?, val records: MutableList<Record>) {
        fun openRecord(): Record? = records.find { it.key == open }
    }

    private fun Book.addTime(tick: Long) {
        val from = addedUntil ?: return
        addedUntil = null
        openRecord()?.let { it.ms += (tick - from).coerceAtLeast(0) }
    }

    private fun edit(change: Book.() -> Unit) {
        val book = load()
        book.change()
        save(book)
    }

    private fun load(): Book = try {
        val json = JSONObject(store.get(KEY) ?: "{}")
        val items = json.optJSONArray("records") ?: JSONArray()
        val records = (0 until items.length()).mapNotNullTo(ArrayList()) { i ->
            val item = items.optJSONObject(i) ?: return@mapNotNullTo null
            Record(
                appUserId = item.getString("appUserId"),
                day = item.getString("day"),
                key = item.getString("key"),
                sessions = item.getInt("sessions"),
                cold = item.getInt("cold"),
                ms = item.getLong("ms"),
                accepted = item.optString("accepted").ifEmpty { null },
                extras = SessionExtras.from(item),
            )
        }
        Book(json.optString("open").ifEmpty { null }, records).also { tidy(it) }
    } catch (_: Throwable) {
        Book(null, ArrayList())
    }

    private fun save(book: Book) {
        tidy(book)
        if (book.records.isEmpty()) return store.put(KEY, null)
        val items = JSONArray()
        for (record in book.records) {
            val item = JSONObject()
                .put("appUserId", record.appUserId)
                .put("day", record.day)
                .put("key", record.key)
                .put("sessions", record.sessions)
                .put("cold", record.cold)
                .put("ms", record.ms)
            record.extras.putInto(item)
            record.accepted?.let { item.put("accepted", it) }
            items.put(item)
        }
        val json = JSONObject().put("records", items)
        book.open?.let { json.put("open", it) }
        store.put(KEY, json.toString())
    }

    /** Drops what the server has or would no longer take, and keeps the newest of the rest. */
    private fun tidy(book: Book) {
        val today = now()
        val days = ChurnSurveyRules.utcDay(today - MAX_AGE_DAYS * DAY_MS)..ChurnSurveyRules.utcDay(today + DAY_MS)
        book.records.removeAll { it.day !in days || (it.key != book.open && it.accepted == it.totals().numbers) }
        while (book.records.size > MAX_RECORDS) book.records.removeAt(0)
    }

    companion object {
        /** Away for no longer than this, and the same session goes on. */
        const val BREAK_MS = 30_000L
        const val MAX_RECORDS = 14
        private const val MAX_AGE_DAYS = 7
        private const val DAY_MS = 86_400_000L
        private const val MAX_SESSIONS = 1_000
        private const val MAX_SECONDS = 86_400L
        private const val KEY = "rh_sessions"

        /** 16 random hex characters. */
        fun randomKey(): String = java.lang.Long.toHexString(SecureRandom().nextLong()).padStart(16, '0')
    }
}
