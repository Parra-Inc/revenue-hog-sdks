package dev.revenuehog.reactnative.capture

import android.appwidget.AppWidgetManager
import android.content.Context
import android.os.Build

/**
 * Remembers how many of the app's widgets are in use, because the system can
 * answer 0 when it is not ready yet. A drop to 0 only counts when the next
 * look finds none either. What another [install] knew is worth nothing here.
 */
internal class WidgetMemory(private val memory: Memory, private val install: String) {
    /** Takes what a look [found] and returns the number to believe. */
    fun update(found: Int): Int {
        val before = memory.read(KEY)?.split(' ')?.takeIf { it.first() == install }
        val known = before?.getOrNull(1)?.toIntOrNull() ?: 0
        val doubtful = found == 0 && known > 0 && before?.last() != DOUBT
        val now = if (doubtful) "$install $known $DOUBT" else "$install $found"
        if (now != before?.joinToString(" ")) memory.write(KEY, now)
        return if (doubtful) known else found
    }

    companion object {
        const val KEY = "rh_widget_count"
        private const val DOUBT = "0?"

        /** How many widgets of this app are in use, or null when it has none to offer. */
        fun count(app: Context): Int? {
            val manager = AppWidgetManager.getInstance(app) ?: return null
            val offered = if (Build.VERSION.SDK_INT >= 26) {
                manager.getInstalledProvidersForPackage(app.packageName, null)
            } else {
                manager.installedProviders.filter { it.provider.packageName == app.packageName }
            }
            if (offered.isEmpty()) return null
            return offered.sumOf { manager.getAppWidgetIds(it.provider).size }.coerceAtMost(MAX)
        }

        private const val MAX = 99
    }
}

/** Decides when to [look]: as a session starts, and once more after a minute in it. Main thread only. */
internal class WidgetLooks(
    /** Milliseconds from a clock that never jumps. */
    private val elapsed: () -> Long,
    /** Runs a task after a delay and returns what cancels it. */
    private val later: (delayMs: Long, task: () -> Unit) -> (() -> Unit),
    private val look: () -> Unit,
) {
    private var leftAt: Long? = null
    private var secondIsDue = false
    private var cancel: (() -> Unit)? = null

    fun foreground() {
        val left = leftAt
        if (left == null || elapsed() - left > BREAK_MS) {
            secondIsDue = true
            look()
        }
        if (!secondIsDue) return
        cancel = later(MINUTE_MS) {
            secondIsDue = false
            look()
        }
    }

    fun background() {
        leftAt = elapsed()
        stop()
    }

    fun stop() {
        cancel?.invoke()
        cancel = null
    }

    private companion object {
        /** Away for no longer than this, and the same session goes on. */
        const val BREAK_MS = 30_000L
        const val MINUTE_MS = 60_000L
    }
}
