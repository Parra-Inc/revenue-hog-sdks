package dev.revenuehog.reactnative.capture

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.os.Build

/** The end of one of the app's processes, as the system remembers it. */
internal class Exit(
    val pid: Int,
    val at: Long,
    val reason: Int,
    /** How much the process mattered to the person when it ended. */
    val importance: Int,
    val description: String? = null,
) {
    /**
     * The event for it, or null when nothing went wrong. A person or an update
     * ends an app all the time, and so does the system while nobody looks at
     * it. Without support for it in the device, a kill for memory is told like
     * one an app does to itself, so it cannot be known there.
     */
    fun event(): String? = when {
        reason == CRASH || reason == CRASH_NATIVE -> "rh_app_crashed"
        reason == ANR -> "rh_app_hung"
        isForMemory() && (importance == FOREGROUND || importance == VISIBLE) -> "rh_app_out_of_memory"
        else -> null
    }

    /** Android 17 ends apps that use too much. It has no reason of its own for that before version 37.2. */
    private fun isForMemory(): Boolean = reason == LOW_MEMORY || reason == MEMORY_LIMITER ||
        (reason == OTHER && "MemoryLimiter" in description.orEmpty())

    /** Android 14 and later look for faults in native code in a few launches. The app goes on after one. */
    val isSurvived: Boolean get() = reason == CRASH_NATIVE && "recoverable_crash" in description.orEmpty()

    companion object {
        /** `ApplicationExitInfo.REASON_*`. */
        const val LOW_MEMORY = 3
        const val CRASH = 4
        const val CRASH_NATIVE = 5
        const val ANR = 6
        const val OTHER = 13
        const val MEMORY_LIMITER = 17

        /** `RunningAppProcessInfo.IMPORTANCE_*`. */
        const val FOREGROUND = 100
        const val VISIBLE = 200

        /**
         * How the app's main process ended the last times, or null when nobody
         * can tell: before Android 11, and in another process of the app,
         * which has no part in the memory of the main one.
         */
        fun ofMainProcess(app: Context): List<Exit>? {
            val main = app.applicationInfo.processName
            if (Build.VERSION.SDK_INT < 30 || Application.getProcessName() != main) return null
            val manager = app.getSystemService(ActivityManager::class.java) ?: return null
            return manager.getHistoricalProcessExitReasons(app.packageName, 0, 0)
                .filter { it.processName == main }
                .map { Exit(it.pid, it.timestamp, it.reason, it.importance, it.description) }
        }
    }
}

/** An exit that is worth an event. */
internal data class Failure(val name: String, val version: String?, val at: Long)

/**
 * Remembers up to which exit everything is reported, and the version of the
 * app that ran last: the one a crash happened in when the app was updated
 * since. The first look only remembers.
 */
internal class ExitMemory(
    private val memory: Memory,
    /** The version that runs now, and since when it is installed. */
    private val version: String?,
    private val installedAt: Long,
) {
    fun update(all: List<Exit>, now: Long): List<Failure> {
        // While the clock was set ahead, times came about that would hide everything until then.
        val exits = all.filter { it.at <= now && !it.isSurvived }
        val before = memory.read(KEY)?.split(' ', limit = 3)?.takeIf { it.size == 3 }
        val seenUntil = before?.get(0)?.toLongOrNull()?.takeIf { it <= now }
        val lastPid = before?.get(1)?.toIntOrNull()
        val newest = exits.maxByOrNull { it.at }?.takeIf { seenUntil == null || it.at > seenUntil }
        val after = listOf(newest?.at ?: seenUntil ?: 0, newest?.pid ?: lastPid ?: 0, version.orEmpty())
        if (after.joinToString(" ") != before?.joinToString(" ")) memory.write(KEY, after.joinToString(" "))
        if (seenUntil == null) return emptyList()
        // The system can tell a crash a second time, when the dialog about it is closed.
        val told = exits.filter { it.at <= seenUntil }.mapTo(hashSetOf(lastPid)) { it.pid }
        return exits
            .filter { it.at > seenUntil && it.pid !in told && now - it.at <= MAX_AGE_MS }
            .sortedBy { it.at }
            .mapNotNull { exit -> exit.event()?.let { exit to it } }
            .distinctBy { (exit, _) -> exit.pid }
            .map { (exit, name) -> Failure(name, versionAt(exit.at, before?.get(2)), exit.at) }
    }

    private fun versionAt(at: Long, last: String?): String? =
        (if (at >= installedAt) version else last)?.trim()?.take(MAX_VERSION)?.ifEmpty { null }

    companion object {
        const val KEY = "rh_last_exit"
        private const val MAX_VERSION = 40

        /** The server puts anything older on the wrong day. */
        private const val MAX_AGE_MS = 7 * 86_400_000L
    }
}
