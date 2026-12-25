package dev.revenuehog.reactnative

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import dev.revenuehog.reactnative.capture.StartedActivities
import dev.revenuehog.reactnative.capture.StartedActivities.Change

/**
 * Says when the app is left and when it comes back, for the sessions JavaScript
 * counts. React Native's AppState cannot say it: it calls every pause of an
 * activity `background`, also behind a purchase sheet or a permission question.
 *
 * One object watches once. [start] and [stop] may be called from any thread.
 */
internal class ForegroundWatch(
    private val app: Application,
    /** The activity React Native is shown in. It usually starts before anybody watches. */
    private val current: () -> Activity?,
    /** Called on the main thread with `active` or `background`, as AppState names them. */
    private val moved: (state: String, at: Long) -> Unit,
) : Application.ActivityLifecycleCallbacks {
  private val main = Handler(Looper.getMainLooper())

  /** Main thread only. */
  private val activities = StartedActivities()

  /** Begins with how things stand, because JavaScript may have guessed wrong or missed a change. */
  fun start() {
    main.post {
      tell {
        app.registerActivityLifecycleCallbacks(this)
        if (current()?.isOnScreen() == true) activities.assumeShown() else Change.BACKGROUND
      }
    }
  }

  fun stop() {
    main.post { app.unregisterActivityLifecycleCallbacks(this) }
  }

  override fun onActivityStarted(activity: Activity) = tell { activities.shown(activity) }

  override fun onActivityResumed(activity: Activity) = tell { activities.shown(activity) }

  override fun onActivityPaused(activity: Activity) = tell { activities.shown(activity) }

  override fun onActivityStopped(activity: Activity) = tell {
    activities.stopped(activity, activity.isChangingConfigurations)
  }

  override fun onActivityDestroyed(activity: Activity) = tell {
    activities.destroyed(activity.isChangingConfigurations)
  }

  override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}

  override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

  /** Nothing in here may ever reach the app. */
  private inline fun tell(change: () -> Change) {
    try {
      when (change()) {
        Change.FOREGROUND -> moved("active", System.currentTimeMillis())
        Change.BACKGROUND -> moved("background", System.currentTimeMillis())
        Change.NONE -> {}
      }
    } catch (_: Throwable) {}
  }
}

/** Android hides the window of an activity when it stops, not when it is paused. */
internal fun Activity.isOnScreen(): Boolean = window?.peekDecorView()?.isShown == true
