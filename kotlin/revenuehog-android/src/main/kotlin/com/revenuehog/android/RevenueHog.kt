package com.revenuehog.android

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.SharedPreferences
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.lang.reflect.Proxy
import java.util.Locale
import java.util.concurrent.Executors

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

    /**
     * Sends the daily open ping. Only an activity resuming counts as an open,
     * because that is the person bringing the app to the foreground; a
     * process started for a push, a job or a broadcast resumes no activity
     * and sends nothing. An app left in the background overnight is resumed,
     * not relaunched, so this also covers the next day. Registered once per
     * process and always talks to the current client; the once-per-UTC-day
     * guard makes every other resume a no-op.
     */
    private val foreground = object : Application.ActivityLifecycleCallbacks {
        override fun onActivityResumed(activity: Activity) {
            try {
                client?.sendDailyOpen()
            } catch (t: Throwable) {
                Log.d("RevenueHog", "open on resume failed: ${t.message}")
            }
        }

        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
        override fun onActivityStarted(activity: Activity) {}
        override fun onActivityPaused(activity: Activity) {}
        override fun onActivityStopped(activity: Activity) {}
        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
        override fun onActivityDestroyed(activity: Activity) {}
    }

    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }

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

    /**
     * Whether this process is showing the UI the person is using right now.
     * False for a process started for a push, a job, a broadcast or a
     * foreground service.
     */
    private fun isInForeground(): Boolean = try {
        val state = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(state)
        state.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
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
            if (off != null) {
                client = null
                offReason = off
                (app as? Application)?.unregisterActivityLifecycleCallbacks(foreground)
                runCatching { mainHandler.removeCallbacks(rollover) }
                if (options.logLevel != LogLevel.SILENT) Log.i("RevenueHog", off.message)
                return
            }
            offReason = null
            val prefs = app.getSharedPreferences("dev.revenuehog.sdk", Context.MODE_PRIVATE)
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
                store = SharedPreferencesStore(prefs),
                executor = Executors.newSingleThreadExecutor { runnable ->
                    Thread(runnable, "revenuehog").apply { isDaemon = true }
                },
                logSink = { Log.d("RevenueHog", it) },
                integrity = PlatformIntegrityService.make(app),
                isEmulator = Emulator.matches(Build.FINGERPRINT, Build.HARDWARE, Build.MODEL),
                openContext = { AndroidContext.openContext(app) },
            )
            client = created
            autoTrigger = options.enableChurnSurveyAutoTrigger
            created.start()
            // configure() runs in Application.onCreate for background starts
            // too, so the first activity resume normally sends the open. An
            // app that configures late (after a consent prompt, say) already
            // has its activity resumed and would wait for the next one, so a
            // process that is on screen right now sends it here.
            if (isInForeground()) created.sendDailyOpen()
            scheduleRollover()
            (app as? Application)?.let {
                // Unregistering first keeps a second configure() from
                // doubling the callback.
                it.unregisterActivityLifecycleCallbacks(foreground)
                it.registerActivityLifecycleCallbacks(foreground)
            }
        } catch (t: Throwable) {
            Log.d("RevenueHog", "configure failed: ${t.message}")
        }
    }

    /**
     * Tells RevenueHog who this user is. Anything reported before this call
     * (under the persisted anonymous id) is re-attributed to [userId].
     */
    @JvmStatic
    fun identify(userId: String) {
        withClient("identify") { it.identify(userId) }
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
     * 50: when 20 are waiting, about 10 seconds after the first, on [flush],
     * and on the next launch. The reserved name `onboarding_step` with
     * `step` and `index` feeds the dashboard's onboarding funnel.
     */
    @JvmStatic
    @JvmOverloads
    fun track(name: String, properties: Map<String, Any?>? = null) {
        withClient("track") { it.track(name, properties) }
    }

    /**
     * Sends in-app feedback (bug, idea, question or praise) attributed to the
     * current user, with device context added to `metadata`. [message] is
     * required (max 5000 characters); [rating] is 1 to 5. [onResult] runs on
     * the SDK's background thread with [FeedbackResult.Sent],
     * [FeedbackResult.Queued] (offline; persisted and delivered later) or
     * [FeedbackResult.Rejected].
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
            val off = offReason != null
            if (!off) Log.d("RevenueHog", "sendFeedback called before configure")
            try {
                onResult?.invoke(
                    FeedbackResult.Rejected(if (off) "off for this launch" else "not configured"),
                )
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
            if (offReason == null) {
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
            if (offReason == null) Log.d("RevenueHog", "presentChurnSurvey called before configure")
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
     * to [attributePurchase] and then to your [delegate]:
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
        val listenerInterface =
            Class.forName("com.android.billingclient.api.PurchasesUpdatedListener")
        Proxy.newProxyInstance(
            listenerInterface.classLoader,
            arrayOf(listenerInterface),
        ) { proxy, method, args ->
            when (method.name) {
                "onPurchasesUpdated" -> {
                    try {
                        (args?.getOrNull(1) as? List<*>)?.forEach { attributeReflectively(it) }
                    } catch (_: Throwable) {
                        // never break the host app's purchase flow
                    }
                    if (delegate != null) {
                        try {
                            method.invoke(delegate, *(args ?: emptyArray()))
                        } catch (_: Throwable) {
                        }
                    }
                    null
                }
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.getOrNull(0)
                "toString" -> "RevenueHog.billingListener"
                else -> null
            }
        }
    } catch (_: Throwable) {
        // Play Billing not on the classpath — hand back the delegate untouched
        delegate
    }

    private fun attributeReflectively(purchase: Any?) {
        if (purchase == null) return
        try {
            val token = purchase.javaClass.getMethod("getPurchaseToken")
                .invoke(purchase) as? String ?: return
            val productId = runCatching {
                (purchase.javaClass.getMethod("getProducts")
                    .invoke(purchase) as? List<*>)?.firstOrNull() as? String
            }.getOrNull()
            attributePurchase(token, productId)
        } catch (_: Throwable) {
        }
    }

    private inline fun withClient(name: String, work: (HogClient) -> Unit) {
        val current = client
        if (current == null) {
            // A launch that is off on purpose stays quiet after its one line.
            if (offReason == null) {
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
) : KeyValueStore {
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
