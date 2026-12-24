package dev.revenuehog.reactnative.capture

/**
 * Follows a request for the rating prompt. Google's library shows it through
 * an activity of its own in the app's process, and uses the same activity for
 * app updates, so nothing counts without a request. What a person does in the
 * prompt cannot be known. Main thread only.
 */
internal class ReviewPrompt(
    /** Milliseconds from a clock that never jumps. */
    private val elapsed: () -> Long,
    /** Runs a task after a delay and returns what cancels it. */
    private val later: (delayMs: Long, task: () -> Unit) -> (() -> Unit),
    /** Whether an activity is on its way out for good. */
    private val isFinishing: (activity: Any) -> Boolean,
    private val report: (name: String, properties: Map<String, Any>) -> Unit,
) {
    /** Cancels the wait for the prompt. Set while there is one. */
    private var waiting: (() -> Unit)? = null

    /** The library's activity while the prompt is up. */
    private var activity: Any? = null

    /** The prompt is up, also while its activity is being made again. */
    private var up = false
    private var away = false
    private var visibleMs = 0L
    private var visibleSince = 0L

    /** The app is about to ask for the prompt. */
    fun requested() {
        if (waiting != null || activity != null || away) return
        up = false
        waiting = later(WAIT_MS) {
            waiting = null
            report(NOT_SHOWN, emptyMap())
        }
    }

    fun created(activity: Any, className: String) {
        if (!className.startsWith(LIBRARY)) return
        if (waiting != null) {
            stopWaiting()
            this.activity = activity
            up = true
            visibleMs = 0
            visibleSince = elapsed()
            report(SHOWN, emptyMap())
        } else if (up && this.activity == null) {
            // The same prompt again, after a rotation.
            this.activity = activity
        }
    }

    /**
     * An activity came to the front. With the prompt's own on its way out,
     * the person has the app back. Android destroys that one later: when the
     * app is idle, or after ten seconds.
     */
    fun resumed(activity: Any) {
        val prompt = this.activity ?: return
        if (activity !== prompt && isFinishing(prompt)) closed()
    }

    fun destroyed(activity: Any) {
        if (activity !== this.activity) return
        if (isFinishing(activity)) closed() else this.activity = null
    }

    private fun closed() {
        if (!away) visibleMs += elapsed() - visibleSince
        activity = null
        up = false
        report(CLOSED, mapOf("seconds" to seconds(visibleMs)))
    }

    /** The app went to the background. Whether a prompt was still to come cannot be known then. */
    fun background() {
        away = true
        stopWaiting()
        visibleMs += elapsed() - visibleSince
    }

    fun foreground() {
        away = false
        visibleSince = elapsed()
    }

    fun stopWaiting() {
        waiting?.invoke()
        waiting = null
    }

    companion object {
        const val SHOWN = "rh_review_prompt_shown"
        const val CLOSED = "rh_review_prompt_closed"
        const val NOT_SHOWN = "rh_review_prompt_not_shown"
        const val WAIT_MS = 10_000L
        private const val LIBRARY = "com.google.android.play.core."
        private const val MAX_SECONDS = 600.0

        /** Seconds with one decimal, 600 at most. */
        fun seconds(ms: Long): Double = (Math.round(ms / 100.0) / 10.0).coerceIn(0.0, MAX_SECONDS)
    }
}
