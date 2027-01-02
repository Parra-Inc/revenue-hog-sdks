package com.revenuehog.android.messages

import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Keeps what the app does with messages in the order of its logins. A login waits
 * for its turn on a thread that may be busy with a request for a long time, and
 * nobody wants to see their message only after that. So a message waits only if
 * somebody is about to be somebody else, because it would be written in the name
 * of the wrong person.
 */
internal class Turns(
    /** Runs one after the other, and may take its time. */
    private val slow: (() -> Unit) -> Unit,
    /** Runs one after the other, at once. */
    private val quick: (() -> Unit) -> Unit,
) {
    private val lock = ReentrantLock()
    private val isQuiet = lock.newCondition()

    /** Changes that were called and are not done, and what waits behind them. */
    private var behind = 0

    /** What was called before the next change and is not done. */
    private var ahead = 0

    /** Who uses the app changes in [work]. It calls `done` as soon as that is so. */
    fun change(work: (done: () -> Unit) -> Unit) {
        lock.withLock { behind++ }
        slow {
            var isDone = false
            val done = {
                if (!isDone) {
                    isDone = true
                    lock.withLock { behind-- }
                }
            }
            try {
                lock.withLock { while (ahead > 0 && isQuiet.await(PATIENCE_MS, TimeUnit.MILLISECONDS)) Unit }
                work(done)
            } finally {
                done()
            }
        }
    }

    fun next(work: () -> Unit) {
        val waits = lock.withLock { (behind > 0).also { if (it) behind++ else ahead++ } }
        (if (waits) slow else quick) {
            try {
                work()
            } finally {
                lock.withLock {
                    if (waits) behind-- else ahead--
                    isQuiet.signalAll()
                }
            }
        }
    }

    private companion object {
        /** None of them takes that long. It is for the case that one never ends. */
        const val PATIENCE_MS = 5_000L
    }
}
