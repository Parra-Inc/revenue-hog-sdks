package dev.revenuehog.reactnative.capture

import android.app.Activity
import android.content.Intent
import androidx.core.app.OnNewIntentProvider
import androidx.core.util.Consumer
import java.lang.ref.WeakReference

/**
 * Hears of the intents an activity gets while it exists. Android itself tells
 * only the activity, AndroidX's activities pass it on to listeners. This is
 * the ONLY class that uses AndroidX, which the SDK does not depend on: in an
 * app without it the first call throws a LinkageError. Main thread only.
 */
internal class NewIntents(private val heard: (Activity, Intent) -> Unit) {
    /** An activity keeps its listener, and the listener does not keep the activity. */
    private inner class Listener(activity: Activity) : Consumer<Intent> {
        val activity = WeakReference(activity)

        override fun accept(value: Intent) {
            activity.get()?.let { heard(it, value) }
        }
    }

    private val listeners = ArrayList<Listener>()

    /** Listens to [activity], once, if it is one of AndroidX's. */
    fun listen(activity: Activity) {
        if (activity !is OnNewIntentProvider || listeners.any { it.activity.get() === activity }) return
        listeners.removeAll { it.activity.get() == null }
        val listener = Listener(activity)
        activity.addOnNewIntentListener(listener)
        listeners.add(listener)
    }

    /** The activity is gone, and its listeners with it. */
    fun forget(activity: Activity) {
        listeners.removeAll { it.activity.get() === activity }
    }

    fun stop() {
        for (listener in listeners) (listener.activity.get() as? OnNewIntentProvider)?.removeOnNewIntentListener(listener)
        listeners.clear()
    }
}
