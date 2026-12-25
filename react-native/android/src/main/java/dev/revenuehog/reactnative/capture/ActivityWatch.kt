package dev.revenuehog.reactnative.capture

import android.app.Activity
import android.app.Application
import android.os.Bundle
import java.util.concurrent.atomic.AtomicBoolean

/** Callbacks for the app's activities that any thread may switch on and off. */
internal abstract class ActivityWatch(private val app: Application) : Application.ActivityLifecycleCallbacks {
    private val watching = AtomicBoolean()

    protected val isWatching: Boolean get() = watching.get()

    open fun start() {
        if (watching.compareAndSet(false, true)) app.registerActivityLifecycleCallbacks(this)
    }

    open fun stop() {
        if (watching.compareAndSet(true, false)) app.unregisterActivityLifecycleCallbacks(this)
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
    override fun onActivityStarted(activity: Activity) {}
    override fun onActivityResumed(activity: Activity) {}
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivityStopped(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}

    /** Nothing in here may ever reach the app. */
    protected inline fun quietly(work: () -> Unit) {
        try {
            work()
        } catch (_: Throwable) {
        }
    }
}
