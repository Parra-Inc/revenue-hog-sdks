package dev.revenuehog.reactnative

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import dev.revenuehog.reactnative.capture.AutomaticCapture
import dev.revenuehog.reactnative.capture.AutomaticCapture.Group
import dev.revenuehog.reactnative.capture.LinkRules
import dev.revenuehog.reactnative.capture.Memory
import dev.revenuehog.reactnative.capture.Openings
import dev.revenuehog.reactnative.capture.OwnApp
import dev.revenuehog.reactnative.capture.Presence
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

/**
 * Connects the code in capture/, a copy of the Kotlin SDK's, with JavaScript:
 * [AutomaticCapture] watches the system, and [Openings] what opens the app.
 * What they see goes out as device events. While sessions are counted,
 * [ForegroundWatch] says there when the app is left and comes back. The other
 * end is src/capture.ts.
 *
 * One object belongs to one JavaScript. What outlives a reload is in the
 * companion.
 */
internal class AutomaticEvents(
    private val app: Application,
    /** The activity React Native is shown in. */
    private val current: () -> Activity?,
    /** Sends a device event with a text or a map. Called from any thread. */
    private val emit: (event: String, payload: Any) -> Unit,
) {
  private val main = Handler(Looper.getMainLooper())
  private var capture: AutomaticCapture? = null
  private var groups: Set<Group>? = null
  private var foreground: ForegroundWatch? = null
  @Volatile private var openings: Openings? = null

  /** Which of [LINK] and [NOTIFICATION] JavaScript asked for. */
  @Volatile private var opens = emptySet<String>()

  private val ownApp by lazy { OwnApp.of(app) }

  /** Stands for this object in the companion, which must not keep the activity and the JavaScript behind it. */
  private val token = Any()

  /** An earlier JavaScript of this process was [configured]. */
  val isReload: Boolean
    get() = first.get().let { it != null && it !== token }

  /**
   * Watches for the events in [names] and forgets what it knew about the
   * others. [known] is what JavaScript was sent last, or `""`.
   */
  @Synchronized
  fun start(names: Collection<String>, known: String) {
    if (last?.name !in names) last = null
    watchForeground("rh_session" in names)
    val asked = names.intersect(setOf(LINK, NOTIFICATION))
    sinceLaunch = sinceLaunch intersect asked
    watchOpens(asked)
    // Until the first one is `configured` nothing can have been missed.
    if (first.get() != null) tellMissed(asked - sinceLaunch)
    val wanted = Group.of(names)
    // The one that runs has newer statuses and may be waiting for a prompt.
    if (wanted == groups) return
    capture?.stop(forget = false)
    capture = AutomaticCapture(app, wanted, Remembered(known.ifEmpty { null }), ::saw).also { it.start() }
    groups = wanted
  }

  /** Forgets nothing: another `configure()` or another JavaScript carries on from here. */
  @Synchronized
  fun stop() {
    watchForeground(false)
    watchOpens(emptySet())
    capture?.stop(forget = false)
    capture = null
    groups = null
  }

  /**
   * JavaScript called `configure()` at [at], and has said what to watch for.
   * The first one of a process learns what began with the process: the launch,
   * and what opened the app. Any later one is told of the last open once more,
   * because the one before may have ended with that still on its way.
   */
  @Synchronized
  fun configured(at: Long) {
    if (first.compareAndSet(null, token)) {
      sinceLaunch = opens
      openings?.startLate(current)
      capture?.launched(SystemClock.elapsedRealtime() - (System.currentTimeMillis() - at))
    } else {
      last?.let { tell(it, mayBeOld = true) }
    }
  }

  /** [activity], if React Native knows it yet, got another [intent]. Main thread only. */
  fun newIntent(activity: Activity?, intent: Intent) {
    openings?.newIntent(activity, intent)
  }

  /** The app is about to ask for the rating prompt. */
  @Synchronized
  fun reviewPromptRequested() {
    capture?.reviewPromptRequested()
  }

  private fun watchForeground(wanted: Boolean) {
    if (wanted == (foreground != null)) return
    foreground?.stop()
    foreground = if (wanted) ForegroundWatch(app, current, ::moved).also { it.start() } else null
  }

  private fun watchOpens(wanted: Set<String>) {
    opens = wanted
    if (wanted.isNotEmpty() == (openings != null)) return
    openings?.stop()
    openings = null
    if (wanted.isEmpty()) return
    val presence = Presence.of(app)
    openings = Openings(app, presence, ::pushOpened, ::linkOpened)
        .also { if (sinceLaunch.isEmpty()) it.start() else it.startLate(current) }
    // Nobody may have watched the activity that is there.
    main.post { quietly { current()?.let { presence.assume(it.isOnScreen()) } } }
  }

  private fun pushOpened(id: String, cold: Boolean, mayBeOld: Boolean) {
    if (NOTIFICATION !in opens) return
    val properties = mapOf("cold" to cold, "button" to false, "remote" to true)
    opened(Open(NOTIFICATION, properties, System.currentTimeMillis(), id), mayBeOld)
  }

  private fun linkOpened(address: String, activity: Activity, cold: Boolean, mayBeOld: Boolean) {
    if (LINK !in opens) return
    val at = System.currentTimeMillis()
    val id = idOf(address, activity)
    val owner = activity.javaClass.name
    // Whose domain it is and whose activity can be questions to the system.
    thread(isDaemon = true, name = "revenuehog-link") {
      quietly { LinkRules.event(address, cold, owner, ownApp)?.let { opened(Open(LINK, it, at, id), mayBeOld) } }
    }
  }

  /** Android keeps the task when it ends the process, and makes a new one when an app is opened that was closed. */
  private fun idOf(address: String, activity: Activity) = "${activity.taskId} $address"

  /**
   * What opened the app while these [names] were off is never counted. But the
   * activity keeps what it was made with, also when the system ends the
   * process, so JavaScript has to recognize it the next time.
   */
  private fun tellMissed(names: Set<String>) {
    if (names.isEmpty()) return
    main.post {
      quietly {
        val activity = current() ?: return@quietly
        val intent = activity.intent ?: return@quietly
        if (NOTIFICATION in names) Openings.pushIn(intent)?.let { missed(NOTIFICATION, it) }
        if (LINK in names) Openings.linkIn(intent)?.let { missed(LINK, idOf(it, activity)) }
      }
    }
  }

  private fun missed(name: String, id: String) {
    // Unless it came since. An app can give its activity a later intent.
    if (id != last?.id) saw(name, emptyMap(), System.currentTimeMillis(), mapOf("id" to id, "isPast" to true))
  }

  private fun opened(open: Open, mayBeOld: Boolean) {
    last = open
    tell(open, mayBeOld)
  }

  private fun tell(open: Open, mayBeOld: Boolean) {
    if (open.name in opens) saw(open.name, open.properties, open.at, mapOf("id" to open.id, "mayBeOld" to mayBeOld))
  }

  private fun saw(name: String, properties: Map<String, Any>, at: Long, more: Map<String, Any> = emptyMap()) =
      emit(EVENT, mapOf("name" to name, "properties" to properties, "at" to at.toDouble()) + more)

  private fun moved(state: String, at: Long) = emit(APP_STATE, mapOf("state" to state, "at" to at.toDouble()))

  private inline fun quietly(work: () -> Unit) {
    try {
      work()
    } catch (_: Throwable) {}
  }

  /**
   * JavaScript keeps the permission statuses, as it did before 0.12.0, and
   * knows by itself when to forget them. The rest is only needed here.
   */
  private inner class Remembered(@Volatile private var statuses: String?) : Memory {
    private val rest by lazy { app.getSharedPreferences(FILE, Context.MODE_PRIVATE) }

    override fun read(key: String): String? = if (key == STATUSES_KEY) statuses else rest.getString(key, null)

    override fun write(key: String, value: String?) {
      if (key != STATUSES_KEY) {
        rest.edit().putString(key, value).apply()
        return
      }
      statuses = value
      if (value != null) emit(STATUSES, value)
    }
  }

  /** What opened the app. The [id] tells it from others. */
  private class Open(val name: String, val properties: Map<String, Any>, val at: Long, val id: String)

  companion object {
    const val EVENT = "RevenueHogAutomaticEvent"
    const val STATUSES = "RevenueHogPermissionStatuses"
    const val APP_STATE = "RevenueHogAppState"
    private const val LINK = "rh_opened_from_link"
    private const val NOTIFICATION = "rh_notification_opened"
    private const val STATUSES_KEY = "rh_permission_statuses"
    private const val FILE = "dev.revenuehog.capture"

    /** The [token] of the first JavaScript that was [configured]. */
    private val first = AtomicReference<Any?>()

    /**
     * Which of [LINK] and [NOTIFICATION] that one asked for in time to learn
     * what opened the app, without those that were off at some time since. The
     * look at it waits for the main thread, so a reload can come first, and
     * then the next one looks.
     */
    @Volatile private var sinceLaunch = emptySet<String>()

    /** Nothing of it is stored. */
    @Volatile private var last: Open? = null
  }
}
