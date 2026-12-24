package dev.revenuehog.reactnative.capture

import java.util.Collections
import java.util.IdentityHashMap

/**
 * Whether the app is on screen, worked out from the activity callbacks. An
 * activity counts from its start to its stop, so one that is only paused
 * (behind a permission question, a purchase sheet or the rating prompt) still
 * counts. Main thread only.
 */
internal class StartedActivities {
    enum class Change { NONE, FOREGROUND, BACKGROUND }

    /** By identity: an app's activity may bring an `equals` of its own. */
    private val started: MutableSet<Any> = Collections.newSetFromMap(IdentityHashMap<Any, Boolean>())

    /** Between the stop of the last activity and the start of its next instance, after a rotation for example. */
    private var relaunching = false

    val onScreen: Boolean get() = started.isNotEmpty() || relaunching

    /**
     * An activity was started, resumed or paused. All three prove that it is
     * on screen. The last two also introduce one that was started before
     * anybody listened.
     */
    fun shown(activity: Any): Change {
        val before = onScreen
        started.remove(Unseen)
        started.add(activity)
        relaunching = false
        return if (before) Change.NONE else Change.FOREGROUND
    }

    /** Some activity is on screen, and nobody listened when it started. */
    fun assumeShown(): Change = if (onScreen) Change.NONE else shown(Unseen)

    /**
     * An activity was stopped. With [changingConfigurations] the system makes
     * it again right away, and the app has not been left.
     */
    fun stopped(activity: Any, changingConfigurations: Boolean): Change {
        if (!started.remove(activity)) started.remove(Unseen)
        if (started.isNotEmpty()) return Change.NONE
        relaunching = changingConfigurations
        return if (relaunching) Change.NONE else Change.BACKGROUND
    }

    /** An activity was destroyed. One that was made again can finish before it ever starts. */
    fun destroyed(changingConfigurations: Boolean): Change {
        if (!relaunching || changingConfigurations) return Change.NONE
        relaunching = false
        return Change.BACKGROUND
    }

    private object Unseen
}
