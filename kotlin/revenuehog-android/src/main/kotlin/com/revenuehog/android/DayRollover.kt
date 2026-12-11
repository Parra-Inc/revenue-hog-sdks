package com.revenuehog.android

/**
 * When the open ping for a new UTC day goes out to an app that is still in
 * the foreground. A session that runs across UTC midnight resumes no
 * activity, so without it the person would count on the first day only (UTC
 * midnight is late afternoon in the Americas).
 */
internal object DayRollover {
    private const val DAY_MS = 86_400_000L

    /** At least a minute past midnight, so a device clock running slightly fast still lands on the server's new day. */
    const val MIN_DELAY_MS = 60_000L

    /** Spread over four more minutes so every open app does not ping at once. */
    const val SPREAD_MS = 240_000L

    /** Milliseconds from [nowMs] until the next UTC day begins. */
    fun msUntilNextUtcDay(nowMs: Long): Long = DAY_MS - Math.floorMod(nowMs, DAY_MS)

    /** Milliseconds to wait before the next rollover ping. [jitter] is 0 until 1. */
    fun delayMs(nowMs: Long, jitter: Double): Long =
        msUntilNextUtcDay(nowMs) + MIN_DELAY_MS + (jitter * SPREAD_MS).toLong()
}
