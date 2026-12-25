package com.revenuehog.android

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import com.revenuehog.android.capture.ActivityWatch

/**
 * Tells [Screens] about the app's activities. The work happens off the main
 * thread, through [client], and no activity is kept.
 */
internal class ScreenWatch(app: Application, private val client: () -> HogClient?) : ActivityWatch(app) {
    private val main = Handler(Looper.getMainLooper())

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) =
        tell(activity) { id, className -> created(id, className) }

    override fun onActivityResumed(activity: Activity) {
        tell(activity) { id, className -> resumed(id, className) }
        // The app may name the screen itself. Compose does that with the
        // first frame, which takes its time on a slow phone, so the half
        // second begins when the main thread is done with it.
        val id = System.identityHashCode(activity)
        quietly {
            Looper.myQueue().addIdleHandler {
                main.postDelayed({ quietly { client()?.screens { settle(id) } } }, NAMING_MS)
                false
            }
        }
    }

    override fun onActivityPaused(activity: Activity) = tell(activity) { id, className -> paused(id, className) }
    override fun onActivityDestroyed(activity: Activity) = tell(activity) { id, _ -> destroyed(id) }

    private fun tell(activity: Activity, what: Screens.(id: Int, className: String?) -> Unit) = quietly {
        val id = System.identityHashCode(activity)
        val className = activity.javaClass.name
        client()?.let { it.screens { what(id, it.app.screenName(className)) } }
    }

    private companion object {
        /** How long the app has to name a screen before the name of the class counts. */
        const val NAMING_MS = 500L
    }
}
