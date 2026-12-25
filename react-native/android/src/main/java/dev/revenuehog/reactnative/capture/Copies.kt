package dev.revenuehog.reactnative.capture

import android.content.ClipboardManager

/**
 * Hears from the clipboard that something was copied while the app is in
 * front. What it was is never read: from Android 12 on that shows the person a
 * message. The calls to the system happen in the background.
 */
internal class Copies(
    private val clipboard: ClipboardManager,
    private val elapsed: () -> Long,
    private val inBackground: (task: () -> Unit) -> Unit,
    /** Before Android 10 copies in other apps are heard of too, for as long as anybody listens. */
    private val isInFront: () -> Boolean,
    private val copied: () -> Unit,
) : ClipboardManager.OnPrimaryClipChangedListener {
    private val notices = Notices()
    private var listening = false

    fun start() = inBackground {
        if (!listening) clipboard.addPrimaryClipChangedListener(this)
        listening = true
    }

    fun stop() = inBackground {
        if (listening) clipboard.removePrimaryClipChangedListener(this)
        listening = false
    }

    override fun onPrimaryClipChanged() {
        val tick = elapsed()
        inBackground {
            // Without a clip somebody emptied the clipboard, a password manager for example.
            if (listening && clipboard.hasPrimaryClip() && isInFront() && notices.isNew(tick)) copied()
        }
    }

    /** The system often tells of one copy twice. */
    internal class Notices {
        private var counted: Long? = null

        fun isNew(tick: Long): Boolean {
            if (counted?.let { tick - it < SAME_MS } == true) return false
            counted = tick
            return true
        }

        private companion object {
            const val SAME_MS = 1_000L
        }
    }
}
