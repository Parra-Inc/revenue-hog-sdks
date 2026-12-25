package com.revenuehog.android

/**
 * Tells what belongs to the app itself from what its libraries bring along:
 * the classes its developers wrote, and the domains in its manifest. Both
 * answers can ask the system, so not on the main thread.
 */
internal class OwnApp(
    private val packageName: String = "",
    /** The class of the activity behind the app's icon. */
    private val launcherClass: () -> String? = { null },
    /** The domains whose links the app opens, as its manifest spells them. */
    private val linkDomains: () -> Collection<String> = { emptyList() },
) {
    private val launcher by lazy(launcherClass)

    /**
     * The owners of the app's ID and of its launcher. They differ in an app
     * that is sold under several names, for example.
     */
    private val owners by lazy {
        setOfNotNull(owner(packageName), launcher?.let(::owner)?.takeIf { it !in READY_MADE })
    }

    /**
     * Whether the app's developers wrote [className]. Android has no record of
     * where an activity comes from, so its name decides: it begins like the
     * app's ID or like the class behind its icon. A class that only shares the
     * company's other domain is taken for a library's.
     */
    fun wrote(className: String): Boolean =
        className == launcher || owners.any { className.startsWith("$it.") }

    /** The name of an activity's class as a screen, or null for one the app did not write. */
    fun screenName(className: String): String? =
        if (wrote(className)) className.substringAfterLast('.').substringAfterLast('$') else null

    /**
     * The domain in the manifest that [host] belongs to, in lowercase, or null
     * when there is none. For `*.acme.com` it is `acme.com`, because what
     * stands before it can be the name of a customer.
     */
    fun domainOf(host: String): String? {
        val wanted = host.lowercase()
        val declared = linkDomains().map { it.lowercase() }
        if (wanted in declared) return wanted
        return declared
            .filter { it.startsWith("*") && wanted.endsWith(it.drop(1)) }
            .map { it.drop(1).trimStart('.') }
            .filter { '.' in it }
            .maxByOrNull { it.length }
    }

    companion object {
        /** Activities of these are launchers of many apps as they are, next to others that are no screens of the app. */
        private val READY_MADE = setOf("com.unity3d", "com.google")

        /** Second parts of a name that many owners share, as in `uk.co.acme` or `io.github.someone`. */
        private val SHARED = setOf("co", "com", "org", "net", "ac", "gov", "edu", "or", "ne", "github", "gitlab")

        /** `com.acme` for `com.acme.notes.MainActivity`: the domain a name begins with is somebody's own. */
        fun owner(name: String): String? {
            val parts = name.split('.')
            val length = if (parts.getOrNull(1) in SHARED) 3 else 2
            return if (parts.size < length) null else parts.take(length).joinToString(".")
        }
    }
}
