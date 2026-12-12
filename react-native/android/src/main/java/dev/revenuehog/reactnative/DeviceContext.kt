package dev.revenuehog.reactnative

import android.app.LocaleManager
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build

/**
 * The open ping's device and app context, read from the platform. Nothing
 * here is an identifier. Each read is best-effort; a failed one leaves its
 * field out.
 */
internal object DeviceContext {
  fun read(app: Context): Map<String, String> {
    val out = linkedMapOf<String, String>()
    fun put(key: String, value: () -> String?) {
      runCatching(value).getOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.let { out[key] = it }
    }
    put("buildNumber") {
      val info = app.packageManager.getPackageInfo(app.packageName, 0)
      if (Build.VERSION.SDK_INT >= 28) info.longVersionCode.toString()
      else @Suppress("DEPRECATION") info.versionCode.toString()
    }
    put("appLanguage") { appLanguage(app) }
    put("pushPermission") {
      val manager = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      pushPermission(manager?.areNotificationsEnabled())
    }
    put("deviceClass") {
      val pm = app.packageManager
      deviceClass(
          isWatch = pm.hasSystemFeature(PackageManager.FEATURE_WATCH),
          isTv = pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK),
          isChromeOs = pm.hasSystemFeature("org.chromium.arc") ||
              pm.hasSystemFeature("org.chromium.arc.device_management"),
          hasHinge = Build.VERSION.SDK_INT >= 30 &&
              pm.hasSystemFeature(PackageManager.FEATURE_SENSOR_HINGE_ANGLE),
          smallestWidthDp = app.resources.configuration.smallestScreenWidthDp,
      )
    }
    put("installSource") {
      val installer =
          if (Build.VERSION.SDK_INT >= 30) {
            app.packageManager.getInstallSourceInfo(app.packageName).installingPackageName
          } else {
            @Suppress("DEPRECATION") app.packageManager.getInstallerPackageName(app.packageName)
          }
      installSource(installer)
    }
    return out
  }

  /** `watch`, `tv`, `desktop` (ChromeOS), `foldable` (hinge sensor), `tablet` (600dp+) or `phone`. */
  fun deviceClass(
      isWatch: Boolean,
      isTv: Boolean,
      isChromeOs: Boolean,
      hasHinge: Boolean,
      smallestWidthDp: Int,
  ): String =
      when {
        isWatch -> "watch"
        isTv -> "tv"
        isChromeOs -> "desktop"
        hasHinge -> "foldable"
        smallestWidthDp >= 600 -> "tablet"
        else -> "phone"
      }

  /** The installer's package name, or `sideload` when there is none. */
  fun installSource(installer: String?): String =
      installer?.trim()?.takeIf { it.isNotEmpty() } ?: "sideload"

  fun pushPermission(enabled: Boolean?): String? =
      when (enabled) {
        true -> "authorized"
        false -> "denied"
        null -> null
      }

  /** The per-app language on Android 13 and later when set, else the device's. */
  private fun appLanguage(app: Context): String? {
    if (Build.VERSION.SDK_INT >= 33) {
      val perApp = app.getSystemService(LocaleManager::class.java)?.applicationLocales
      if (perApp != null && !perApp.isEmpty) return perApp[0]?.toLanguageTag()
    }
    val configuration = app.resources.configuration
    if (Build.VERSION.SDK_INT >= 24) {
      val locales = configuration.locales
      return if (locales.isEmpty) null else locales[0]?.toLanguageTag()
    }
    @Suppress("DEPRECATION") return configuration.locale?.toLanguageTag()
  }
}
