package dev.revenuehog.reactnative

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.provider.Settings

/**
 * Whether this launch is a test and not a person using the app. Mirrors the
 * Kotlin SDK (kotlin/.../AutomatedRun.kt). Each read is best-effort; one
 * that fails counts as absent.
 */
internal object AutomatedRun {
  data class Signals(
      val robolectric: Boolean = false,
      val instrumented: Boolean = false,
      /** The instrumentation was started with `-e revenuehogEnableInTests true`. */
      val enableArgument: Boolean = false,
      val testLab: Boolean = false,
      val monkey: Boolean = false,
      val testHarness: Boolean = false,
  )

  /** `unit-test`, `ui-test`, `test-lab`, `monkey`, or `""` for an ordinary launch. */
  fun reason(signals: Signals): String =
      when {
        signals.enableArgument -> ""
        signals.robolectric -> "unit-test"
        // Espresso, UI Automator, Compose tests and Detox all run as one.
        signals.instrumented -> "ui-test"
        // Firebase Test Lab, which also runs Google Play's pre-launch report.
        signals.testLab -> "test-lab"
        signals.monkey || signals.testHarness -> "monkey"
        else -> ""
      }

  fun liveSignals(context: Context): Signals {
    val arguments = instrumentationArguments()
    return Signals(
        robolectric = Build.FINGERPRINT == "robolectric",
        instrumented = arguments != null,
        enableArgument = isOn(arguments?.getString("revenuehogEnableInTests")),
        testLab =
            runCatching {
                  Settings.System.getString(context.contentResolver, "firebase.test.lab") == "true"
                }
                .getOrDefault(false),
        monkey = runCatching { ActivityManager.isUserAMonkey() }.getOrDefault(false),
        testHarness =
            runCatching {
                  if (Build.VERSION.SDK_INT >= 29) {
                    ActivityManager.isRunningInUserTestHarness()
                  } else {
                    @Suppress("DEPRECATION") ActivityManager.isRunningInTestHarness()
                  }
                }
                .getOrDefault(false),
    )
  }

  fun isOn(value: String?): Boolean = value?.trim()?.lowercase() in setOf("1", "true", "yes")

  /**
   * The runner arguments when an instrumentation is registered in this
   * process, else `null`. The test libraries are looked up by name: an app
   * that merely ships them (a debug dependency) has none registered, and
   * the lookup then throws.
   */
  private fun instrumentationArguments(): Bundle? {
    for (name in REGISTRIES) {
      try {
        val registry = Class.forName(name)
        registry.getMethod("getInstrumentation").invoke(null) ?: continue
        return runCatching { registry.getMethod("getArguments").invoke(null) as? Bundle }
            .getOrNull() ?: Bundle()
      } catch (_: Throwable) {
        // not on the classpath, or nothing registered
      }
    }
    return null
  }

  private val REGISTRIES =
      listOf(
          "androidx.test.platform.app.InstrumentationRegistry",
          "android.support.test.InstrumentationRegistry",
      )
}
