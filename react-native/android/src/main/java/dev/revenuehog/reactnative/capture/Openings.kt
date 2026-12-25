package dev.revenuehog.reactnative.capture

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Build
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

    /** The activity that is being created with a saved state. */
    private var restored: WeakReference<Activity>? = null

    /** The activity that was created last. */
    private var latest: WeakReference<Activity>? = null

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
        val isForLibrary = open?.link?.let { OwnApp.of(app).isForLibrary(it) } == true
        main.post {
            quietly {
                val activity = current()
                if (activity == null || !isWatching) return@quietly
                ifAndroidX { newIntents.listen(activity) }
                if (firstIsRead.compareAndSet(false, true)) lookBack(activity, open, isForLibrary)
                presence.assume(onScreen = activity.window?.peekDecorView()?.isShown == true)
            }
        }
    }

    /** [isForLibrary] when the link that opened the app went to an activity of a library, which then opened this one. */
    private fun lookBack(activity: Activity, open: ProcessStart?, isForLibrary: Boolean) {
        val own = activity.intent
        val ownLink = own?.let { linkIn(it) }
        if (open == null || open.link == ownLink) {
            arrived(activity, own, isFirst = true, mayBeOld = open?.isFollowed != true)
        } else if (open.link != null && open.isFollowed && !isForLibrary) {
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
     * There the caller has to pass it on, and may not know the activity: React
     * Native does not before it is resumed, and one that the system makes
     * again gets the intent first. Main thread only.
     */
    fun newIntent(activity: Activity?, intent: Intent) {
        val receiver = activity ?: latest?.get() ?: return
        if (isWatching) arrived(receiver, intent)
    }

    /** What the system has saved. An app may pass on less, null for example, to have no fragment restored. Android 10 and later. */
    override fun onActivityPreCreated(activity: Activity, savedInstanceState: Bundle?) {
        if (savedInstanceState != null) restored = WeakReference(activity)
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
        firstIsRead.set(true)
        latest = WeakReference(activity)
        ifAndroidX { newIntents.listen(activity) }
        val intent = activity.intent
        if (savedInstanceState == null && restored?.get() !== activity) {
            // Before Android 10 nobody can tell whether there was a saved state that the app keeps to itself.
            arrived(activity, intent, mayBeOld = Build.VERSION.SDK_INT < 29)
        } else {
            // An activity from before, and its intent was seen when it came. The app may still hand it to its own onNewIntent.
            last = intent?.let { WeakReference(it) }
        }
    }

    /** Listens to an activity that was there before anybody watched. Its first intent may be old, so nobody reads it. */
    override fun onActivityStarted(activity: Activity) = ifAndroidX { newIntents.listen(activity) }

    override fun onActivityDestroyed(activity: Activity) = ifAndroidX { newIntents.forget(activity) }

    /** With [isFirst] it opened the app, however long it took to get here. */
    private fun arrived(activity: Activity, intent: Intent?, isFirst: Boolean = false, mayBeOld: Boolean = false) = quietly {
        if (intent == null || intent === last?.get()) return@quietly
        last = WeakReference(intent)
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return@quietly
        val tick = SystemClock.elapsedRealtime()
        val cold = isFirst || presence.isCold(tick)
        val isLink = intent.action == Intent.ACTION_VIEW && (isFirst || !presence.isInUse(tick))
        // Up to Android 7.1 a thread of the app that copies the extras must not meet one that unpacks them.
        if (Build.VERSION.SDK_INT < 26 && intent === activity.intent) {
            main.post { quietly { read(activity, intent, isLink, cold, mayBeOld) } }
        } else {
            read(activity, intent, isLink, cold, mayBeOld)
        }
    }

    private fun read(activity: Activity, intent: Intent, isLink: Boolean, cold: Boolean, mayBeOld: Boolean) {
        val push = pushIn(intent)
        if (push == null && !isLink) return
        val sender = sender(activity, intent)
        // The system UI of Android 17 opens an activity with the intent it once had, after the update of an app that was in front.
        if (sender == SYSTEM_UI) return
        if (push != null) {
            // An app may hand the extras on to its next activity, or start one again for a new language.
            if (pushes.isNew(push)) pushOpened(push, cold, mayBeOld)
        } else if (sender != UNKNOWN && sender != app.packageName) {
            // From the app itself, which is also how a tap on its own notification or widget looks.
            intent.dataString?.let { linkOpened(it, activity, cold, mayBeOld) }
        }
    }

    /** The app an intent came from. It can be made up, and then only keeps the sender's own link from being counted. */
    private fun sender(activity: Activity, intent: Intent): String? {
        val present = activity.intent
        // `getReferrer()` answers from the intent the activity still has, and a browser puts the page into that.
        if (present != null && present !== intent && (present.hasExtra(Intent.EXTRA_REFERRER) || present.hasExtra(Intent.EXTRA_REFERRER_NAME))) {
            return if (intent.hasExtra(Intent.EXTRA_REFERRER) || intent.hasExtra(Intent.EXTRA_REFERRER_NAME)) null else UNKNOWN
        }
        return activity.referrer?.takeIf { it.scheme == "android-app" }?.host
    }

    private inline fun ifAndroidX(work: () -> Unit) {
        if (withoutAndroidX) return
        try {
            work()
        } catch (_: LinkageError) {
            withoutAndroidX = true
        } catch (_: Throwable) {
        }
    }

    companion object {
        private const val FIREBASE_MESSAGE_ID = "google.message_id"
        private const val SYSTEM_UI = "com.android.systemui"
        private const val UNKNOWN = "?"

        /** The pushes that were opened in this process. */
        private val pushes = Latest(10)

        /** The first activity of a process has one intent, however often JavaScript starts anew. */
        private val firstIsRead = AtomicBoolean()

        /** The last intent. The same one can come in two ways, and to two React instances. Main thread only. */
        private var last: WeakReference<Intent>? = null

        /**
         * Firebase puts the ID of a push it showed by itself into the intent.
         * `extras` is a copy, so the app's own are still as they came when it
         * reads them, unless a push or a link opened it: [sender] looks into those.
         */
        fun pushIn(intent: Intent): String? = try {
            intent.extras?.getString(FIREBASE_MESSAGE_ID)
        } catch (_: Throwable) {
            null // an extra of a class that this app does not have
        }

        /** The address of the link that is in the intent. */
        fun linkIn(intent: Intent): String? = intent.dataString.takeIf { intent.action == Intent.ACTION_VIEW }
    }
}

/** Knows the last [max] names it was asked for. */
internal class Latest(private val max: Int) {
    private val names = ArrayDeque<String>()

    @Synchronized
    fun isNew(name: String): Boolean {
        if (name in names) return false
        if (names.size == max) names.removeFirst()
        names.addLast(name)
        return true
    }
}
