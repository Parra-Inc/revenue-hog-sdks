package com.revenuehog.android

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.view.inspector.WindowInspector
import com.revenuehog.android.capture.ActivityWatch
import com.revenuehog.android.capture.AutomaticCapture
import com.revenuehog.android.capture.GuestAccounts
import com.revenuehog.android.capture.Memory
import com.revenuehog.android.capture.Openings
import com.revenuehog.android.capture.OwnApp
import com.revenuehog.android.capture.Presence
import com.revenuehog.android.capture.StartedActivities
import com.revenuehog.android.capture.isInFront
import com.revenuehog.android.messages.MessageFiles
import com.revenuehog.android.messages.MessageHub
import com.revenuehog.android.messages.MessageNews
import com.revenuehog.android.messages.MessageThreads
import com.revenuehog.android.messages.MessagesActivity
import com.revenuehog.android.messages.MessagesModel
import java.util.Locale
import java.util.concurrent.Executor
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * RevenueHog user-level attribution. One required line, in
 * `Application.onCreate()`:
 *
 * ```kotlin
 * RevenueHog.configure(this)
 * ```
 *
 * No API key: the install proves itself once with Play Integrity and gets
 * a device token that every later request carries. Where that cannot happen
 * (an emulator, no Play Store, Play Integrity not set up for the app) the
 * SDK still works, and the server labels the data unverified.
 *
 * RevenueHog reads Google Play revenue server-side, so revenue tracking
 * never depends on this SDK. The SDK adds what the store cannot tell a
 * server: [identify] and [setAttributes] put your user IDs and attributes
 * on customer profiles, and [attributePurchase] links each Play purchase
 * to the current user.
 */
object RevenueHog {
    /**
     * This SDK's version. Every request carries it as
     * `X-RevenueHog-SDK: android/<version>`.
     */
    @JvmStatic
    val sdkVersion: String get() = SdkInfo.VERSION

    @Volatile
    private var client: HogClient? = null

    @Volatile
    private var autoTrigger = true

    /** Set when [configure] found a test or a store robot and stayed off. */
    @Volatile
    private var offReason: AutomatedRun? = null

    /** Set by [startWithoutTracking] until [configure] is called. */
    @Volatile
    private var isUntracked = false

    /** Nobody has to be told to call [configure]. */
    private val isOffOnPurpose: Boolean get() = isUntracked || offReason != null

    /** Set by [setAutomaticEventsEnabled] while there is no client to remember it. */
    @Volatile
    private var earlySwitch: Boolean? = null

    // What a process has once, however often the app calls configure().

    private val sdkThread by lazy { singleThread("revenuehog") }
    private val stateThread by lazy { singleThread("revenuehog-state") }
    private val untrackedThread by lazy { singleThread("revenuehog-untracked") }
    private val messageThreads by lazy {
        MessageThreads(singleThread("revenuehog-messages"), singleThread("revenuehog-news"), ::later)
    }

    /** Who hears what is new in the messages. */
    private val messageHub = MessageHub()

    /** What [startWithoutTracking] uses. All clients share it until then, as they share [sessions]. */
    @Volatile
    private var stopSwitch: StopSwitch? = null

    @Volatile
    private var sessions: Sessions? = null

    @Volatile
    private var messageFiles: MessageFiles? = null

    private val refusals = Refusals()

    @Volatile
    private var watchers: Watchers? = null

    /** The one of the process, as soon as something needs it. */
    @Volatile
    private var presence = Presence()

    @Volatile
    private var launch: Launch? = null

    /** Main thread only. */
    private var activities = StartedActivities()

    /** Runs one task after the other, on a thread that is gone while there is nothing to do. */
    private fun singleThread(name: String): Executor =
        ThreadPoolExecutor(1, 1, 5, TimeUnit.SECONDS, LinkedBlockingQueue<Runnable>()) { runnable ->
            Thread(runnable, name).apply { isDaemon = true }
        }.apply { allowCoreThreadTimeOut(true) }

    /**
     * Sends the daily open ping and counts sessions. Only an activity resuming
     * counts as an open, because that is the person bringing the app to the
     * foreground; a process started for a push, a job or a broadcast resumes
     * no activity and sends nothing. An app left in the background overnight
     * is resumed, not relaunched, so this also covers the next day. A session
     * lasts as long as any activity is started. Registered once per process
     * and always talks to the current client; the once-per-UTC-day guard makes
     * every other resume a no-op.
     */
    private val foreground = object : Application.ActivityLifecycleCallbacks {
        override fun onActivityResumed(activity: Activity) {
            quietly { launch?.resumed(SystemClock.elapsedRealtime()) }
            quietly { moved(activities.shown(activity)) }
            quietly { client?.sendDailyOpen() }
        }

        override fun onActivityStarted(activity: Activity) = quietly { moved(activities.shown(activity)) }
        override fun onActivityPaused(activity: Activity) {
            launch?.paused()
            quietly { moved(activities.shown(activity)) }
        }

        override fun onActivityStopped(activity: Activity) =
            quietly { moved(activities.stopped(activity, activity.isChangingConfigurations)) }
        override fun onActivityDestroyed(activity: Activity) =
            quietly { moved(activities.destroyed(activity.isChangingConfigurations)) }

        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
            launch?.created()
        }

        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
    }

    private fun moved(change: StartedActivities.Change) {
        when (change) {
            StartedActivities.Change.FOREGROUND -> client?.enteredForeground()
            StartedActivities.Change.BACKGROUND -> client?.enteredBackground()
            StartedActivities.Change.NONE -> {}
        }
    }

    /** What sees automatic events for one client, without the app's help. Any thread may call it. */
    private class Watchers(val capture: AutomaticCapture, private val activityWatches: Map<ActivityWatch, Set<String>>) {
        private var isClosed = false

        /** These have to see the first activity being created, so nobody waits for the switch to be read. */
        @Synchronized
        fun startEarly() {
            if (!isClosed) activityWatches.keys.forEach { it.start() }
        }

        @Synchronized
        fun start(isWanted: (String) -> Boolean) {
            if (isClosed) return
            for ((watch, names) in activityWatches) if (names.any(isWanted)) watch.start() else watch.stop()
            capture.start(AutomaticCapture.Group.values().filterTo(HashSet()) { it.names.any(isWanted) })
        }

        @Synchronized
        fun stop(forget: Boolean = true) {
            activityWatches.keys.forEach { it.stop() }
            capture.stop(forget)
        }

        /**
         * Another client takes over. What this one knew stays, for the next to
         * compare with, and a start that is still on its way comes too late.
         */
        @Synchronized
        fun close() {
            if (!isClosed) stop(forget = false)
            isClosed = true
        }
    }

    /**
     * Tells a new client that the app is on screen already. An app that
     * configures late has its activity started, and nothing is going to start
     * for a while. Before Android 10 nobody can ask for it, so the session
     * begins there with the first pause or resume.
     */
    private fun catchUp(created: HogClient) {
        mainHandler.post {
            quietly {
                if (activities.onScreen) {
                    created.enteredForeground()
                } else if (Build.VERSION.SDK_INT >= 29 && WindowInspector.getGlobalWindowViews().any(::isVisibleActivity)) {
                    moved(activities.assumeShown())
                }
                if (activities.onScreen) presence.assume(onScreen = true)
            }
        }
    }

    private fun isVisibleActivity(window: View): Boolean =
        window.windowVisibility == View.VISIBLE &&
            (window.layoutParams as? WindowManager.LayoutParams)?.type == WindowManager.LayoutParams.TYPE_BASE_APPLICATION

    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }

    /** Runs [task] on the main thread after so many ms. The result calls it off. */
    private fun later(delayMs: Long, task: () -> Unit): () -> Unit {
        val runnable = Runnable { quietly(task) }
        mainHandler.postDelayed(runnable, delayMs)
        return { mainHandler.removeCallbacks(runnable) }
    }

    /** For what the app hears about messages, which it mostly shows. */
    private fun onMain(task: () -> Unit) {
        mainHandler.post { quietly(task) }
    }

    /**
     * Sends the open ping for a new UTC day to an app that stayed in the
     * foreground across midnight, where no activity resumes. Handler delays
     * do not advance in deep sleep; the timer then fires late and the day
     * guard decides.
     */
    private val rollover = object : Runnable {
        override fun run() {
            try {
                if (isInForeground()) client?.sendDailyOpen()
            } catch (t: Throwable) {
                Log.d("RevenueHog", "open at day rollover failed: ${t.message}")
            }
            scheduleRollover()
        }
    }

    private fun scheduleRollover() {
        try {
            mainHandler.removeCallbacks(rollover)
            mainHandler.postDelayed(rollover, DayRollover.delayMs(System.currentTimeMillis(), Math.random()))
        } catch (t: Throwable) {
            Log.d("RevenueHog", "day rollover not scheduled: ${t.message}")
        }
    }

    private fun isInForeground(): Boolean = try {
        isInFront()
    } catch (t: Throwable) {
        false
    }

    /**
     * Sets up the SDK. Call once, as early as possible. Never throws.
     *
     * Under an instrumented test, Robolectric, Firebase Test Lab or a monkey
     * the SDK stays off and sends nothing, unless [Options.enableInTests]
     * says otherwise.
     */
    @JvmStatic
    @JvmOverloads
    fun configure(context: Context, options: Options = Options()) {
        try {
            val app = context.applicationContext
            val off = AutomatedRun.detect(AutomatedRun.liveSignals(app), options.enableInTests)
            watchers?.close()
            watchers = null
            isUntracked = false
            if (off != null) {
                offReason = off
                letGo(app)
                if (options.logLevel != LogLevel.SILENT) Log.i("RevenueHog", off.message)
                return
            }
            offReason = null
            val stop = stopSwitch ?: StopSwitch().also { stopSwitch = it }
            val store = StoppableStore(settings(app), stop)
            val inFront = isInForeground()
            if (launch == null) {
                launch = Launch(fromTheStart = !hasWindows(), inFront = inFront && context !is Activity) { tick, startedInFront ->
                    watchers?.capture?.launched(tick, startedInFront)
                }
            }
            val watching = (app as? Application)?.let { watchers(it, options, store) }
            val created = HogClient(
                options = options,
                device = DeviceInfo(
                    bundleId = app.packageName ?: "unknown",
                    platform = "android",
                    osVersion = Build.VERSION.RELEASE,
                    deviceModel = Build.MODEL,
                    locale = Locale.getDefault().toString(),
                    appVersion = runCatching {
                        @Suppress("DEPRECATION")
                        app.packageManager.getPackageInfo(app.packageName, 0).versionName
                    }.getOrNull(),
                    debuggable = (app.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0,
                    buildNumber = AndroidContext.buildNumber(app),
                    deviceClass = AndroidContext.deviceClass(app),
                    installSource = AndroidContext.installSource(app),
                ),
                store = store,
                transport = StoppableTransport(HttpUrlConnectionTransport(), stop),
                executor = sdkThread,
                logSink = { Log.d("RevenueHog", it) },
                integrity = PlatformIntegrityService.make(app),
                isEmulator = Emulator.matches(Build.FINGERPRINT, Build.HARDWARE, Build.MODEL),
                openContext = { AndroidContext.openContext(app) },
                stateExecutor = stateThread,
                elapsed = { SystemClock.elapsedRealtime() },
                sessions = sessions ?: Sessions(store, { System.currentTimeMillis() }).also { sessions = it },
                refusals = refusals,
                onAutomaticEvents = { enabled ->
                    if (enabled) watching?.start { name -> client?.mayRecord(name) != false } else watching?.stop()
                },
                app = OwnApp.of(app),
                guestAccount = { GuestAccounts.isGuest(it) },
                messageFiles = messageFiles ?: MessageFiles.of(app).until(stop).also { messageFiles = it },
                messageHub = messageHub,
                messageThreads = messageThreads,
                isInFront = ::isInForeground,
            )
            client?.retire()
            watchers = watching
            client = created
            watching?.startEarly()
            autoTrigger = options.enableChurnSurveyAutoTrigger
            earlySwitch?.let { created.setAutomaticEventsEnabled(it) }
            earlySwitch = null
            created.start()
            // configure() runs in Application.onCreate for background starts
            // too, so the first activity resume normally sends the open. An
            // app that configures late (after a consent prompt, say) already
            // has its activity resumed and would wait for the next one, so a
            // process that is on screen right now sends it here.
            if (inFront) created.sendDailyOpen()
            scheduleRollover()
            (app as? Application)?.let {
                // Unregistering first keeps a second configure() from
                // doubling the callback.
                it.unregisterActivityLifecycleCallbacks(foreground)
                it.registerActivityLifecycleCallbacks(foreground)
                catchUp(created)
            }
        } catch (t: Throwable) {
            Log.d("RevenueHog", "configure failed: ${t.message}")
        }
    }

    /**
     * Starts the SDK for somebody who must not be tracked, for example a child or
     * a person who said no. Call it instead of [configure], at every launch. Never
     * throws.
     *
     * No user, no install ID, no Play Integrity, no automatic events. Once per
     * install it sends the package name and the platform, so that RevenueHog can
     * count how many installs are not tracked. That request names neither the
     * device nor the person, and not the reason.
     *
     * If the SDK is running, it stops: what it has not sent is thrown away, and
     * its IDs and caches are erased from the device. A request that is on its way
     * already arrives. What the server knows from before stays there.
     *
     * Every other call does nothing from then on. Purchases are not affected, and
     * [billingListener] still passes everything on to your listener. [configure]
     * starts tracking, with a new install ID.
     *
     * Of [options], only `baseUrl`, `logLevel` and `enableInTests` matter here.
     * In a test nothing is sent, as with [configure].
     */
    @JvmStatic
    @JvmOverloads
    fun startWithoutTracking(context: Context, options: Options = Options()) {
        // First of all, so that nothing goes out whatever fails below.
        val previous = client
        isUntracked = true
        client = null
        stopSwitch?.stop()
        stopSwitch = null
        sessions = null
        messageFiles = null
        previous?.retire()
        messageHub.forgetDrafts()
        messageHub.tell(MessageNews())
        try {
            val app = context.applicationContext
            quietly { watchers?.close() }
            watchers = null
            letGo(app)
            offReason = AutomatedRun.detect(AutomatedRun.liveSignals(app), options.enableInTests)
            // A test that never started the SDK has nothing of it either.
            if (offReason != null && previous == null) return
            val log = Logger(options.logLevel) { Log.d("RevenueHog", it) }
            val install = UntrackedInstall(options.baseUrl, app.packageName ?: "unknown", settings(app), MessageFiles.of(app), log)
            // At every launch, because an earlier one may have tracked.
            install.erase()
            if (offReason != null) return
            log.info("started without tracking")
            // One after the other, or two calls would both count.
            untrackedThread.execute(install::report)
        } catch (t: Throwable) {
            Log.d("RevenueHog", "startWithoutTracking failed: ${t.message}")
        }
    }

    private fun settings(app: Context) =
        SharedPreferencesStore(app.getSharedPreferences("dev.revenuehog.sdk", Context.MODE_PRIVATE))

    /** No client any more, and nobody who would tell one what happens. */
    private fun letGo(app: Context) {
        client?.retire()
        client = null
        (app as? Application)?.unregisterActivityLifecycleCallbacks(foreground)
        activities = StartedActivities()
        runCatching { mainHandler.removeCallbacks(rollover) }
    }

    /** They report to whichever client is current. */
    private fun watchers(app: Application, options: Options, store: KeyValueStore): Watchers {
        val groups = if (options.enableAutomaticEvents) options.automaticEvents else emptySet()
        val capture = AutomaticCapture(
            app,
            groups = AutomaticCapture.Group.of(groups.flatMap { it.names.asList() }),
            memory = object : Memory {
                override fun read(key: String): String? = store.get(key)
                override fun write(key: String, value: String?) = store.put(key, value)
            },
            report = { name, properties, at -> client?.recordCaptured(name, properties, at) },
        )
        val opens = AutomaticEvent.NOTIFICATIONS in groups || AutomaticEvent.LINKS in groups
        return Watchers(
            capture,
            buildMap {
                if (opens) put(openings(app), setOf(AutomaticGate.NOTIFICATION_OPENED, AutomaticGate.LINK_OPENED))
                if (AutomaticEvent.SCREENS in groups) put(ScreenWatch(app) { client }, setOf(AutomaticGate.SCREENS))
            },
        )
    }

    private fun openings(app: Application): Openings {
        presence = Presence.of(app)
        return Openings(
            app,
            presence,
            pushOpened = { _, cold, _ -> client?.notificationOpened(cold, remote = true, button = false) },
            linkOpened = { address, activity, cold, _ -> client?.openedFromLink(address, cold, activity.javaClass.name) },
        )
    }

    /** Whether something of the app has been on screen in this process. Before Android 10 nobody can ask. */
    private fun hasWindows(): Boolean =
        Build.VERSION.SDK_INT >= 29 && WindowInspector.getGlobalWindowViews().isNotEmpty()

    /**
     * Tells RevenueHog who this user is. Anything reported before this call
     * (under the persisted anonymous id) is re-attributed to [userId].
     *
     * One person should have one ID here. Call [reset] when somebody signs out.
     * If your app also gives an ID to people who have not signed in, pass
     * `isGuest`. A text that is no ID, such as `"null"`, is ignored.
     */
    @JvmStatic
    fun identify(userId: String) {
        withClient("identify") { it.identify(userId) }
    }

    /**
     * Tells RevenueHog who this user is, in an app that also gives an ID to
     * people who have not signed in. [isGuest] says whether this is such an ID.
     * When that person signs in, the next ID takes over everything from the
     * guest, and RevenueHog counts one user.
     *
     * The anonymous accounts of Firebase Authentication and the anonymous IDs
     * of RevenueCat and Superwall are recognized without this. When a guest
     * account becomes a real one and keeps its ID, call [identify] with that ID
     * again.
     */
    @JvmStatic
    fun identify(userId: String, isGuest: Boolean) {
        withClient("identify") { it.identify(userId, Guest.of(isGuest)) }
    }

    /**
     * Tells RevenueHog who this user is, in an app that has identity
     * verification switched on in the dashboard. [userHash] is what your server
     * signed: the HMAC-SHA256 of [userId] with the app's signing secret, in hex.
     * RevenueHog ignores an ID or user properties that come without it, because
     * it does not verify Android installs. The SDK remembers it for this user,
     * so later calls can leave it out.
     */
    @JvmStatic
    @JvmOverloads
    fun identify(userId: String, userHash: String?, isGuest: Boolean? = null) {
        withClient("identify") { it.identify(userId, isGuest?.let(Guest::of), userHash = userHash) }
    }

    /** Attaches flat string key/values to the current user's profile. */
    @JvmStatic
    fun setAttributes(attributes: Map<String, String>) {
        withClient("setAttributes") { it.setAttributes(attributes) }
    }

    /**
     * Sets typed user properties the dashboard can split by, for example
     * `mapOf("cook_frequency" to "daily", "sells_on" to listOf("app_store", "stripe"))`.
     * Keys follow event-name rules (snake_case, no `rh_`). Values are strings,
     * numbers, booleans or lists of strings; `null` clears that key. Up to 20
     * per call and 32 distinct keys per app; the server drops extra keys.
     * Retried and queued offline like other requests.
     */
    @JvmStatic
    fun setUserProperties(properties: Map<String, Any?>) {
        withClient("setUserProperties") { it.setUserProperties(properties) }
    }

    /**
     * Links a purchase to the current user. Pass the Play Billing
     * `purchaseToken`, which every Play event for the subscription carries,
     * so the purchase joins its Google Play customer in RevenueHog.
     */
    @JvmStatic
    @JvmOverloads
    fun attributePurchase(purchaseToken: String, productId: String? = null) {
        withClient("attributePurchase") { it.attributePurchase(purchaseToken, productId) }
    }

    /**
     * This install's id: an uppercase UUID string, minted on first use and
     * unchanged by [reset]. `null` before [configure]. Pass it as Play
     * Billing's `setObfuscatedAccountId` or wherever you need a stable
     * per-install key.
     */
    @JvmStatic
    val installId: String?
        get() = try {
            client?.installId()
        } catch (_: Throwable) {
            null
        }

    /** Forgets the current user (call on logout); issues a fresh anonymous id. */
    @JvmStatic
    fun reset() {
        withClient("reset") { it.reset() }
    }

    /** Sends buffered events and retries anything sitting in the offline queue. */
    @JvmStatic
    fun flush() {
        withClient("flush") { it.flush() }
    }

    /**
     * Records a funnel milestone such as `onboarding_completed`. Names are
     * snake_case, start with a letter, at most 48 characters, and may not
     * start with `rh_` (invalid names are dropped with a warning).
     * [properties] is a small flat map of strings, numbers and booleans (2 KB
     * of JSON at most). Events are persisted and sent in batches of up to
     * 50: when 20 are waiting, about 10 seconds after the first, when the app
     * goes to the background, on [flush], and on the next launch. The reserved
     * name `onboarding_step` with `step` and `index` feeds the dashboard's
     * onboarding funnel.
     */
    @JvmStatic
    @JvmOverloads
    fun track(name: String, properties: Map<String, Any?>? = null) {
        withClient("track") { it.track(name, properties) }
    }

    /**
     * Turns everything the SDK records by itself on or off (see
     * [AutomaticEvent]). Kept across launches until the next call. `false`
     * also throws away what was recorded and not sent yet, so call it when a
     * person withdraws their consent. An app that asks for consent first calls
     * it with `false` before [configure], and with `true` once the person
     * agrees. It cannot turn on what [Options.enableAutomaticEvents] or
     * [Options.automaticEvents] leaves out.
     */
    @JvmStatic
    fun setAutomaticEventsEnabled(enabled: Boolean) {
        val current = client
        if (current == null) {
            earlySwitch = enabled
        } else {
            quietly { current.setAutomaticEventsEnabled(enabled) }
        }
    }

    /**
     * Call it right before `launchReviewFlow`. The SDK then records whether
     * the rating prompt appeared in the next 10 seconds, and how long it
     * stayed. Google tells nobody the stars, or whether they were sent.
     */
    @JvmStatic
    fun reviewPromptRequested() {
        withClient("reviewPromptRequested") { watchers?.capture?.reviewPromptRequested() }
    }

    /**
     * Call it right before `launchBillingFlow`. Pass the product ID: a cancel
     * or a failure in the next 30 minutes is then recorded for that product.
     */
    @JvmStatic
    @JvmOverloads
    fun purchaseStarted(productId: String? = null) {
        withClient("purchaseStarted") { it.purchaseStarted(productId) }
    }

    /**
     * The person backed out of the purchase sheet. [billingListener] records
     * that by itself, so call this only when you do not use it. Without a
     * product ID the one of the last [purchaseStarted] fills in.
     */
    @JvmStatic
    @JvmOverloads
    fun purchaseCancelled(productId: String? = null) {
        withClient("purchaseCancelled") { it.purchaseAnswered(productId, BillingListener.USER_CANCELED) }
    }

    /**
     * A purchase failed. [responseCode] is what Play Billing's
     * `BillingResult.getResponseCode()` returned; a cancel among the codes is
     * recorded as a cancel, and `OK` not at all. [billingListener] records
     * failures by itself, also the ones `launchBillingFlow` returns, so call
     * this only when you do not use it.
     */
    @JvmStatic
    @JvmOverloads
    fun purchaseFailed(productId: String? = null, responseCode: Int) {
        withClient("purchaseFailed") { it.purchaseAnswered(productId, responseCode) }
    }

    /** The person restored their purchases: [ok] says whether it worked. */
    @JvmStatic
    fun restoreFinished(ok: Boolean) {
        withClient("restoreFinished") { it.recordAutomatic("rh_restore_finished", mapOf("ok" to ok)) }
    }

    /** Call it when you send a person to Google Play's subscription page. */
    @JvmStatic
    fun manageSubscriptionOpened() {
        withClient("manageSubscriptionOpened") { it.recordAutomatic(AutomaticGate.SUBSCRIPTION_OPENED) }
    }

    /**
     * Says which screen is showing, when [AutomaticEvent.SCREENS] is on. Call
     * it for screens that are not activities: a destination in Compose, a
     * fragment. For an activity it replaces the name of the class.
     *
     * [name] has to be a fixed word of yours, at most 60 characters and at
     * most 30 different ones a day. Never a title a person typed, a name or
     * an ID.
     */
    @JvmStatic
    fun screen(name: String) {
        withClient("screen") { it.screen(name) }
    }

    /** A sign-in ended. Android tells nobody about sign-ins, so the app has to. */
    @JvmStatic
    fun signInFinished(provider: SignInProvider, result: SignInResult) {
        withClient("signInFinished") {
            it.recordAutomatic("rh_sign_in_finished", mapOf("provider" to provider.wire, "result" to result.wire))
        }
    }

    /**
     * Somebody opened the app from a notification that it built itself. Call
     * it where the activity gets the intent of the notification, in `onCreate`
     * or `onNewIntent`. A push that Firebase shows by itself is seen without
     * it, and a second report within 5 seconds does not count. Only an activity
     * that does not come from AndroidX, like Flutter's, needs it for those too:
     * in `onNewIntent`, when `intent.hasExtra("google.message_id")`.
     *
     * Say what you know: [remote] is `true` for a push from a server and
     * `false` for one the app scheduled itself, and [button] is `true` when it
     * was opened with one of its buttons.
     */
    @JvmStatic
    @JvmOverloads
    fun notificationOpened(remote: Boolean? = null, button: Boolean? = null) {
        withClient("notificationOpened") {
            it.notificationOpened(presence.isCold(SystemClock.elapsedRealtime()), remote, button)
        }
    }

    /**
     * A link opened the app. Only an activity that does not come from AndroidX
     * needs it, and only in its `onNewIntent`: pass `intent.data`. Everything
     * else is seen without it. Of the link only the domain is kept, when it is
     * one of the app's own, and `utm_source` and `utm_campaign`. Only a short
     * link on one of the app's own link domains in RevenueHog is also counted
     * as such.
     */
    @JvmStatic
    fun openedFromLink(uri: Uri?) {
        withClient("openedFromLink") {
            val tick = SystemClock.elapsedRealtime()
            if (uri != null && !presence.isInUse(tick)) it.openedFromLink(uri.toString(), presence.isCold(tick))
        }
    }

    /**
     * Sends in-app feedback (bug, idea, question or praise) attributed to the
     * current user, with device context added to `metadata`. [message] is
     * required (max 5000 characters); [rating] is 1 to 5. [onResult] runs on
     * the SDK's background thread with [FeedbackResult.Sent],
     * [FeedbackResult.Queued] (offline; persisted and delivered later) or
     * [FeedbackResult.Rejected].
     *
     * Your team can answer, and the person reads that on the screen of
     * [presentMessages].
     */
    @JvmStatic
    @JvmOverloads
    fun sendFeedback(
        kind: FeedbackKind,
        message: String,
        rating: Int? = null,
        data: Map<String, Any?>? = null,
        metadata: Map<String, Any?>? = null,
        onResult: ((FeedbackResult) -> Unit)? = null,
    ) {
        val current = client
        if (current == null) {
            if (!isOffOnPurpose) Log.d("RevenueHog", "sendFeedback called before configure")
            try {
                onResult?.invoke(FeedbackResult.Rejected(whyNot))
            } catch (_: Throwable) {
            }
            return
        }
        try {
            current.sendFeedback(kind, message, rating, data, metadata, onResult)
        } catch (t: Throwable) {
            Log.d("RevenueHog", "swallowed: ${t.message}")
        }
    }

    /** Why there is no client. */
    private val whyNot: String
        get() = when {
            isUntracked -> "started without tracking"
            offReason != null -> "off for this launch"
            else -> "not configured"
        }

    // ── messages ────────────────────────────────────────────────────────────

    /**
     * Shows the messages between the person and your team, on a screen of its
     * own. For your own navigation there is [MessagesView], and for a button that
     * opens it [revenueHogUnreadBadge].
     */
    @JvmStatic
    @JvmOverloads
    fun presentMessages(context: Context, options: MessagesOptions = MessagesOptions()) {
        withClient("presentMessages") { MessagesActivity.start(context, options) }
    }

    /**
     * The threads of the person who uses the app, the one with the newest message
     * first. Asks the server. [onResult] runs on the main thread.
     *
     * They are the ones that were begun on this device, and with a `userHash`
     * (see [identify]) those of the same user on other devices.
     */
    @JvmStatic
    fun messageThreads(onResult: (MessagesResult<List<MessageThread>>) -> Unit) {
        val current = clientOrWarning("messageThreads")
            ?: return onMain { onResult(MessagesResult.Failure(MessagesError.NOT_RUNNING)) }
        current.withMessages { threads { onMain { onResult(it) } } }
    }

    /**
     * The messages of a thread, the oldest first, with the ones that are still on
     * their way. Asks the server for what is new. [onResult] runs on the main
     * thread.
     */
    @JvmStatic
    fun messages(threadId: String, onResult: (MessagesResult<List<ThreadMessage>>) -> Unit) {
        val current = clientOrWarning("messages")
            ?: return onMain { onResult(MessagesResult.Failure(MessagesError.NOT_RUNNING)) }
        current.withMessages { messages(threadId) { onMain { onResult(it) } } }
    }

    /**
     * Sends a message to the team, in a thread or, without one, as the first of a
     * new one. At most 5,000 characters. [kind] is for the first message only.
     *
     * What cannot be sent now is written down, and the SDK tries again after a
     * moment and whenever the app is opened, for a week. [onResult] runs on the
     * main thread.
     */
    @JvmStatic
    @JvmOverloads
    fun sendMessage(
        text: String,
        threadId: String? = null,
        kind: FeedbackKind? = null,
        onResult: ((SendMessageResult) -> Unit)? = null,
    ) {
        val current = clientOrWarning("sendMessage")
            ?: return onMain { onResult?.invoke(SendMessageResult.Rejected(whyNot)) }
        current.withMessages { send(text, threadId, kind) { onMain { onResult?.invoke(it) } } }
    }

    /**
     * Says that the person has seen everything in a thread. The unread number goes
     * down at once, and the team sees how far they have read.
     */
    @JvmStatic
    fun markSeen(threadId: String) {
        withClient("markSeen") { it.withMessages { markSeen(threadId) } }
    }

    /**
     * How many messages of the team were never on the screen. [listener] gets the
     * number now and at each change, on the main thread, until you close what this
     * returns:
     *
     * ```kotlin
     * val unread = RevenueHog.unreadMessages { count -> badge.text = "$count" }
     * // in onDestroy():
     * unread.close()
     * ```
     *
     * The SDK asks for news when the app is opened, if this person wrote or got an
     * answer in the last 60 days, and while the screen is open.
     */
    @JvmStatic
    fun unreadMessages(listener: (Int) -> Unit): AutoCloseable {
        messageHub.use()
        client?.withMessages { startUsing() }
        var isOver = false
        val stop = messageHub.unread { count -> onMain { if (!isOver) listener(count) } }
        return AutoCloseable {
            isOver = true
            stop()
        }
    }

    internal val isRunning: Boolean get() = client != null

    /** What a screen with the messages needs. */
    internal fun messagesModel() = MessagesModel(messageHub, { client }, ::onMain, ::later, SystemClock::elapsedRealtime)

    private fun clientOrWarning(name: String): HogClient? {
        if (client == null) withClient(name) { }
        return client
    }

    /**
     * Which SKUs this install's paywall should offer for [entitlement], as
     * an ORDERED list the RevenueHog dashboard controls (and can A/B test)
     * without an app update. Never fails: fresh cache, then a short network
     * fetch, then stale cache, then your compiled-in [fallback] list — the
     * paywall is the money path and can never come back empty.
     *
     * Call it when the paywall is about to show, render the SKUs in the
     * returned order, and call [paywallShown] once it is on screen.
     * [onResult] runs on the SDK's background thread — hop to the main
     * thread before touching views. [forceVariant] is QA-only: the server
     * previews it for debuggable builds and records nothing either way.
     */
    @JvmStatic
    @JvmOverloads
    fun paywall(
        entitlement: String,
        fallback: List<String>,
        forceVariant: String? = null,
        onResult: (Paywall) -> Unit,
    ) {
        val current = client
        if (current == null) {
            if (!isOffOnPurpose) {
                Log.d("RevenueHog", "paywall called before configure, serving the compiled-in fallback")
            }
            try {
                onResult(Paywall.fallback(entitlement, fallback))
            } catch (_: Throwable) {
            }
            return
        }
        try {
            current.paywall(entitlement, fallback, forceVariant, onResult)
        } catch (t: Throwable) {
            Log.d("RevenueHog", "swallowed: ${t.message}")
            try {
                onResult(Paywall.fallback(entitlement, fallback))
            } catch (_: Throwable) {
            }
        }
    }

    /**
     * Reports that a paywall actually APPEARED, with the product ids that
     * really rendered (after billing product loading). Keeps prefetched-
     * but-never-shown paywalls out of experiment denominators. No-op
     * outside an experiment.
     */
    @JvmStatic
    fun paywallShown(paywall: Paywall, rendered: List<String>) {
        withClient("paywallShown") { it.paywallShown(paywall, rendered) }
    }

    /**
     * Shows the churn survey now, over [activity]. Call it right before
     * opening subscription management. Respects the dashboard switch,
     * sampling and the once-per-90-days cap; [onResult] (main thread) gets
     * [ChurnSurveyResult.NotShown] when any of them says no. The answer, or
     * the skip, is recorded automatically.
     */
    @JvmStatic
    @JvmOverloads
    fun presentChurnSurvey(
        activity: Activity,
        productId: String? = null,
        onResult: ((ChurnSurveyResult) -> Unit)? = null,
    ) {
        val current = client
        if (current == null) {
            if (!isOffOnPurpose) Log.d("RevenueHog", "presentChurnSurvey called before configure")
            onResult?.invoke(ChurnSurveyResult.NotShown)
            return
        }
        present(current, activity, automatic = false, productId = productId, onResult = onResult)
    }

    /**
     * Auto trigger: pass the Play Billing `Purchase` objects from
     * `queryPurchasesAsync` (read reflectively, no Billing dependency). The
     * first time a subscription shows `isAutoRenewing == false`, the survey
     * appears once for that cancellation. A purchase that renews again
     * resets, so a later cancel asks again.
     */
    @JvmStatic
    fun checkPurchasesForChurn(activity: Activity, purchases: List<*>) {
        val current = client ?: return
        if (!autoTrigger) return
        try {
            val renewals = purchases.mapNotNull { p ->
                if (p == null) return@mapNotNull null
                val token = runCatching { p.javaClass.getMethod("getPurchaseToken").invoke(p) as? String }.getOrNull()
                val renewing = runCatching { p.javaClass.getMethod("isAutoRenewing").invoke(p) as? Boolean }.getOrNull()
                val product = runCatching {
                    (p.javaClass.getMethod("getProducts").invoke(p) as? List<*>)?.firstOrNull() as? String
                }.getOrNull()
                if (token == null || renewing == null) null else Triple(token, renewing, product)
            }
            autoRenewChanged(activity, current, renewals)
        } catch (t: Throwable) {
            Log.d("RevenueHog", "swallowed: ${t.message}")
        }
    }

    /**
     * Same as [checkPurchasesForChurn] for apps that track renewal state
     * themselves: report one subscription's auto-renew state.
     */
    @JvmStatic
    @JvmOverloads
    fun autoRenewChanged(activity: Activity, purchaseToken: String, willAutoRenew: Boolean, productId: String? = null) {
        val current = client ?: return
        if (!autoTrigger) return
        autoRenewChanged(activity, current, listOf(Triple(purchaseToken, willAutoRenew, productId)))
    }

    private fun autoRenewChanged(activity: Activity, current: HogClient, renewals: List<Triple<String, Boolean, String?>>) {
        current.claimNewlyCancelled(renewals.map { it.first to it.second }) { fresh ->
            if (fresh == null) return@claimNewlyCancelled
            val productId = renewals.firstOrNull { it.first == fresh }?.third
            present(current, activity, automatic = true, productId = productId) { result ->
                if (result != ChurnSurveyResult.NotShown) current.markChurnHandled(fresh)
            }
        }
    }

    private fun present(
        current: HogClient,
        activity: Activity,
        automatic: Boolean,
        productId: String?,
        onResult: ((ChurnSurveyResult) -> Unit)?,
    ) {
        val main = Handler(Looper.getMainLooper())
        fun deliver(result: ChurnSurveyResult) {
            try {
                onResult?.invoke(result)
            } catch (_: Throwable) {
            }
        }
        current.churnSurvey(automatic) { survey ->
            main.post {
                if (survey == null || activity.isFinishing) {
                    deliver(ChurnSurveyResult.NotShown)
                    return@post
                }
                try {
                    current.churnSurveyShown()
                    ChurnSurveyDialog.show(activity, survey) { result ->
                        current.submitChurnSurvey(survey, result, productId)
                        deliver(result)
                    }
                } catch (t: Throwable) {
                    Log.d("RevenueHog", "swallowed: ${t.message}")
                    deliver(ChurnSurveyResult.NotShown)
                }
            }
        }
    }

    /**
     * Optional Play Billing helper. If the host app ships
     * `com.android.billingclient` (the SDK itself does NOT depend on it),
     * this returns a `PurchasesUpdatedListener` that forwards every purchase
     * to [attributePurchase], records a cancelled or failed one (see
     * [AutomaticEvent.PURCHASES]) and then calls your [delegate]:
     *
     * ```kotlin
     * val listener = RevenueHog.billingListener(myListener) as PurchasesUpdatedListener
     * BillingClient.newBuilder(context).setListener(listener) …
     * ```
     *
     * Built with reflection so this SDK stays dependency-free. If Play
     * Billing isn't on the classpath, returns [delegate] unchanged.
     */
    @JvmStatic
    @JvmOverloads
    fun billingListener(delegate: Any? = null): Any? = try {
        BillingListener.create(
            delegate,
            onPurchase = ::attributePurchase,
            onResult = { responseCode -> withClient("billingListener") { it.purchaseAnswered(null, responseCode, PurchaseEnds.Source.LISTENER) } },
        )
    } catch (_: Throwable) {
        // Play Billing is not on the classpath: hand back the delegate untouched
        delegate
    }

    /** Nothing in here may ever reach the app. */
    private inline fun quietly(work: () -> Unit) {
        try {
            work()
        } catch (t: Throwable) {
            Log.d("RevenueHog", "swallowed: ${t.message}")
        }
    }

    private inline fun withClient(name: String, work: (HogClient) -> Unit) {
        val current = client
        if (current == null) {
            // A launch that is off on purpose stays quiet after its one line.
            if (!isOffOnPurpose) {
                Log.d("RevenueHog", "$name called before configure, call RevenueHog.configure(context) first")
            }
            return
        }
        try {
            work(current)
        } catch (t: Throwable) {
            Log.d("RevenueHog", "swallowed: ${t.message}")
        }
    }
}

internal class SharedPreferencesStore(
    private val prefs: SharedPreferences,
) : ErasableStore {
    override fun eraseAllBut(keys: Set<String>) {
        try {
            prefs.edit().apply { (prefs.all.keys - keys).forEach(::remove) }.apply()
        } catch (_: Throwable) {
        }
    }

    override fun get(key: String): String? = try {
        prefs.getString(key, null)
    } catch (_: Throwable) {
        null
    }

    override fun put(key: String, value: String?) {
        try {
            prefs.edit().apply {
                if (value == null) remove(key) else putString(key, value)
            }.apply()
        } catch (_: Throwable) {
        }
    }
}
