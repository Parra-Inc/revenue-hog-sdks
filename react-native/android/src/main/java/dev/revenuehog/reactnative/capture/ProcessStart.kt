package dev.revenuehog.reactnative.capture

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Process
import android.os.SystemClock
import java.util.concurrent.TimeUnit

/**
 * One start of a process of the app or of an activity in it, as Android 15 and
 * later remember it. [asked] is when somebody asked for it, by
 * `SystemClock.uptimeMillis()`, and [noted] the last moment of it that the
 * system knows.
 */
internal class ProcessStart(
    val process: String?,
    val type: Int,
    val reason: Int,
    val asked: Long?,
    val noted: Long? = asked,
    /** The address it was to show, if it was one. */
    val link: String? = null,
    /** Somebody just followed the link. The list of recent apps names the activity that had it, and a link does not. */
    val isFollowed: Boolean = false,
) {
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

        /**
         * The last time the process called [name] was opened, from when it
         * [began] until [now]. When Android opens an activity again by itself,
         * after an update for example, there is no record of it, and the last
         * one belongs to an earlier process.
         */
        fun lastOpen(starts: List<ProcessStart>, name: String, began: Long, now: Long): ProcessStart? =
            starts.firstOrNull { it.process == name && it.reason in SHOWING && it.noted in began - MAX_BIND..now }

        /** The last time this process was opened, for somebody who was not there yet. Null when the system does not say. */
        fun lastOpen(app: Context): ProcessStart? = runCatching {
            if (Build.VERSION.SDK_INT < 35) return null
            lastOpen(ofApp(app), Application.getProcessName(), Process.getStartUptimeMillis(), SystemClock.uptimeMillis())
        }.getOrNull()

        private val SHOWING = setOf(LAUNCHER, RECENTS, ACTIVITY)

        /** The system gives up on a process that takes longer than this to begin. */
        private const val MAX_WAIT = 10_000L

        /** The system notes when it hands the app to its new process, which is a moment before that one begins with it. */
        private const val MAX_BIND = 1_000L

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
                val times = (read("getStartupTimestamps") as Map<*, *>).mapValues { TimeUnit.NANOSECONDS.toMillis(it.value as Long) }
                val intent = read("getIntent") as Intent?
                val link = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.dataString
                ProcessStart(
                    process = read("getProcessName") as String?,
                    type = read("getStartType") as Int,
                    reason = read("getReason") as Int,
                    asked = times[ASKED],
                    noted = times.values.maxOrNull(),
                    link = link,
                    isFollowed = link != null && intent?.component == null,
                )
            }
        }

        /** `ApplicationStartInfo.START_TIMESTAMP_LAUNCH`. */
        private const val ASKED = 0

        /** Nobody waits that long for an app to open, so something else happened in between. */
        private const val MAX_MS = 20_000L
    }
}
