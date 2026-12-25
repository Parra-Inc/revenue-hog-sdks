package com.revenuehog.android.capture

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Keeps a short text for each key across launches. Called on the capture's own thread. */
internal interface Memory {
    fun read(key: String): String?

    /** Null forgets it. */
    fun write(key: String, value: String?)
}

/**
 * Watches the system for what the SDK records by itself: how people answer
 * permission questions, what became of the rating prompt an app asked for, how
 * many widgets are in use, that something was copied, and how the app ended
 * the last time. It knows nothing about the client. What it sees goes to
 * [report], on the main thread or on a thread of its own, under the names of
 * its [Group].
 *
 * The files in this package use only Android and Kotlin's standard library,
 * and one of them AndroidX ([NewIntents]), because the React Native SDK ships
 * a copy of them. Keep it that way, and to what Android 14's SDK and Android 6
 * have.
 *
 * All functions may be called from any thread, and take effect in the order
 * they were called.
 */
internal class AutomaticCapture(
    private val app: Application,
    private val groups: Set<Group>,
    private val memory: Memory,
    private val report: (name: String, properties: Map<String, Any>, at: Long) -> Unit,
) {
    /** [names] are what the server calls it, and [key] is where it remembers something for the next launch. */
    enum class Group(val names: Set<String>, val key: String? = null) {
        REVIEW_PROMPT(setOf(ReviewPrompt.SHOWN, ReviewPrompt.CLOSED, ReviewPrompt.NOT_SHOWN)),
        PERMISSIONS(setOf("rh_permission_answered"), PermissionMemory.KEY),

        /** Reported as `count`, which belongs into the totals of the day. */
        WIDGETS(setOf("rh_widgets"), WidgetMemory.KEY),

        /** Reported as `ms`, which belongs into the totals of the day. See [launched]. */
        LAUNCH_TIME(setOf("rh_launch_time")),
        STABILITY(setOf("rh_app_crashed", "rh_app_hung", "rh_app_out_of_memory"), ExitMemory.KEY),
        COPIES(setOf("rh_content_copied")),
        ;

        companion object {
            /** What to watch for these names. Those that nothing here can see have no part in it. */
            fun of(names: Collection<String>): Set<Group> =
                values().filterTo(HashSet()) { group -> group.names.any { it in names } }
        }
    }

    private val main = Handler(Looper.getMainLooper())

    /** Everything known since [start]. Main thread only. */
    private var watch: Watch? = null

    /** Starts watching. It can start late, with activities on screen already. */
    fun start() = onMain {
        // A comparison with what was known long ago would report old news.
        clearMemory(Group.values().filter { it !in groups })
        if (watch != null || groups.isEmpty()) return@onMain
        val started = Watch()
        watch = started
        app.registerActivityLifecycleCallbacks(started)
        inBackground {
            if (isInFront()) onMain { if (watch === started) started.assumeShown() }
            if (Group.STABILITY in groups) lookAtExits()
        }
    }

    /**
     * Stops watching. It also forgets what it knew, so that a later [start]
     * begins from nothing, unless [forget] is false because another one takes
     * over right away.
     */
    fun stop(forget: Boolean = true) = onMain {
        watch?.let {
            app.unregisterActivityLifecycleCallbacks(it)
            it.stop()
        }
        watch = null
        if (forget) clearMemory(Group.values().asList())
    }

    /**
     * The app is in use for the first time, at [end] by
     * `SystemClock.elapsedRealtime()`. Reports how long that took, if this
     * process was started to show the app. Android 15 and later say so.
     * Before, only [startedInFront] can: that the app was the one in front
     * when its process began, and nothing else had started it. The first call
     * in a process counts, whoever makes it.
     */
    fun launched(end: Long, startedInFront: Boolean = false) {
        if (Group.LAUNCH_TIME !in groups || !launchIsOver.compareAndSet(false, true)) return
        val at = System.currentTimeMillis()
        inBackground {
            ProcessStart.msUntil(end, app, startedInFront)?.let { report("rh_launch_time", mapOf("ms" to it), at) }
        }
    }

    /** The app is about to ask Google's library for the rating prompt. */
    fun reviewPromptRequested() = onMain {
        if (Group.REVIEW_PROMPT in groups) watch?.prompt?.requested()
    }

    private inner class Watch : Application.ActivityLifecycleCallbacks {
        private val activities = StartedActivities()
        private var looked = false

        /** The app was left since the last look, or there was none: an answer was then given in Settings. */
        private var left = true

        val prompt = ReviewPrompt(
            elapsed = { SystemClock.elapsedRealtime() },
            later = ::later,
            isFinishing = { (it as Activity).isFinishing },
            report = { name, properties -> report(name, properties, System.currentTimeMillis()) },
        )

        private val widgetLooks =
            if (Group.WIDGETS in groups) WidgetLooks({ SystemClock.elapsedRealtime() }, ::later, ::lookAtWidgets) else null

        /** The manager is made here, because older versions of it need a thread with a looper. */
        private val copies = if (Group.COPIES !in groups) null else {
            (app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager)?.let { clipboard ->
                Copies(clipboard, { SystemClock.elapsedRealtime() }, ::inBackground, ::isInFront) {
                    report("rh_content_copied", emptyMap(), System.currentTimeMillis())
                }
            }
        }

        /** The app is on screen, and its activity was there before anybody watched. */
        fun assumeShown() = moved(activities.assumeShown())

        fun stop() {
            prompt.stopWaiting()
            widgetLooks?.stop()
            copies?.stop()
        }

        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) =
            quietly { prompt.created(activity, activity.javaClass.name) }

        override fun onActivityStarted(activity: Activity) = quietly { moved(activities.shown(activity)) }

        override fun onActivityResumed(activity: Activity) = quietly {
            moved(activities.shown(activity))
            prompt.resumed(activity)
            look(activity)
        }

        override fun onActivityPaused(activity: Activity) = quietly {
            moved(activities.shown(activity))
            // Started late, and maybe paused by the very question: this is
            // the last moment to see how things stood before the answer.
            if (!looked) look(activity)
        }

        override fun onActivityStopped(activity: Activity) =
            quietly { moved(activities.stopped(activity, activity.isChangingConfigurations)) }

        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

        override fun onActivityDestroyed(activity: Activity) = quietly {
            prompt.destroyed(activity)
            moved(activities.destroyed(activity.isChangingConfigurations))
        }

        private fun moved(change: StartedActivities.Change) {
            when (change) {
                StartedActivities.Change.FOREGROUND -> {
                    prompt.foreground()
                    widgetLooks?.foreground()
                    copies?.start()
                }
                StartedActivities.Change.BACKGROUND -> {
                    prompt.background()
                    widgetLooks?.background()
                    copies?.stop()
                    left = true
                }
                StartedActivities.Change.NONE -> {}
            }
        }

        /** Compares the permissions with the last look, on the worker. */
        private fun look(activity: Activity) {
            if (Group.PERMISSIONS !in groups || Build.VERSION.SDK_INT == LEAKS_ACTIVITIES) return
            val inSettings = left
            looked = true
            left = false
            val at = System.currentTimeMillis()
            inBackground {
                val now = kinds.associate { it.name to it.status(::isGranted, activity::shouldShowRequestPermissionRationale) }
                for ((permission, answer, where) in permissionMemory.update(now, inSettings)) {
                    report("rh_permission_answered", mapOf("permission" to permission, "answer" to answer, "where" to where), at)
                }
            }
        }
    }

    private fun lookAtWidgets() {
        val at = System.currentTimeMillis()
        inBackground {
            val found = WidgetMemory.count(app) ?: return@inBackground
            report("rh_widgets", mapOf("count" to widgetMemory.update(found)), at)
        }
    }

    private fun lookAtExits() {
        val exits = Exit.ofMainProcess(app) ?: return
        val exitMemory = ExitMemory(memory, packageInfo.versionName, packageInfo.lastUpdateTime)
        for ((name, version, at) in exitMemory.update(exits, System.currentTimeMillis())) {
            report(name, if (version == null) emptyMap() else mapOf("version" to version), at)
        }
    }

    /** Whether the person is using the app right now, as the system sees it. */
    private fun isInFront(): Boolean {
        val state = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(state)
        return state.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }

    private fun isGranted(permission: String): Boolean =
        app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** From the merged manifest, so it stays the same as long as the process runs. */
    private val packageInfo by lazy { app.packageManager.getPackageInfo(app.packageName, PackageManager.GET_PERMISSIONS) }

    private val kinds by lazy {
        val names = packageInfo.requestedPermissions.orEmpty()
        val flags = packageInfo.requestedPermissionsFlags
        val declared = names.filterIndexedTo(HashSet()) { i, name ->
            // Android adds this one for apps that do not know it. Such an app
            // sees every photo or none, and this alone would look like some.
            name != PermissionKind.SELECTED_PHOTOS || flags == null || flags[i] and IMPLICIT == 0
        }
        PermissionKind.of(Build.VERSION.SDK_INT, declared)
    }

    private val permissionMemory by lazy {
        PermissionMemory(memory, "${Build.VERSION.SDK_INT}/${packageInfo.firstInstallTime}")
    }
    private val widgetMemory by lazy { WidgetMemory(memory, "${packageInfo.firstInstallTime}") }

    private fun clearMemory(groups: List<Group>) = inBackground {
        for (key in groups.mapNotNull { it.key }) if (memory.read(key) != null) memory.write(key, null)
    }

    private fun onMain(work: () -> Unit) {
        main.post { quietly(work) }
    }

    private fun inBackground(work: () -> Unit) = worker.execute { quietly(work) }

    /** Runs [task] on the main thread after a while. Returns what cancels it. */
    private fun later(delayMs: Long, task: () -> Unit): () -> Unit {
        val timer = Runnable { quietly(task) }
        main.postDelayed(timer, delayMs)
        return { main.removeCallbacks(timer) }
    }

    /** Nothing in here may ever reach the app. */
    private inline fun quietly(work: () -> Unit) {
        try {
            work()
        } catch (_: Throwable) {
        }
    }

    private companion object {
        /**
         * One thread, gone when there is nothing to do. All captures of a
         * process share it, so that one is done before the next reads what it
         * left in the memory.
         */
        val worker = ThreadPoolExecutor(1, 1, 5, TimeUnit.SECONDS, LinkedBlockingQueue<Runnable>()) { task ->
            Thread(task, "revenuehog-capture").apply { isDaemon = true }
        }.apply { allowCoreThreadTimeOut(true) }

        /** A process is launched once. */
        val launchIsOver = AtomicBoolean()

        /**
         * Android 12 (not 12L) keeps every activity in memory that asks
         * whether to explain a permission. The way around it is a method that
         * apps may not call, and without the question only the people who
         * agree would show, so nothing is recorded there.
         */
        const val LEAKS_ACTIVITIES = 31

        /** `PackageInfo.REQUESTED_PERMISSION_IMPLICIT`, which older SDKs do not have. */
        const val IMPLICIT = 4
    }
}
