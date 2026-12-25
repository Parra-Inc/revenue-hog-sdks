package dev.revenuehog.reactnative.capture

import android.app.Activity
import android.app.ActivityManager
import android.app.ActivityManager.RunningAppProcessInfo
import android.app.Application
import android.os.SystemClock

/**
 * Whether the person is using the app right now, as the system sees it. False
 * for a process started for a push, a job, a broadcast or a foreground
 * service. A process that the app in front uses is as important as that one,
 * and then the system gives a reason: the home screen, for a widget with a list.
 */
internal fun isInFront(): Boolean {
    val state = RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(state)
    return state.importance == RunningAppProcessInfo.IMPORTANCE_FOREGROUND &&
        state.importanceReasonCode == RunningAppProcessInfo.REASON_UNKNOWN
}

/**
 * How the app has been on screen in this process, to tell whether something
 * that arrives now opened it. Times are from a clock that never jumps.
 */
internal class Presence {
    private val activities = StartedActivities()
    private var since: Long? = null
    private var wasLeft = false

    /** The app has been on screen for more than a moment, so what arrives now does not bring it there. */
    @Synchronized
    fun isInUse(tick: Long): Boolean = since?.let { tick - it > MOMENT_MS } == true

    /** What arrives now opens the app for the first time in this process. */
    @Synchronized
    fun isCold(tick: Long): Boolean = !wasLeft && !isInUse(tick)

    /**
     * Nobody watched until now, and an activity of the app is there already.
     * It is on screen, for how long nobody knows, or the app was left.
     */
    @Synchronized
    fun assume(onScreen: Boolean) {
        if (activities.onScreen) return
        if (onScreen) moved(activities.assumeShown(), 0) else wasLeft = true
    }

    /** These three follow the callbacks for activities, see [StartedActivities]. */
    @Synchronized
    fun shown(activity: Any, tick: Long) = moved(activities.shown(activity), tick)

    @Synchronized
    fun stopped(activity: Any, changingConfigurations: Boolean) =
        moved(activities.stopped(activity, changingConfigurations))

    @Synchronized
    fun destroyed(changingConfigurations: Boolean) = moved(activities.destroyed(changingConfigurations))

    private fun moved(change: StartedActivities.Change, tick: Long = 0) {
        when (change) {
            StartedActivities.Change.FOREGROUND -> since = tick
            StartedActivities.Change.BACKGROUND -> {
                since = null
                wasLeft = true
            }
            StartedActivities.Change.NONE -> {}
        }
    }

    private class Watch(app: Application, private val presence: Presence) : ActivityWatch(app) {
        override fun onActivityStarted(activity: Activity) = shown(activity)
        override fun onActivityResumed(activity: Activity) = shown(activity)
        override fun onActivityPaused(activity: Activity) = shown(activity)
        override fun onActivityStopped(activity: Activity) =
            quietly { presence.stopped(activity, activity.isChangingConfigurations) }
        override fun onActivityDestroyed(activity: Activity) =
            quietly { presence.destroyed(activity.isChangingConfigurations) }

        private fun shown(activity: Activity) = quietly { presence.shown(activity, SystemClock.elapsedRealtime()) }
    }

    companion object {
        private const val MOMENT_MS = 2_000L
        private var ofProcess: Presence? = null

        /**
         * The one of this process. What came before decides what something new
         * is, so it watches from the first call on, for good.
         */
        @Synchronized
        fun of(app: Application): Presence = ofProcess ?: Presence().also {
            ofProcess = it
            Watch(app, it).start()
        }
    }
}
