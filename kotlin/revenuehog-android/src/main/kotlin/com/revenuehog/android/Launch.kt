package com.revenuehog.android

/**
 * The launch of this process, up to the moment its first activity is active.
 * [measured] hears of it once, with that moment and whether the process began
 * because the app was opened, as far as the SDK can tell. Main thread only.
 */
internal class Launch(
    /** Nothing of the app had been on screen when the SDK was set up, so it sees the first activity there is. */
    private val fromTheStart: Boolean,
    /** The app was the one in front at that time already, before it had an activity. */
    private val inFront: Boolean,
    private val measured: (tick: Long, startedInFront: Boolean) -> Unit,
) {
    private var sawCreation = false
    private var isOver = false

    fun created() {
        sawCreation = true
    }

    fun resumed(tick: Long) {
        if (isOver) return
        isOver = true
        if (fromTheStart) measured(tick, inFront && sawCreation)
    }

    /** An activity that nobody saw resume was there before the SDK. Android 9 and older cannot be asked for that. */
    fun paused() {
        isOver = true
    }
}
