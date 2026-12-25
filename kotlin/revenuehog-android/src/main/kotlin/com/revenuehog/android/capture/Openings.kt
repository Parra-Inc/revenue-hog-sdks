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
    /** `activity` got a link. [LinkRules.event] says what becomes of it. */
    private val linkOpened: (address: String, activity: Activity, cold: Boolean, mayBeOld: Boolean) -> Unit,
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
     * sets the SDK up. [current] is asked for it on the main thread. What
     * opened the app is looked up once per process.
     *
     * It is too late then to learn whether the activity came with a saved
     * state. With one, its intent is from a process that the system has ended
     * since, and it was seen there. The intent that opened the app this time
     * went to the activity before anybody could listen. Android 15 and later
     * know it, if it was a link. What nobody can tell apart is reported as
     * something that `mayBeOld`, and the caller has to recognize it: a push by
     * its ID, and a link by its address and the ID of its activity's task. The
     * task stays the same when the system ends the process, and somebody who
     * opens an app that was closed gets a new one.
     */
    fun startLate(current: () -> Activity?) {
        start()
        val open = if (firstIsRead.get()) null else ProcessStart.lastOpen(app)
        main.post {
            quietly {
                val activity = current()
                if (activity == null || !isWatching) return@quietly
                ifAndroidX { newIntents.listen(activity) }
                if (firstIsRead.compareAndSet(false, true)) lookBack(activity, open)
                presence.assume(onScreen = activity.window?.peekDecorView()?.isShown == true)
            }
        }
    }

    private fun lookBack(activity: Activity, open: ProcessStart?) {
        val own = activity.intent
        val ownLink = own?.takeIf { it.action == Intent.ACTION_VIEW }?.dataString
        if (open == null || open.link == ownLink) {
            arrived(activity, own, isFirst = true, mayBeOld = open?.isFollowed != true)
        } else if (open.link != null && open.isFollowed) {
            linkOpened(open.link, activity, true, false)
        } // else something else opened the app, its own widget for example, and the link of its activity is from before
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

    /** With [isFirst] it opened the app, however long it took to get here. */
    private fun arrived(activity: Activity, intent: Intent?, isFirst: Boolean = false, mayBeOld: Boolean = false) = quietly {
        if (intent == null || intent === last?.get()) return@quietly
        last = WeakReference(intent)
        val sender = sender(activity)
        // The list of recent apps opens an activity with the intent it once had, and so does
        // the system UI of Android 17 after the update of an app that was in front.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0 || sender == SYSTEM_UI) return@quietly
        val tick = SystemClock.elapsedRealtime()
        val cold = isFirst || presence.isCold(tick)
        val push = pushIn(intent)
        if (push != null) {
            pushOpened(push, cold, mayBeOld)
        } else if (intent.action == Intent.ACTION_VIEW && (isFirst || !presence.isInUse(tick))) {
            // From the app itself, which is also how a tap on its own notification or widget looks.
            if (sender != app.packageName) intent.dataString?.let { linkOpened(it, activity, cold, mayBeOld) }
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

    /** The app an intent came from. It can be made up, and then only keeps the sender's own link from being counted. */
    private fun sender(activity: Activity): String? = activity.referrer?.takeIf { it.scheme == "android-app" }?.host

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
        const val SYSTEM_UI = "com.android.systemui"

        /** The first activity of a process has one intent, however often JavaScript starts anew. */
        val firstIsRead = AtomicBoolean()
    }
}
