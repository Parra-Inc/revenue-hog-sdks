package com.revenuehog.android.capture

import java.net.URLDecoder

/** What is looked at in a link that opened the app. The rest of it goes no further than [LinkRules.read]. */
internal data class OpenedLink(
    val kind: String,
    /** Of a web address, in lowercase. It is only sent when it is one of the app's own domains. */
    val host: String?,
    val source: String?,
    val campaign: String?,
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
        return listOfNotNull(
            "cold" to cold,
            "kind" to link.kind,
            link.host?.let(app::domainOf)?.takeIf { it.length <= MAX_HOST }?.let { "host" to it },
            link.source?.let { "source" to it },
            link.campaign?.let { "campaign" to it },
        ).toMap()
    }

    /** Null when [address] is not a link from outside: a file, or the way back from a sign-in the app began. */
    fun read(address: String): OpenedLink? {
        val scheme = address.substringBefore(':', "").lowercase()
        if (scheme.isEmpty() || scheme in FILES) return null
        val query = parameters(address.substringBefore('#').substringAfter('?', ""))
        val fragment = parameters(address.substringAfter('#', ""))
        if (isSignIn(scheme, (query + fragment).mapTo(HashSet()) { it.first })) return null
        val isWeb = scheme == "https" || scheme == "http"
        return OpenedLink(
            kind = if (isWeb) "web" else "app",
            host = if (isWeb) host(address) else null,
            source = tag(query, "utm_source"),
            campaign = tag(query, "utm_campaign"),
        )
    }

    /**
     * Whether a link with this [scheme] and these names of [parameters] is how
     * a provider sends somebody back to the app after a sign-in. The names are
     * those of OAuth 2, OpenID Connect, OAuth 1 and SAML, which providers put
     * into the query or behind the `#`.
     */
    fun isSignIn(scheme: String, parameters: Set<String>): Boolean =
        FACEBOOK.matches(scheme) || scheme in CALLBACK_SCHEMES || CALLBACK_PREFIXES.any(scheme::startsWith) ||
            ("state" in parameters && ("code" in parameters || "error" in parameters)) ||
            TOKENS.any { it in parameters }

    private fun parameters(text: String): List<Pair<String, String>> =
        text.split('&').filter { it.isNotEmpty() }.map { it.substringBefore('=') to it.substringAfter('=', "") }

    private fun host(address: String): String? =
        address.substringAfter("://", "")
            .substringBefore('/').substringBefore('?').substringBefore('#')
            .substringAfterLast('@').substringBefore(':')
            .lowercase()
            .ifEmpty { null }

    /** The first value of [name], if it looks like the name of a campaign and nothing else. */
    private fun tag(parameters: List<Pair<String, String>>, name: String): String? {
        val raw = parameters.firstOrNull { it.first == name }?.second ?: return null
        val value = try {
            // Only the escapes. A plus sign stays one, the server knows what it can mean.
            URLDecoder.decode(raw.replace("+", "%2B"), "UTF-8").trim()
        } catch (_: IllegalArgumentException) {
            return null
        }
        return value.takeIf { TAG.matches(it) }
    }

    private val FILES = setOf("content", "file")
    private val FACEBOOK = Regex("fb\\d+")

    /** Microsoft's on Android, where its library uses the word alone. */
    private val CALLBACK_SCHEMES = setOf("msauth")
    private val CALLBACK_PREFIXES = listOf("com.googleusercontent.apps.", "msauth.", "db-")
    private val TOKENS = listOf("access_token", "id_token", "oauth_token", "oauth_verifier", "SAMLResponse")
    private val TAG = Regex("[\\p{L}\\p{M}\\p{N} ._+-]{1,40}")

    /** The server takes no longer domain. */
    private const val MAX_HOST = 100
}
