package com.revenuehog.android

/**
 * How the app has been on screen in this process, to tell whether something
 * that arrives now opened it. Times are from a clock that never jumps.
 */
internal class Presence {
    private var since: Long? = null
    private var wasLeft = false

    @Synchronized
    fun appeared(tick: Long) {
        since = tick
    }

    @Synchronized
    fun left() {
        since = null
        wasLeft = true
    }

    /** The app has been on screen for more than a moment, so what arrives now does not bring it there. */
    @Synchronized
    fun isInUse(tick: Long): Boolean = since?.let { tick - it > MOMENT_MS } == true

    /** What arrives now opens the app for the first time in this process. */
    @Synchronized
    fun isCold(tick: Long): Boolean = !wasLeft && !isInUse(tick)

    private companion object {
        const val MOMENT_MS = 2_000L
    }
}
