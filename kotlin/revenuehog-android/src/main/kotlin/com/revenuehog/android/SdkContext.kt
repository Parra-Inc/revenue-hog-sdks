package com.revenuehog.android

import android.app.LocaleManager
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.verify.domain.DomainVerificationManager
import android.os.Build
import java.util.TimeZone

/** The SDK's identity on the wire. */
internal object SdkInfo {
    /** The published Maven version, from Gradle via BuildConfig. */
    val VERSION: String = BuildConfig.SDK_VERSION
    const val HEADER_NAME = "X-RevenueHog-SDK"
    val HEADER_VALUE: String = "android/$VERSION"

    fun tagged(headers: Map<String, String>): Map<String, String> =
        headers + (HEADER_NAME to HEADER_VALUE)
}

/**
 * Adds `X-RevenueHog-SDK: android/<version>` to every request, whichever
 * code path sends it, attestation included.
 */
internal class SdkHeaderTransport(private val inner: Transport) : Transport {
    override fun post(url: String, body: String, headers: Map<String, String>): Int =
        inner.post(url, body, SdkInfo.tagged(headers))

    override fun postForBody(
        url: String,
        body: String,
        headers: Map<String, String>,
        timeoutMs: Int,
    ): TransportResponse = inner.postForBody(url, body, SdkInfo.tagged(headers), timeoutMs)

    override fun get(url: String, headers: Map<String, String>): TransportResponse =
        inner.get(url, SdkInfo.tagged(headers))
}

/**
 * Open ping context that can change while the app runs, read fresh for each
 * ping. Every field is optional: unknown values are omitted.
 */
data class OpenContext(
    /** IANA time zone id, "America/New_York". */
    val timeZone: String? = null,
    /** The app's UI language as a BCP 47 tag: the per-app language when set, else the device's. */
    val appLanguage: String? = null,
    /** `authorized` or `denied`. Android has no "not asked yet" state to read. */
    val pushPermission: String? = null,
)

/** Pure mappings from platform values to the strings the server expects. */
internal object ContextMappers {
    /**
     * `watch`, `tv`, `desktop` (ChromeOS), `foldable` (a hinge sensor),
     * `tablet` (smallest width 600dp or more) or `phone`.
     */
    fun deviceClass(
        isWatch: Boolean,
        isTv: Boolean,
        isChromeOs: Boolean,
        hasHinge: Boolean,
        smallestWidthDp: Int,
    ): String = when {
        isWatch -> "watch"
        isTv -> "tv"
        isChromeOs -> "desktop"
        hasHinge -> "foldable"
        smallestWidthDp >= 600 -> "tablet"
        else -> "phone"
    }

    /** The installer's package name as reported, or `sideload` when there is none. */
    fun installSource(installer: String?): String = nonEmpty(installer) ?: "sideload"

    fun pushPermission(enabled: Boolean?): String? = when (enabled) {
        true -> "authorized"
        false -> "denied"
        null -> null
    }

    /** Null for null or blank: the ping never sends an empty string. */
    fun nonEmpty(value: String?): String? = value?.trim()?.takeIf { it.isNotEmpty() }
}

/** Reads the context from the platform. Every read is best-effort and never throws. */
internal object AndroidContext {
    fun buildNumber(app: Context): String? = runCatching {
        val info = app.packageManager.getPackageInfo(app.packageName, 0)
        if (Build.VERSION.SDK_INT >= 28) {
            info.longVersionCode.toString()
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toString()
        }
    }.getOrNull()

    fun deviceClass(app: Context): String? = runCatching {
        val pm = app.packageManager
        ContextMappers.deviceClass(
            isWatch = pm.hasSystemFeature(PackageManager.FEATURE_WATCH),
            isTv = pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK),
            isChromeOs = pm.hasSystemFeature("org.chromium.arc") ||
                pm.hasSystemFeature("org.chromium.arc.device_management"),
            hasHinge = Build.VERSION.SDK_INT >= 30 &&
                pm.hasSystemFeature(PackageManager.FEATURE_SENSOR_HINGE_ANGLE),
            smallestWidthDp = app.resources.configuration.smallestScreenWidthDp,
        )
    }.getOrNull()

    /** Null when the installer could not be read at all, `sideload` when there is none. */
    fun installSource(app: Context): String? = runCatching {
        val installer = if (Build.VERSION.SDK_INT >= 30) {
            app.packageManager.getInstallSourceInfo(app.packageName).installingPackageName
        } else {
            @Suppress("DEPRECATION")
            app.packageManager.getInstallerPackageName(app.packageName)
        }
        ContextMappers.installSource(installer)
    }.getOrNull()

    /** The class of the activity behind the app's icon, also where the icon is an alias for it. */
    fun launcherClass(app: Context): String? = runCatching {
        val pm = app.packageManager
        val intent = pm.getLaunchIntentForPackage(app.packageName) ?: pm.getLeanbackLaunchIntentForPackage(app.packageName)
        intent?.component?.let { pm.getActivityInfo(it, 0) }?.let { it.targetActivity ?: it.name }
    }.getOrNull()

    /** The domains whose links the app opens, from its manifest. Android 12 and later tell. */
    fun linkDomains(app: Context): Collection<String> = runCatching {
        if (Build.VERSION.SDK_INT < 31) return emptyList()
        app.getSystemService(DomainVerificationManager::class.java)
            ?.getDomainVerificationUserState(app.packageName)?.hostToStateMap?.keys
    }.getOrNull().orEmpty()

    fun openContext(app: Context): OpenContext = OpenContext(
        timeZone = runCatching { ContextMappers.nonEmpty(TimeZone.getDefault().id) }.getOrNull(),
        appLanguage = runCatching { appLanguage(app) }.getOrNull(),
        pushPermission = runCatching {
            val manager = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ContextMappers.pushPermission(manager?.areNotificationsEnabled())
        }.getOrNull(),
    )

    private fun appLanguage(app: Context): String? {
        if (Build.VERSION.SDK_INT >= 33) {
            val perApp = app.getSystemService(LocaleManager::class.java)?.applicationLocales
            if (perApp != null && !perApp.isEmpty) return ContextMappers.nonEmpty(perApp[0]?.toLanguageTag())
        }
        val locales = app.resources.configuration.locales
        return if (locales.isEmpty) null else ContextMappers.nonEmpty(locales[0]?.toLanguageTag())
    }
}
