package com.revenuehog.android

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.provider.Settings

/**
 * Why the SDK stays off for this launch. Tests and store robots are not
 * people using the app, so by default they send nothing: no open ping, no
 * events, no attestation. [Options.enableInTests] turns them back on.
 */
internal enum class AutomatedRun(val message: String) {
    /** Robolectric is running the app on the JVM. */
    UNIT_TEST(
        "Off for this launch: running in a Robolectric test. Nothing is sent. " +
            "Set Options(enableInTests = true) to turn it on.",
    ),

    /** An instrumentation (Espresso, UI Automator, Compose tests) is in this process. */
    INSTRUMENTED_TEST(
        "Off for this launch: running under an instrumented test. Nothing is sent. " +
            "Set Options(enableInTests = true) or the runner argument " +
            "$ENABLE_ARGUMENT=true to turn it on.",
    ),

    /** Firebase Test Lab, which also runs Google Play's pre-launch report. */
    TEST_LAB(
        "Off for this launch: running in Firebase Test Lab. Nothing is sent. " +
            "Set Options(enableInTests = true) to turn it on.",
    ),

    /** `adb shell monkey` or a device in test harness mode. */
    MONKEY(
        "Off for this launch: a monkey or a test harness is driving the device. " +
            "Nothing is sent. Set Options(enableInTests = true) to turn it on.",
    ),
    ;

    /** What [detect] looks at, as plain values so tests can build any case. */
    data class Signals(
        val robolectric: Boolean = false,
        val instrumented: Boolean = false,
        /** The instrumentation was started with `-e revenuehogEnableInTests true`. */
        val enableArgument: Boolean = false,
        val testLab: Boolean = false,
        val monkey: Boolean = false,
        val testHarness: Boolean = false,
    )

    companion object {
        /** `null` when the SDK should run normally. */
        fun detect(signals: Signals, enableInTests: Boolean): AutomatedRun? {
            if (enableInTests || signals.enableArgument) return null
            return when {
                signals.robolectric -> UNIT_TEST
                signals.instrumented -> INSTRUMENTED_TEST
                signals.testLab -> TEST_LAB
                signals.monkey || signals.testHarness -> MONKEY
                else -> null
            }
        }

        /** Reads every signal; one that cannot be read counts as absent. */
        fun liveSignals(context: Context): Signals {
            val arguments = instrumentationArguments()
            return Signals(
                robolectric = isRobolectric(Build.FINGERPRINT),
                instrumented = arguments != null,
                enableArgument = isOn(arguments?.getString(ENABLE_ARGUMENT)),
                testLab = runCatching {
                    Settings.System.getString(context.contentResolver, "firebase.test.lab") == "true"
                }.getOrDefault(false),
                monkey = runCatching { ActivityManager.isUserAMonkey() }.getOrDefault(false),
                testHarness = runCatching {
                    if (Build.VERSION.SDK_INT >= 29) {
                        ActivityManager.isRunningInUserTestHarness()
                    } else {
                        @Suppress("DEPRECATION")
                        ActivityManager.isRunningInTestHarness()
                    }
                }.getOrDefault(false),
            )
        }

        fun isRobolectric(fingerprint: String?): Boolean = fingerprint == "robolectric"

        fun isOn(value: String?): Boolean =
            value?.trim()?.lowercase() in setOf("1", "true", "yes")

        /**
         * The runner arguments when an instrumentation is registered in this
         * process, else `null`. The test libraries are looked up by name: an
         * app that merely ships them (a debug dependency) has none
         * registered, and the lookup then throws.
         */
        private fun instrumentationArguments(): Bundle? {
            for (name in REGISTRIES) {
                try {
                    val registry = Class.forName(name)
                    registry.getMethod("getInstrumentation").invoke(null) ?: continue
                    return runCatching {
                        registry.getMethod("getArguments").invoke(null) as? Bundle
                    }.getOrNull() ?: Bundle()
                } catch (_: Throwable) {
                    // not on the classpath, or nothing registered
                }
            }
            return null
        }

        private val REGISTRIES = listOf(
            "androidx.test.platform.app.InstrumentationRegistry",
            "android.support.test.InstrumentationRegistry",
        )
    }
}

internal const val ENABLE_ARGUMENT = "revenuehogEnableInTests"
