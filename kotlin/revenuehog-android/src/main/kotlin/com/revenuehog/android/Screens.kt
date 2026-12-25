package com.revenuehog.android

import com.revenuehog.android.capture.OwnApp

/** The name of an activity's class as a screen, or null for one the app did not write. */
internal fun OwnApp.screenName(className: String): String? =
    if (wrote(className)) className.substringAfterLast('.').substringAfterLast('$') else null

/**
 * Works out which screen is showing. An activity goes by the name of its
 * class, until the app gives the screen a name of its own with
 * [RevenueHog.screen]. From then on the activity has that name, also when the
 * person comes back to it. [show] hears what is showing after each change.
 *
 * Activities are known by a number, so that nothing here keeps one in memory.
 */
internal class Screens(private val show: (String) -> Unit) {
    /** The activity that was created or resumed last. */
    private var current: Int? = null
    private var currentClass: String? = null

    /** Whether a name the app gives now is for [current]. Not once it is paused, or when a library brought it. */
    private var takesNames = false

    /** A name that [current] did not take: it is for the next activity that resumes. */
    private var untaken: String? = null

    /** What the app called the screen each activity showed last. */
    private val names = HashMap<Int, String>()

    /** The classes of activities the app names itself. Those never count by their class again. */
    private val named = HashSet<String>()

    /** The class of [current], for as long as the app may still name the screen. */
    private var waiting: String? = null

    /** [className] is null for an activity that is not the app's own. */
    fun created(activity: Int, className: String?) {
        settle()
        enter(activity, className)
        // It may name itself long before it is in front.
        takesNames = true
    }

    fun resumed(activity: Int, className: String?) {
        if (activity != current) settle()
        enter(activity, className)
        untaken?.let { names[activity] = it }
        untaken = null
        val name = names[activity]
        takesNames = className != null || name != null
        if (name != null) {
            className?.let(named::add)
            show(name)
        } else if (className !in named) {
            waiting = className
        }
    }

    fun paused(activity: Int, className: String?) {
        // An app that sets the SDK up late: this one was in front before anybody listened.
        if (current == null) resumed(activity, className)
        if (current == activity) takesNames = false
    }

    fun destroyed(activity: Int) {
        names.remove(activity)
    }

    /** The app says which screen is showing. */
    fun named(name: String) {
        waiting = null
        val activity = current?.takeIf { takesNames }
        if (activity != null) {
            names[activity] = name
            currentClass?.let(named::add)
        }
        untaken = if (activity == null) name else null
        show(name)
    }

    /** The app had its time to name [activity] and did not: the name of its class counts. */
    fun settle(activity: Int) {
        if (activity == current) settle()
    }

    /** Something else happens now, so the class that waits has been a screen. */
    fun settle() {
        val name = waiting ?: return
        waiting = null
        show(name)
    }

    /** Nobody watches the activities any more. Which ones the app names itself stays known. */
    fun forget() {
        current = null
        takesNames = false
        untaken = null
        waiting = null
        names.clear()
    }

    private fun enter(activity: Int, className: String?) {
        current = activity
        currentClass = className
    }
}
