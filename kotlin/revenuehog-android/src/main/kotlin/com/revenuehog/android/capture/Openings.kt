package com.revenuehog.android.capture

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Reads from the intents of the app's activities whether a push or a link
 * opened the app. An activity has one intent when it is created, and AndroidX
 * tells about later ones (see [NewIntents]). Keeps neither activities nor
 * intents. Has to start before the activity that is opened is created, or with
 * [startLate]. It reports on the main thread.
 */
internal class Openings(
    private val app: Application,
    private val presence: Presence,
    /**
     * Somebody tapped a push that Firebase had shown by itself: one from a
     * server, and none of its buttons. `id` is the one Firebase gave it.
     */
    private val pushOpened: (id: String, cold: Boolean, mayBeOld: Boolean) -> Unit,
    /** An activity of the class `activity` got a link. [LinkRules.event] says what becomes of it. */
    private val linkOpened: (address: String, activity: String, cold: Boolean, mayBeOld: Boolean) -> Unit,
) : ActivityWatch(app) {
    private val main = Handler(Looper.getMainLooper())

    /** Its class is loaded at the first use, which fails in an app that does not bring AndroidX. */
    private val newIntents by lazy(LazyThreadSafetyMode.NONE) { NewIntents(::newIntent) }

    /** Then there is no use in asking again. Main thread only, like the one above. */
    private var withoutAndroidX = false

    /** The last intent, because the same one can come in two ways. */
    private var last: WeakReference<Intent>? = null

    /**
     * Starts in an app whose activity is there already, because its JavaScript
     * sets the SDK up. [current] is asked for it on the main thread, and its
     * intent is read if nothing has read one in this process yet.
     *
     * It is too late then to learn whether the activity came with a saved
     * state. With one, its intent is from a process that the system has ended
     * since, and it was seen there. So what is found in it is reported as
     * something that `mayBeOld`, and the caller has to recognize it.
     */
    fun startLate(current: () -> Activity?) {
        start()
        main.post {
            quietly {
                val activity = current()
                if (activity == null || !isWatching) return@quietly
                ifAndroidX { newIntents.listen(activity) }
                if (firstIsRead.compareAndSet(false, true)) arrived(activity, activity.intent, isLate = true)
                presence.assume(onScreen = activity.window?.peekDecorView()?.isShown == true)
            }
        }
    }

    override fun stop() {
        super.stop()
        main.post { ifAndroidX { newIntents.stop() } }
    }

    /**
     * [activity] got another [intent]. AndroidX says so by itself, but not of
     * an activity that keeps it from its superclass, as React Native's does.
     * There the caller has to pass it on. Main thread only.
     */
    fun newIntent(activity: Activity, intent: Intent) {
        if (isWatching) arrived(activity, intent)
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
        firstIsRead.set(true)
        ifAndroidX { newIntents.listen(activity) }
        // With a saved state it is an activity from before, and its intent was seen when it came.
        if (savedInstanceState == null) arrived(activity, activity.intent)
    }

    /** Listens to an activity that was there before anybody watched. Its first intent may be old, so nobody reads it. */
    override fun onActivityStarted(activity: Activity) = ifAndroidX { newIntents.listen(activity) }

    override fun onActivityDestroyed(activity: Activity) = ifAndroidX { newIntents.forget(activity) }

    private fun arrived(activity: Activity, intent: Intent?, isLate: Boolean = false) = quietly {
        if (intent == null || intent === last?.get()) return@quietly
        last = WeakReference(intent)
        // The list of recent apps opens an activity with the intent it once had.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return@quietly
        val tick = SystemClock.elapsedRealtime()
        // The app was opened with the first one, however long it took to get here.
        val cold = isLate || presence.isCold(tick)
        val push = pushIn(intent)
        if (push != null) {
            pushOpened(push, cold, isLate)
        } else if (intent.action == Intent.ACTION_VIEW && (isLate || !presence.isInUse(tick)) && !isFromApp(activity)) {
            intent.dataString?.let { linkOpened(it, activity.javaClass.name, cold, isLate) }
        }
    }

    /**
     * Firebase puts the ID of a push it showed by itself into the intent.
     * `extras` is a copy, so the app's own are still as they came when it
     * reads them.
     */
    private fun pushIn(intent: Intent): String? = try {
        intent.extras?.getString(FIREBASE_MESSAGE_ID)
    } catch (_: Throwable) {
        null // an extra of a class that this app does not have
    }

    /**
     * Whether the app opened itself, which is also how a tap on its own
     * notification or widget looks. A sender can make this up, and then only
     * keeps its own link from being counted.
     */
    private fun isFromApp(activity: Activity): Boolean =
        activity.referrer?.let { it.scheme == "android-app" && it.host == app.packageName } == true

    private inline fun ifAndroidX(work: () -> Unit) {
        if (withoutAndroidX) return
        try {
            work()
        } catch (_: LinkageError) {
            withoutAndroidX = true
        } catch (_: Throwable) {
        }
    }

    private companion object {
        const val FIREBASE_MESSAGE_ID = "google.message_id"

        /** The first activity of a process has one intent, however often JavaScript starts anew. */
        val firstIsRead = AtomicBoolean()
    }
}
