package dev.revenuehog.reactnative.capture

import java.net.URLDecoder

/** What is looked at in a link that opened the app. The rest of it goes no further than [LinkRules.read]. */
internal data class OpenedLink(
    val kind: String,
    /** Of a web address, in lowercase. It is only sent when it is one of the app's own domains. */
    val host: String?,
    val source: String?,
    val campaign: String?,
)

/** What names a short link, for an address like `https://go.example.com/spring`. */
internal data class ShortLink(
    val host: String,
    val key: String,
    /** The click that a browser counted before it handed over to the app. */
    val clickId: String?,
)

/** Reads links that opened the app. Nothing here touches Android, and nothing keeps the link. */
internal object LinkRules {
    /**
     * The properties of the event for a link, or null when it does not count.
     * [activity] is the class that got it, where somebody saw that: libraries
     * bring activities of their own for the way back from a payment or a
     * sign-in, and what those get is no open from outside. [app] can ask the
     * system, so not on the main thread.
     */
    fun event(address: String, cold: Boolean, activity: String?, app: OwnApp): Map<String, Any>? {
        if (activity != null && !app.wrote(activity)) return null
        val link = read(address) ?: return null
        if (link.kind == WEB && app.isBrowser) return mapOf("cold" to cold, "kind" to WEB)
        return listOfNotNull(
            "cold" to cold,
            "kind" to link.kind,
            link.host?.let(app::domainOf)?.takeIf { it.length <= MAX_HOST }?.let { "host" to it },
            link.source?.let { "source" to it },
            link.campaign?.let { "campaign" to it },
        ).toMap()
    }

    /**
     * Null when nobody followed [address] from outside: a file, the way back
     * from a sign-in the app began, or one of Expo's own on the computer of a
     * developer.
     */
    fun read(address: String): OpenedLink? {
        val scheme = address.substringBefore(':', "").lowercase()
        if (scheme.isEmpty() || scheme in FILES) return null
        val host = host(address)
        val query = address.substringBefore('#').substringAfter('?', "")
        // Behind the `#` there can be a path and a `?` of its own.
        val names = "$query&${address.substringAfter('#', "")}".split('&', '?')
            .mapTo(HashSet()) { it.substringBefore('=').lowercase() }
        if (isSignIn(scheme, names) || isDevelopment(scheme, host)) return null
        val isWeb = scheme == "https" || scheme == "http"
        return OpenedLink(
            kind = if (isWeb) WEB else "app",
            host = if (isWeb) host else null,
            source = tag(query, "utm_source"),
            campaign = tag(query, "utm_campaign"),
        )
    }

    /**
     * What names a short link, if [address] looks like one. It is never part
     * of the event, and the client only sends it when the domain is one that
     * the server named as the app's own.
     */
    fun shortLink(address: String, app: OwnApp): ShortLink? {
        val host = read(address)?.takeIf { it.kind == WEB }?.host ?: return null
        val path = address.substringAfter("://").substringBefore('#').substringBefore('?')
        val key = path.substringAfter('/', "")
        if (!KEY.matches(key) || app.isBrowser) return null
        val query = address.substringBefore('#').substringAfter('?', "")
        val clickId = query.split('&').firstOrNull { it.startsWith("rh_cid=") }?.substringAfter('=')
        return ShortLink(host, key, clickId?.takeIf(CLICK_ID::matches))
    }

    /**
     * Whether a link with this [scheme] and these names of [parameters], both
     * in lowercase, is how a provider sends somebody back to the app after a
     * sign-in. The names are those of OAuth 2, OpenID Connect, OAuth 1 and
     * SAML, which providers put into the query or behind the `#`.
     */
    fun isSignIn(scheme: String, parameters: Set<String>): Boolean =
        FACEBOOK.matches(scheme) || scheme in CALLBACK_SCHEMES || CALLBACK_PREFIXES.any(scheme::startsWith) ||
            ("state" in parameters && ("code" in parameters || "error" in parameters)) ||
            TOKENS.any { it in parameters }

    /** How Expo Go and expo-dev-client find the computer that an app is developed on. */
    private fun isDevelopment(scheme: String, host: String?): Boolean =
        EXPO.matches(scheme) || host == "expo-development-client"

    private fun host(address: String): String? =
        address.substringAfter("://", "")
            .substringBefore('/').substringBefore('?').substringBefore('#')
            .substringAfterLast('@').substringBefore(':')
            .lowercase()
            .ifEmpty { null }

    /** The first value of [name], if it looks like the name of a campaign and nothing else. */
    private fun tag(query: String, name: String): String? {
        val pair = query.split('&').firstOrNull { it.substringBefore('=').lowercase() == name } ?: return null
        val value = try {
            // Only the escapes. A plus sign stays one, the server knows what it can mean.
            URLDecoder.decode(pair.substringAfter('=', "").replace("+", "%2B"), "UTF-8").trim()
        } catch (_: IllegalArgumentException) {
            return null
        }
        return value.takeIf { TAG.matches(it) }
    }

    private const val WEB = "web"
    private val FILES = setOf("content", "file")
    private val FACEBOOK = Regex("fb\\d.*")
    private val EXPO = Regex("exps?(\\+.*)?")

    /** Microsoft's on Android, where its library uses the word alone. */
    private val CALLBACK_SCHEMES = setOf("msauth")
    private val CALLBACK_PREFIXES = listOf("com.googleusercontent.apps.", "msauth.", "db-")
    private val TOKENS = listOf("access_token", "id_token", "oauth_token", "oauth_verifier", "samlresponse")
    private val KEY = Regex("[A-Za-z0-9_-]{1,64}")
    private val CLICK_ID = Regex("[A-Za-z0-9]{26}")
    private val TAG = Regex("[\\p{L}\\p{M}\\p{N} ._+-]{1,40}")

    /** The server takes no longer domain. */
    private const val MAX_HOST = 100
}
