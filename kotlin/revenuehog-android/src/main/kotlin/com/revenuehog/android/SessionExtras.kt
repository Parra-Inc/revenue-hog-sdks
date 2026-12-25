package com.revenuehog.android

import org.json.JSONArray
import org.json.JSONObject

/** How often a screen was shown, and how often the app was left from it. */
internal data class Visits(val views: Int, val exits: Int = 0) {
    override fun toString() = "$views/$exits"
}

/**
 * What a record of the day can hold beside its sessions. Each part is there
 * only when its group is on, and an empty one is what 0.11.0 stored and sent.
 */
internal data class SessionExtras(
    /** How many of the app's widgets are in use. Null when that is not known, which is not zero. */
    val widgets: Int? = null,
    /** The launches that were measured, and the milliseconds they took together. */
    val launches: Int = 0,
    val launchMs: Long = 0,
    val screens: Map<String, Visits> = emptyMap(),
) {
    /** One more view, unless the day has its thirty names already. */
    fun viewed(name: String): SessionExtras {
        val before = screens[name]
        return when {
            before == null && screens.size >= MAX_SCREENS -> this
            before != null && before.views >= MAX_VIEWS -> this
            else -> copy(screens = screens + (name to Visits((before?.views ?: 0) + 1, before?.exits ?: 0)))
        }
    }

    /** The app was left from [name]. Never more often than it was shown. */
    fun leftFrom(name: String): SessionExtras {
        val before = screens[name]
        if (before == null || before.exits >= before.views) return this
        return copy(screens = screens + (name to before.copy(exits = before.exits + 1)))
    }

    /** It was not left after all. */
    fun returnedTo(name: String): SessionExtras {
        val before = screens[name]
        if (before == null || before.exits == 0) return this
        return copy(screens = screens + (name to before.copy(exits = before.exits - 1)))
    }

    fun launched(ms: Long): SessionExtras =
        if (launches >= MAX_LAUNCHES) this else copy(launches = launches + 1, launchMs = launchMs + ms)

    /** Without the parts whose switch is not among [allowed]. */
    fun only(allowed: Set<String>): SessionExtras = SessionExtras(
        widgets = widgets.takeIf { AutomaticGate.WIDGETS in allowed },
        launches = if (AutomaticGate.LAUNCH_TIME in allowed) launches else 0,
        launchMs = if (AutomaticGate.LAUNCH_TIME in allowed) launchMs else 0,
        screens = if (AutomaticGate.SCREENS in allowed) screens else emptyMap(),
    )

    /** Adds the parts there are, on the wire and in storage alike. */
    fun putInto(json: JSONObject) {
        widgets?.let { json.put("widgets", it) }
        if (launches > 0) json.put("launches", launches).put("launchMs", launchMs)
        if (screens.isEmpty()) return
        val all = JSONObject()
        for ((name, visits) in screens) all.put(name, JSONArray(listOf(visits.views, visits.exits)))
        json.put("screens", all)
    }

    /** The same text for the same content, and empty when there is none. */
    override fun toString() = listOfNotNull(
        widgets?.let { "widgets=$it" },
        if (launches > 0) "launches=$launches/$launchMs" else null,
        if (screens.isNotEmpty()) "screens=${screens.toSortedMap()}" else null,
    ).joinToString(" ")

    companion object {
        const val MAX_SCREENS = 30
        const val MAX_NAME = 60
        private const val MAX_VIEWS = 10_000
        private const val MAX_LAUNCHES = 1_000

        /** What [putInto] stored. */
        fun from(json: JSONObject): SessionExtras {
            val screens = LinkedHashMap<String, Visits>()
            json.optJSONObject("screens")?.let { all ->
                for (name in all.keys()) {
                    val visits = all.getJSONArray(name)
                    screens[name] = Visits(visits.getInt(0), visits.getInt(1))
                }
            }
            return SessionExtras(
                widgets = if (json.has("widgets")) json.getInt("widgets") else null,
                launches = json.optInt("launches"),
                launchMs = json.optLong("launchMs"),
                screens = screens,
            )
        }

        /**
         * A name for a screen as the server takes it, or null when nothing is
         * left of [raw]: one line, at most 60 characters.
         */
        fun screenName(raw: String): String? {
            val name = raw.replace(CONTROL, " ").trim()
            if (name.length <= MAX_NAME) return name.ifEmpty { null }
            // Not in the middle of a character that takes two places.
            val end = if (name[MAX_NAME - 1].isHighSurrogate()) MAX_NAME - 1 else MAX_NAME
            return name.substring(0, end).trim()
        }

        private val CONTROL = Regex("\\p{Cntrl}+")
    }
}
