package dev.revenuehog.reactnative

import android.app.Activity
import android.app.Application
import dev.revenuehog.reactnative.capture.AutomaticCapture
import dev.revenuehog.reactnative.capture.AutomaticCapture.Group
import dev.revenuehog.reactnative.capture.Statuses

/**
 * Connects [AutomaticCapture], a copy of the Kotlin SDK's (see capture/), with
 * JavaScript. What it sees goes out as device events, and so do the permission
 * statuses, which JavaScript stores next to everything else. While sessions are
 * counted, [ForegroundWatch] says there when the app is left and comes back. The
 * other end is src/capture.ts.
 */
internal class AutomaticEvents(
    private val app: Application,
    /** The activity React Native is shown in. */
    private val current: () -> Activity?,
    /** Sends a device event with a text or a map. Called from any thread. */
    private val emit: (event: String, payload: Any) -> Unit,
) {
  private var capture: AutomaticCapture? = null
  private var groups = emptySet<Group>()
  private var foreground: ForegroundWatch? = null

  /** Watches for the events in [names]. [known] is what JavaScript was sent last, or `""`. */
  @Synchronized
  fun start(names: Collection<String>, known: String) {
    watchForeground("rh_session" in names)
    watch(groupsOf(names), known)
  }

  @Synchronized
  fun stop() {
    watchForeground(false)
    watch(emptySet(), "")
  }

  private fun watchForeground(wanted: Boolean) {
    if (wanted == (foreground != null)) return
    foreground?.stop()
    foreground = if (wanted) ForegroundWatch(app, current, ::moved).also { it.start() } else null
  }

  private fun watch(wanted: Set<Group>, known: String) {
    // The one that runs has newer statuses and may be waiting for a prompt.
    if (wanted == groups) return
    capture?.stop()
    capture =
        if (wanted.isEmpty()) null
        else AutomaticCapture(app, wanted, StatusesInJavaScript(known.ifEmpty { null }), ::saw).also { it.start() }
    groups = wanted
  }

  /** The app is about to ask for the rating prompt. */
  @Synchronized
  fun reviewPromptRequested() {
    capture?.reviewPromptRequested()
  }

  private fun saw(name: String, properties: Map<String, Any>, at: Long) =
      emit(EVENT, mapOf("name" to name, "properties" to properties, "at" to at.toDouble()))

  private fun moved(state: String, at: Long) = emit(APP_STATE, mapOf("state" to state, "at" to at.toDouble()))

  private inner class StatusesInJavaScript(@Volatile private var latest: String?) : Statuses {
    override fun read(): String? = latest

    override fun write(value: String?) {
      latest = value
      // JavaScript knows by itself when to forget them.
      if (value != null) emit(STATUSES, value)
    }
  }

  companion object {
    const val EVENT = "RevenueHogAutomaticEvent"
    const val STATUSES = "RevenueHogPermissionStatuses"
    const val APP_STATE = "RevenueHogAppState"

    /** What there is to watch for [names]. JavaScript drops what it did not ask for. */
    fun groupsOf(names: Collection<String>): Set<Group> =
        names.mapNotNullTo(HashSet()) { name ->
          when {
            name.startsWith("rh_review_prompt_") -> Group.REVIEW_PROMPT
            name == "rh_permission_answered" -> Group.PERMISSIONS
            // Only iOS tells about the others.
            else -> null
          }
        }
  }
}
