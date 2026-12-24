package dev.revenuehog.reactnative.capture

import android.app.Activity
import android.app.Application
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Keeps one text across launches. Called on the capture's own thread. */
internal interface Statuses {
    fun read(): String?

    /** Null forgets it. */
    fun write(value: String?)
}

/**
 * Watches the system for what the SDK records by itself: how people answer
 * permission questions, and what became of the rating prompt an app asked for.
 * It knows nothing about the client. What it sees goes to [report], on the
 * main thread or on a thread of its own.
 *
 * The files in this package use only Android and Kotlin's standard library,
 * because the React Native SDK ships a copy of them. Keep it that way.
 *
 * All three functions may be called from any thread, and take effect in the
 * order they were called.
 */
internal class AutomaticCapture(
    private val app: Application,
    private val groups: Set<Group>,
    private val statuses: Statuses,
    private val report: (name: String, properties: Map<String, Any>, at: Long) -> Unit,
) {
    enum class Group { REVIEW_PROMPT, PERMISSIONS }

    private val main = Handler(Looper.getMainLooper())

    /** One thread, gone when there is nothing to do. */
    private val worker = ThreadPoolExecutor(1, 1, 5, TimeUnit.SECONDS, LinkedBlockingQueue<Runnable>()) { task ->
        Thread(task, "revenuehog-capture").apply { isDaemon = true }
    }.apply { allowCoreThreadTimeOut(true) }

    /** Everything known since [start]. Main thread only. */
    private var watch: Watch? = null

    /** Starts watching. It can start late, with activities on screen already. */
    fun start() = onMain {
        if (watch == null && groups.isNotEmpty()) watch = Watch().also { app.registerActivityLifecycleCallbacks(it) }
        // A comparison with statuses from long ago would report old answers as new.
        if (Group.PERMISSIONS !in groups) forgetStatuses()
    }

    /** Stops watching and forgets what it knew, so that a later [start] begins from nothing. */
    fun stop() = onMain {
        watch?.let {
            app.unregisterActivityLifecycleCallbacks(it)
            it.prompt.stopWaiting()
        }
        watch = null
        forgetStatuses()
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
            later = { delay, task ->
                val timer = Runnable { quietly(task) }
                main.postDelayed(timer, delay)
                val cancel = { main.removeCallbacks(timer) }
                cancel
            },
            isFinishing = { (it as Activity).isFinishing },
            report = { name, properties -> report(name, properties, System.currentTimeMillis()) },
        )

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
                StartedActivities.Change.FOREGROUND -> prompt.foreground()
                StartedActivities.Change.BACKGROUND -> {
                    prompt.background()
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
                for ((permission, answer, where) in memory.update(now, inSettings)) {
                    report("rh_permission_answered", mapOf("permission" to permission, "answer" to answer, "where" to where), at)
                }
            }
        }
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

    private val memory by lazy { PermissionMemory(statuses, "${Build.VERSION.SDK_INT}/${packageInfo.firstInstallTime}") }

    private fun forgetStatuses() = inBackground { statuses.write(null) }

    private fun onMain(work: () -> Unit) {
        main.post { quietly(work) }
    }

    private fun inBackground(work: () -> Unit) = worker.execute { quietly(work) }

    /** Nothing in here may ever reach the app. */
    private inline fun quietly(work: () -> Unit) {
        try {
            work()
        } catch (_: Throwable) {
        }
    }

    private companion object {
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
