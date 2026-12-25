package dev.revenuehog.reactnative.capture

import android.content.Context
import android.content.Intent
import android.content.pm.verify.domain.DomainVerificationManager
import android.net.Uri
import android.os.Build

/**
 * Tells what belongs to the app itself from what its libraries bring along
 * and from the rest of the web: the classes its developers wrote, and the
 * domains in its manifest. The answers can ask the system, so not on the main
 * thread.
 */
internal class OwnApp(
    private val packageName: String = "",
    /** The class of the activity behind the app's icon. */
    private val launcherClass: () -> String? = { null },
    /** The domains whose links the app opens, as its manifest spells them. */
    private val linkDomains: () -> Collection<String> = { emptyList() },
    /** The classes of the activities in the app that take a link. */
    private val takers: (address: String) -> Collection<String> = { emptyList() },
    opensEveryPage: () -> Boolean = { false },
) {
    private val launcher by lazy(launcherClass)

    /** Whether any web address opens the app, as in a browser. Then an address tells where somebody goes. */
    val isBrowser: Boolean by lazy(opensEveryPage)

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

    /** Whether [address] is for an activity that a library brought along, where nobody saw which one got it. */
    fun isForLibrary(address: String): Boolean = takers(address).let { it.isNotEmpty() && it.none(::wrote) }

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
        /** [app] as its manifest describes it. */
        fun of(app: Context): OwnApp =
            OwnApp(app.packageName.orEmpty(), { launcherClass(app) }, { linkDomains(app) }, { takers(app, it) }, { opensEveryPage(app) })

        /** The class of the activity behind the app's icon, also where the icon is an alias for it. */
        private fun launcherClass(app: Context): String? = runCatching {
            val pm = app.packageManager
            val intent = pm.getLaunchIntentForPackage(app.packageName) ?: pm.getLeanbackLaunchIntentForPackage(app.packageName)
            intent?.component?.let { pm.getActivityInfo(it, 0) }?.let { it.targetActivity ?: it.name }
        }.getOrNull()

        /** The domains whose links the app opens. Android 12 and later tell. */
        private fun linkDomains(app: Context): Collection<String> = runCatching {
            if (Build.VERSION.SDK_INT < 31) return emptyList()
            app.getSystemService(DomainVerificationManager::class.java)
                ?.getDomainVerificationUserState(app.packageName)?.hostToStateMap?.keys
        }.getOrNull().orEmpty()

        /** For an alias, the activity behind it. */
        private fun takers(app: Context, address: String): Collection<String> = runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(address)).setPackage(app.packageName)
            app.packageManager.queryIntentActivities(intent, 0).map { it.activityInfo.targetActivity ?: it.activityInfo.name }
        }.getOrNull().orEmpty()

        /** Asks with an address that is nobody's: `.invalid` is reserved for that. */
        private fun opensEveryPage(app: Context): Boolean = runCatching {
            Intent(Intent.ACTION_VIEW, Uri.parse("https://page.invalid/")).addCategory(Intent.CATEGORY_BROWSABLE)
                .setPackage(app.packageName).resolveActivity(app.packageManager) != null
        }.getOrDefault(false)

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
