package com.revenuehog.android

import org.json.JSONObject

/**
 * Who the person behind an ID given to `identify` is. One person who gets two
 * IDs would count as two users, and two people taken for one cannot be told
 * apart again. All three SDKs follow these rules, and their tests run the same
 * cases (`docs/logins.json`).
 */
internal object LoginRules {
    enum class Person(val wire: String) {
        /** Nobody had an ID here so far. */
        FIRST("first"),

        /** The one who is known already. */
        KNOWN("known"),

        /** The guest of the app who was here until now, and who signed in. */
        GUEST("guest"),

        /**
         * Most likely the one whose ID came a moment ago: an app that has two
         * IDs for a person reports them in one go.
         */
        SOON("soon"),

        /** A guest after somebody who was none, so that one signed out. */
        SIGNED_OUT("signedOut"),

        /** Somebody else. */
        ANOTHER("another"),
    }

    /** The user who is known here until now. */
    class Current(
        val id: String,
        /** Null when nobody said it. */
        val isGuest: Boolean? = null,
        /** The IDs that this person had on this device before. */
        val earlier: List<String> = emptyList(),
        /** How long ago this ID came. Null when an earlier launch reported it. */
        val millis: Long? = null,
    )

    const val MILLIS_FOR_SOON = 10_000L

    fun person(id: String, isGuest: Boolean?, current: Current?): Person = when {
        current == null -> Person.FIRST
        id == current.id || id in current.earlier -> Person.KNOWN
        current.isGuest == true -> Person.GUEST
        isGuest == true -> Person.SIGNED_OUT
        current.isGuest == null && current.millis != null && current.millis in 0..MILLIS_FOR_SOON -> Person.SOON
        else -> Person.ANOTHER
    }

    /** What code passes when it has no ID. Everybody without one would become the same user. */
    fun isNobody(id: String): Boolean = id.lowercase() in nobody

    private val nobody = setOf(
        "", "null", "(null)", "<null>", "nil", "none", "undefined", "unidentified", "unknown", "nan", "no_user",
        "anonymous", "guest", "true", "false", "0", "-1", "[]", "{}", "[object object]", "not_authenticated",
        "\u0000", "00000000-0000-0000-0000-000000000000",
    )

    /** The IDs that RevenueCat and Superwall make up for people without one. */
    fun isMadeUp(id: String): Boolean = id.startsWith("\$RCAnonymousID:") || id.startsWith("\$SuperwallAlias:")

    /** Whether the app's server can have signed an ID with this: an HMAC-SHA256 in hex. */
    fun isHash(text: String): Boolean = hash.matches(text)

    private val hash = Regex("[0-9a-fA-F]{64}")
}

/** Whether the current user is a guest of the app: somebody with an ID who has not signed in. */
internal enum class Guest(val wire: String) {
    /** The app said so. */
    YES("yes"),

    /** The app said that it is an account. */
    NO("no"),

    /** The SDK knows it from the ID, or from Firebase. */
    FOUND("found");

    val isGuest: Boolean get() = this != NO

    companion object {
        fun of(isGuest: Boolean): Guest = if (isGuest) YES else NO

        fun of(wire: String?): Guest? = values().find { it.wire == wire }
    }
}

/** A login as it is written down: what the server hears, and what this device remembers. */
internal class Login(val request: JSONObject, val guest: Guest?) {
    val userId: String get() = request.getString("appUserId")

    fun toJson(): JSONObject = JSONObject().put("request", request).put("guest", guest?.wire)

    companion object {
        fun of(json: JSONObject): Login? = json.optJSONObject("request")
            ?.takeIf { it.has("appUserId") }
            ?.let { Login(it, Guest.of(json.optString("guest"))) }
    }
}
