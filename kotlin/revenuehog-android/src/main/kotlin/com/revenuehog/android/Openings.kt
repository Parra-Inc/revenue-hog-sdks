package com.revenuehog.android

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper

/**
 * Reads from the intents of the app's activities whether a push or a link
 * opened the app. An activity has one intent when it is created, and AndroidX
 * tells about later ones (see [NewIntents]). Keeps neither activities nor
 * intents. Has to start before the activity that is opened is created.
 */
internal class Openings(
    private val app: Application,
    private val presence: Presence,
    private val elapsed: () -> Long,
    private val client: () -> HogClient?,
) : ActivityWatch(app) {
    /** Its class is loaded at the first use, which fails in an app that does not bring AndroidX. */
    private val newIntents by lazy(LazyThreadSafetyMode.NONE) { NewIntents(::arrived) }

    /** Then there is no use in asking again. Main thread only, like the one above. */
    private var withoutAndroidX = false

    override fun stop() {
        super.stop()
        Handler(Looper.getMainLooper()).post { ifAndroidX { newIntents.stop() } }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
        ifAndroidX { newIntents.listen(activity) }
        // With a saved state it is an activity from before, and its intent was seen when it came.
        if (savedInstanceState == null) arrived(activity, activity.intent)
    }

    /** Listens to an activity that was there before anybody watched. Its first intent may be old, so nobody reads it. */
    override fun onActivityStarted(activity: Activity) = ifAndroidX { newIntents.listen(activity) }

    override fun onActivityDestroyed(activity: Activity) = ifAndroidX { newIntents.forget(activity) }

    private fun arrived(activity: Activity, intent: Intent?) = quietly { if (intent != null) read(activity, intent) }

    private fun read(activity: Activity, intent: Intent) {
        // The list of recent apps opens an activity with the intent it once had.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val tick = elapsed()
        val cold = presence.isCold(tick)
        if (isPush(intent)) {
            client()?.notificationOpened(cold, remote = true, button = false)
        } else if (intent.action == Intent.ACTION_VIEW && !presence.isInUse(tick) && !isFromApp(activity)) {
            intent.dataString?.let { client()?.openedFromLink(it, cold, activity.javaClass.name) }
        }
    }

    /**
     * Firebase puts the ID of a push it showed by itself into the intent.
     * `extras` is a copy, so the app's own are still as they came when it
     * reads them.
     */
    private fun isPush(intent: Intent): Boolean = try {
        intent.extras?.containsKey(FIREBASE_MESSAGE_ID) == true
    } catch (_: Throwable) {
        false // an extra of a class that this app does not have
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
    }
}
