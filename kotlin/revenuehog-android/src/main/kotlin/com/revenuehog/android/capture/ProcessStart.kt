package com.revenuehog.android.capture

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.os.Build
import android.os.Process

/** One start of a process of the app, as Android 15 and later remember it. */
internal class ProcessStart(val process: String?, val type: Int, val reason: Int) {
    companion object {
        /** `ApplicationStartInfo.START_TYPE_COLD`. The others begin in a process that is there already. */
        const val COLD = 1

        /** `ApplicationStartInfo.START_REASON_*`: the icon, the list of recent apps, a link or a notification. */
        const val LAUNCHER = 6
        const val RECENTS = 7
        const val ACTIVITY = 11

        /** Whether the last process called [name] was started to show the app. Null when [starts] do not say. */
        fun wasToShow(starts: List<ProcessStart>, name: String): Boolean? =
            starts.firstOrNull { it.process == name && it.type == COLD }?.let { it.reason in SHOWING }

        private val SHOWING = setOf(LAUNCHER, RECENTS, ACTIVITY)

        /**
         * How many milliseconds passed from the start of this process to [end],
         * by `SystemClock.elapsedRealtime()`. Null unless it was started to
         * show the app. Before Android 15 the system does not say what for,
         * and [startedInFront] has to.
         */
        fun msUntil(end: Long, app: Context, startedInFront: Boolean): Long? {
            val toShow = if (Build.VERSION.SDK_INT >= 35) wasToShow(ofApp(app), Application.getProcessName()) else null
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
                ProcessStart(read("getProcessName") as String?, read("getStartType") as Int, read("getReason") as Int)
            }
        }

        /** Nobody waits that long for an app to open, so something else happened in between. */
        private const val MAX_MS = 20_000L
    }
}
