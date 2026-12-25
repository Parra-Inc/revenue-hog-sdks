package com.revenuehog.android.capture

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.os.Build
import android.os.Process
import java.util.concurrent.TimeUnit

/**
 * One start of a process of the app, as Android 15 and later remember it.
 * [asked] is when somebody asked for it, by `SystemClock.uptimeMillis()`.
 */
internal class ProcessStart(val process: String?, val type: Int, val reason: Int, val asked: Long?) {
    companion object {
        /** `ApplicationStartInfo.START_TYPE_COLD`. The others begin in a process that is there already. */
        const val COLD = 1

        /** `ApplicationStartInfo.START_REASON_*`: the icon, the list of recent apps, a link or a notification. */
        const val LAUNCHER = 6
        const val RECENTS = 7
        const val ACTIVITY = 11

        /**
         * Whether the process called [name] that began at [began] was started to
         * show the app. Null when [starts] do not say. The first of them can be
         * an old one: Android 15 keeps them when the phone restarts, and sorts
         * them by a clock that is then back at zero.
         */
        fun wasToShow(starts: List<ProcessStart>, name: String, began: Long): Boolean? =
            starts.firstOrNull { it.process == name && it.type == COLD && it.asked in began - MAX_WAIT..began }
                ?.let { it.reason in SHOWING }

        private val SHOWING = setOf(LAUNCHER, RECENTS, ACTIVITY)

        /** The system gives up on a process that takes longer than this to begin. */
        private const val MAX_WAIT = 10_000L

        /**
         * How many milliseconds passed from the start of this process to [end],
         * by `SystemClock.elapsedRealtime()`. Null unless it was started to
         * show the app. Before Android 15 the system does not say what for,
         * and [startedInFront] has to.
         */
        fun msUntil(end: Long, app: Context, startedInFront: Boolean): Long? {
            val toShow = if (Build.VERSION.SDK_INT < 35) null else {
                wasToShow(ofApp(app), Application.getProcessName(), Process.getStartUptimeMillis())
            }
            if (Build.VERSION.SDK_INT < 24 || !(toShow ?: startedInFront)) return null
            return (end - Process.getStartElapsedRealtime()).takeIf { it in 0..MAX_MS }
        }

        /** The latest first. By name, because an app may be built with an SDK that does not have it yet. */
        private fun ofApp(app: Context): List<ProcessStart> {
            val manager = app.getSystemService(ActivityManager::class.java)
            val starts = ActivityManager::class.java
                .getMethod("getHistoricalProcessStartReasons", Int::class.javaPrimitiveType)
                .invoke(manager, 0) as List<*>
            return starts.filterNotNull().map {
                fun read(getter: String) = it.javaClass.getMethod(getter).invoke(it)
                val asked = (read("getStartupTimestamps") as Map<*, *>)[ASKED] as Long?
                ProcessStart(
                    process = read("getProcessName") as String?,
                    type = read("getStartType") as Int,
                    reason = read("getReason") as Int,
                    asked = asked?.let(TimeUnit.NANOSECONDS::toMillis),
                )
            }
        }

        /** `ApplicationStartInfo.START_TIMESTAMP_LAUNCH`. */
        private const val ASKED = 0

        /** Nobody waits that long for an app to open, so something else happened in between. */
        private const val MAX_MS = 20_000L
    }
}
