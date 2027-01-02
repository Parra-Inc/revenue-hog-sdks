package com.revenuehog.android

import com.revenuehog.android.capture.LinkRules
import com.revenuehog.android.capture.OwnApp
import com.revenuehog.android.capture.ShortLink
import com.revenuehog.android.messages.AccessKey
import com.revenuehog.android.messages.MessageFiles
import com.revenuehog.android.messages.MessageHost
import com.revenuehog.android.messages.MessageHub
import com.revenuehog.android.messages.MessageThreads
import com.revenuehog.android.messages.Messages
import com.revenuehog.android.messages.Turns
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.abs

/**
 * All SDK state and networking. Every public entry point runs on [executor]
 * (a single background thread in production) and swallows every failure, so
 * nothing here ever crashes the host app. Two things run elsewhere: Play
 * Integrity enrollment on [enrollmentExecutor], so requests can wait for it
 * against a deadline, and the few writes that cannot wait for the network on
 * [stateExecutor].
 */
internal class HogClient(
    private val options: Options,
    private val device: DeviceInfo,
    private val store: KeyValueStore,
    transport: Transport = HttpUrlConnectionTransport(),
    private val executor: Executor,
    /** ms before retry n (0-indexed). Tests inject `{ 0 }`. */
    private val backoffMs: (Int) -> Long = { attempt -> 500L shl attempt },
    private val sleep: (Long) -> Unit = { Thread.sleep(it) },
    logSink: ((String) -> Unit)? = null,
    /** Wall clock in ms. Tests inject a fixed one. */
    private val now: () -> Long = { System.currentTimeMillis() },
    /** How long a tracked event may wait before its batch goes out. Negative disables the timer. */
    private val eventFlushDelayMs: Long = 10_000,
    /** Runs a task after a delay, off the SDK thread. Tests inject a no-op or an immediate one. */
    private val scheduler: (Long, () -> Unit) -> Unit = { delay, task ->
        Thread({
            try {
                Thread.sleep(delay)
                task()
            } catch (_: Throwable) {
            }
        }, "revenuehog-events").apply { isDaemon = true }.start()
    },
    /** Play Integrity behind a seam. Tests inject a fake. */
    integrity: IntegrityService = UnsupportedIntegrityService,
    /** Emulators never pass device integrity. Injectable so tests choose. */
    isEmulator: Boolean = false,
    /** Longest requests wait for an enrollment under way before going out unattested. */
    private val enrollmentWaitMs: Long = 10_000,
    /** Runs enrollment off the SDK thread. Tests inject a synchronous one. */
    private val enrollmentExecutor: Executor = Executor { task ->
        Thread(task, "revenuehog-attest").apply { isDaemon = true }.start()
    },
    /** Time zone, app language and push permission, read for each open ping. */
    private val openContext: () -> OpenContext = { OpenContext() },
    /**
     * Writes sessions and the switch for automatic events. A request can hold
     * [executor] up for a long time, and the process may end before that.
     */
    private val stateExecutor: Executor = executor,
    /** A clock in ms that never jumps and goes on in deep sleep. */
    private val elapsed: () -> Long = now,
    /**
     * The session under way belongs to the process, not to a client. The lock
     * of this instance also covers who the current user is, because both
     * threads need the two to agree.
     */
    private val sessions: Sessions = Sessions(store, now),
    /** Belongs to the process as well. */
    private val refusals: Refusals = Refusals(),
    /** Hears at the start whether automatic events are on, and each time the app switches them. */
    private val onAutomaticEvents: (Boolean) -> Unit = { },
    /** Which classes and domains are the app's own. */
    val app: OwnApp = OwnApp(),
    /** Whether an ID belongs to a guest account of Firebase. */
    private val guestAccount: (String) -> Boolean? = { null },
    /** What the messages need on the device. They belong to the process. */
    messageFiles: MessageFiles,
    /** Who hears what is new. */
    messageHub: MessageHub = MessageHub(),
    messageThreads: MessageThreads = MessageThreads(executor, executor) { _, _ -> { } },
    /** Whether somebody has the app in front of them. */
    isInFront: () -> Boolean = { true },
) {
    /** Every request, attestation included, carries the SDK header. */
    private val transport: Transport = SdkHeaderTransport(transport)

    private val log = logSink
        ?.let { Logger(options.logLevel, it) }
        ?: Logger(options.logLevel)
    private val queue = RequestQueue(store)
    private val attestation = Attestation(
        service = integrity,
        // `this.`: in an initializer the bare name is the constructor
        // parameter, which is the unwrapped transport.
        transport = this.transport,
        baseUrl = options.baseUrl,
        bundleId = device.bundleId,
        installId = ::installId,
        store = store,
        log = log,
        isEmulator = isEmulator,
        now = now,
        backoffMs = backoffMs,
        sleep = sleep,
    )

    // Enrollment resolves on its own thread, so its state sits behind a lock.
    private val attestationLock = ReentrantLock()
    private val attestationChanged = attestationLock.newCondition()
    private var attestationOutcome: AttestationOutcome? = null
    private var enrolling = false

    /** `System.nanoTime()` past which requests stop waiting for the enrollment under way. */
    private var enrollmentDeadline = 0L

    /** Behind the same lock. */
    private var reenrolledAfter401 = false

    /** Paywall fetches submitted and not yet started (see [resolveAttestation]). */
    private val paywallsWaiting = AtomicInteger()

    @Volatile
    private var eventFlushScheduled = false

    private val automatic = AutomaticGate(options, store)

    /** Set by a new list of names from the server until those waiting to be sent are gone. SDK thread only. */
    private var serverListChanged = false

    /** The product of the last [purchaseStarted] and when that was. SDK thread only. */
    private var startedProduct: String? = null
    private var startedAt = 0L

    /** SDK thread only. */
    private val purchaseEnds = PurchaseEnds()

    /** When the current user ID came, if it came in this process. SDK thread only. */
    private var loggedInAt: Long? = null

    /** Logins the server has not heard of. Storage has them too, in case the process ends. SDK thread only. */
    private var logins = emptyList<Login>()

    /** Purchases that this process was told of and that wait for their turn. Also the lock for the list in storage. */
    private val purchasesAhead = mutableSetOf<String>()

    private val messages = Messages(
        host = object : MessageHost {
            override val device get() = this@HogClient.device
            override val userId get() = appUserId()
            override val anonymousId get() = anonymousId()
            override val isSignedIn get() = store.get(KEY_USER_ID) != null
            override val userHash get() = store.get(KEY_USER_HASH)

            override fun exchange(path: String, keys: List<String>, body: JSONObject): TransportResponse? =
                this@HogClient.exchange(path, keys, { body.toString() }, ::postForBody)
        },
        files = messageFiles,
        hub = messageHub,
        threads = messageThreads,
        isInFront = isInFront,
        now = now,
        log = log,
    )

    private val turns = Turns({ run(it) }, { runState(it) })

    // ── public surface (all fire-and-forget, all crash-proof) ──────────────

    /**
     * Called once from `configure()`: kicks off Play Integrity enrollment
     * and replays anything still queued from a previous launch.
     */
    fun start() {
        runState { automaticEventsSwitched(automatic.enabled) }
        turns.change { done ->
            ensureEnrollmentStarted()
            // What an older version of the app recorded, and this one has off.
            dropAutomatic(automatic::allowedByApp)
            // Events had no id before 0.11.0.
            val buffer = eventBuffer()
            if (buffer.any { !it.has("id") }) saveEventBuffer(buffer.onEach { if (!it.has("id")) it.put("id", newId()) })
            recallLogins()
            done()
            flushNow()
        }
    }

    /** Another client takes over. */
    fun retire() = messages.retire()

    /** Names whoever uses the app, without giving their ID away. */
    val messagesPerson: String get() = AccessKey.mark(messages.person)

    /**
     * Does something with messages, for whoever uses the app at this point of the
     * calls. It waits for no request, and it must not begin one.
     */
    fun withMessages(work: Messages.() -> Unit) = turns.next { messages.work() }

    /** [guest] is what the app says about the ID. Without it the SDK finds out what it can. */
    fun identify(
        userId: String,
        guest: Guest? = null,
        attributes: Map<String, String>? = null,
        userHash: String? = null,
    ) {
        val id = userId.trim()
        // Now, not when a busy SDK thread gets to it: Firebase only knows who is
        // signed in at the moment, and two IDs in one go are one person.
        val at = elapsed()
        val known = guest ?: Guest.FOUND.takeIf { guestAccount(id) == true }
        val hash = userHash?.trim()?.takeIf(LoginRules::isHash)
        if (hash == null && userHash != null) {
            log.warn("identify: userHash ignored, it has to be an HMAC-SHA256 in hex (64 characters)")
        }
        turns.change { done -> identifyNow(id, known, hash, attributes, at, done) }
    }

    fun setAttributes(attributes: Map<String, String>) = run {
        send(Payloads.IDENTIFY_PATH, currentUser(attributes))
    }

    fun setUserProperties(properties: Map<String, Any?>) = run {
        val clean = LinkedHashMap<String, Any?>()
        for ((rawKey, value) in properties) {
            val key = EventRules.validName(rawKey)
            if (key == null) {
                log.warn("setUserProperties: invalid key \"$rawKey\" (snake_case, max 48 chars, no rh_ prefix), dropped")
                continue
            }
            clean[key] = value
        }
        if (clean.size > EventRules.MAX_PROPERTIES_PER_CALL) {
            log.warn("setUserProperties: more than ${EventRules.MAX_PROPERTIES_PER_CALL} properties, the server keeps the first ${EventRules.MAX_PROPERTIES_PER_CALL}")
        }
        val props = EventRules.properties(clean) ?: return@run
        val payload = JSONObject()
            .put("appUserId", appUserId())
            .put("bundleId", device.bundleId)
            .put("platform", device.platform)
            .put("userHash", store.get(KEY_USER_HASH))
            .put("properties", props)
        send(Payloads.PROPERTIES_PATH, payload)
    }

    fun attributePurchase(originalTransactionId: String, productId: String? = null) {
        val token = originalTransactionId.trim()
        if (token.isNotEmpty()) {
            synchronized(purchasesAhead) { purchasesAhead.add(token) }
            // Its turn can take a while to come, and the process may end before that.
            runState { notePurchases { if (token in purchasesAhead) it.put(token, productId.orEmpty()) else it } }
        }
        run {
            synchronized(purchasesAhead) { purchasesAhead.remove(token) }
            attributeNow(token, productId)
        }
    }

    fun reset() = turns.change { done ->
        startOver()
        done()
        messages.mayHaveChangedHands()
        log.info("reset, new anonymous id issued")
    }

    /** Sends buffered events, then replays the offline queue. */
    fun flush() {
        run { flushNow() }
        withMessages { sendAgain() }
    }

    private fun flushNow() {
        sendLogins()
        if (flushEvents()) flushQueue()
        finishPurchases()
    }

    /**
     * Reports what was cut off when an earlier process ended: purchases whose
     * turn did not come, and those that a login was about to hand on.
     */
    private fun finishPurchases() {
        val left = notedPurchases()
        for (token in left.keys().asSequence().toList()) {
            if (synchronized(purchasesAhead) { token in purchasesAhead }) continue
            attributeNow(token, left.optString(token).ifEmpty { null })
        }
        reattributeSentTransactions()
    }

    /**
     * Buffers a signpost event. Batches (max 50) go out when 20 are waiting,
     * after [eventFlushDelayMs], when the app goes to the background, on
     * [flush] and on the next launch.
     */
    fun track(name: String, properties: Map<String, Any?>? = null) {
        // Now, not when a busy SDK thread gets to it: a funnel needs the order.
        val at = now()
        run {
            val valid = EventRules.validName(name)
            if (valid == null) {
                log.warn("track: invalid event name \"$name\" (snake_case, max 48 chars, no rh_ prefix), dropped")
                return@run
            }
            var props = EventRules.properties(properties)
            if (props != null && EventRules.bytes(props) > EventRules.MAX_PROPERTIES_BYTES) {
                log.warn("track($valid): properties over ${EventRules.MAX_PROPERTIES_BYTES} bytes, sent without them")
                props = null
            }
            bufferEvent(valid, props, at)
        }
    }

    // ── automatic events ────────────────────────────────────────────────────

    /**
     * Turns everything automatic on or off and remembers it. Off also throws
     * away what was recorded and not sent yet: this is what an app calls when
     * a person withdraws their consent.
     */
    fun setAutomaticEventsEnabled(enabled: Boolean) {
        automatic.enabled = enabled
        if (!enabled) refusals.add()
        runState {
            automatic.rememberSwitch(enabled)
            automaticEventsSwitched(enabled)
        }
        if (enabled) return
        run {
            startedProduct = null
            dropSwitchedOff()
        }
    }

    private fun automaticEventsSwitched(enabled: Boolean) {
        if (!enabled || !automatic.allowedByApp(AutomaticGate.SESSION)) sessions.forget()
        refreshSessions()
        onAutomaticEvents(enabled)
    }

    /** Whether it is worth to watch for [name]: the app and the last list of the server leave it on. */
    fun mayRecord(name: String): Boolean =
        automatic.allows(name) && (name !in AutomaticGate.EXTRAS || automatic.allows(AutomaticGate.SESSION))

    /** Records something the SDK noticed by itself, unless it is switched off. */
    fun recordAutomatic(name: String, properties: Map<String, Any?> = emptyMap(), at: Long = now()) =
        automaticTask { tick -> record(name, properties, at, tick) }

    /** Records what the capture saw. Two of its names are parts of the daily totals, the others are events. */
    fun recordCaptured(name: String, properties: Map<String, Any>, at: Long) {
        when (name) {
            AutomaticGate.WIDGETS -> runState { sessions.widgets(properties["count"] as Int) }
            AutomaticGate.LAUNCH_TIME -> runState { sessions.launched(properties["ms"] as Long) }
            else -> recordAutomatic(name, properties, at)
        }
    }

    /** Somebody opened the app from a notification. Null stands for what is not known. */
    fun notificationOpened(cold: Boolean, remote: Boolean?, button: Boolean?) =
        recordAutomatic(AutomaticGate.NOTIFICATION_OPENED, mapOf("cold" to cold, "button" to button, "remote" to remote))

    /** A link opened the app. [activity] is the class that got it, where the SDK saw that. See [LinkRules.event]. */
    fun openedFromLink(address: String, cold: Boolean, activity: String? = null) {
        val at = now()
        automaticTask { tick ->
            // It can ask the system, so not for something that is switched off.
            if (!automatic.allows(AutomaticGate.LINK_OPENED)) return@automaticTask
            val event = LinkRules.event(address, cold, activity, app) ?: return@automaticTask
            if (record(AutomaticGate.LINK_OPENED, event, at, tick)) LinkRules.shortLink(address, app)?.let { countTap(it, at) }
        }
    }

    /**
     * Android may open the app for one of its own short links without asking
     * the browser, and then the server only hears of the tap from here. Any
     * other link stays on the phone.
     */
    private fun countTap(link: ShortLink, at: Long) {
        if (link.host !in linkDomains() || !automatic.allows(AutomaticGate.LINK_OPENED)) return
        send(Payloads.LINK_TAP_PATH, Payloads.linkTap(device, link, newId(), isoUtc(at)))
    }

    /**
     * The domains whose links open this app. Asked for when a web link opened
     * it, at most once a day, so an app without such links never asks. Without
     * an answer the last one counts.
     */
    private fun linkDomains(): List<String> {
        val known = try {
            JSONObject(store.get(KEY_LINK_DOMAINS) ?: "{}")
        } catch (_: Throwable) {
            JSONObject()
        }
        val at = now()
        val isFresh = known.has("at") && abs(at - known.optLong("at")) < LINK_DOMAINS_LAST_MS
        val fresh = if (isFresh) null else ask(Payloads.LINK_DOMAINS_PATH)?.optJSONArray("domains")
        if (fresh != null) store.put(KEY_LINK_DOMAINS, JSONObject().put("at", at).put("domains", fresh).toString())
        val domains = fresh ?: known.optJSONArray("domains") ?: return emptyList()
        return (0 until domains.length()).map(domains::optString)
    }

    /** The app says which screen is showing. */
    fun screen(name: String) {
        if (!automatic.isChosen(AutomaticGate.SCREENS)) {
            log.info("screen(\"$name\") records nothing: AutomaticEvent.SCREENS is not among the options")
            return
        }
        val valid = SessionExtras.screenName(name) ?: return
        screens { named(valid) }
    }

    /** Tells [Screens] what happened, in the order it did. */
    fun screens(what: Screens.() -> Unit) {
        if (automatic.isChosen(AutomaticGate.SCREENS)) runState { synchronized(sessions) { sessions.screens.what() } }
    }

    /** The app opens Google's purchase sheet. */
    fun purchaseStarted(productId: String?) {
        val at = now()
        automaticTask { tick ->
            startedProduct = EventRules.productId(productId)
            startedAt = tick
            record("rh_purchase_started", mapOf("product" to startedProduct), at, tick)
        }
    }

    /**
     * What Google Play answered. A purchase that went through is not recorded
     * here, the server learns it from Google. Without a product the one that
     * was started last fills in.
     */
    fun purchaseAnswered(productId: String?, responseCode: Int, from: PurchaseEnds.Source = PurchaseEnds.Source.APP) {
        if (responseCode == BillingListener.OK) return
        val at = now()
        automaticTask { tick ->
            val product = EventRules.productId(productId)
                ?: startedProduct.takeIf { tick - startedAt <= PURCHASE_WINDOW_MS }
            val cancelled = responseCode == BillingListener.USER_CANCELED
            val name = if (cancelled) "rh_purchase_cancelled" else "rh_purchase_failed"
            if (purchaseEnds.isKnown(name, product, from, tick)) return@automaticTask
            val reason = if (cancelled) null else BillingListener.reason(responseCode)
            record(name, mapOf("product" to product, "reason" to reason), at, tick)
        }
    }

    /**
     * What happened while automatic events were off is not recorded later
     * either, and what waits for its turn when they are switched off is not
     * recorded at all.
     */
    private fun automaticTask(work: (tick: Long) -> Unit) {
        val since = refusals.count
        if (automatic.isKnownOff) return
        val tick = elapsed()
        run { if (since == refusals.count) work(tick) }
    }

    /** Returns whether it was recorded. */
    private fun record(name: String, properties: Map<String, Any?>, at: Long, tick: Long): Boolean {
        if (!automatic.admit(name, now(), tick)) return false
        bufferEvent(name, EventRules.properties(properties.filterValues { it != null }), at)
        return true
    }

    /**
     * The app came to the foreground. The session is on disk from here on, and
     * goes out with the next batch or when the app is left.
     */
    fun enteredForeground() {
        val at = now()
        val tick = elapsed()
        runState { synchronized(sessions) { sessions.appeared(sessionUser(), at, tick) } }
        run { lookAgainAtGuest() }
        withMessages { lookForMessages() }
    }

    /** The app went to the background, which may be the last anyone hears of this process. */
    fun enteredBackground() {
        val tick = elapsed()
        runState {
            sessions.left(tick)
            flush()
        }
    }

    private fun refreshSessions() = synchronized(sessions) {
        sessions.allow(AutomaticGate.EXTRAS.filterTo(HashSet(), automatic::allows))
        sessions.refresh(sessionUser(), now(), elapsed())
    }

    /** Who sessions are recorded for, or null while they are switched off. */
    private fun sessionUser(): String? = if (automatic.allows(AutomaticGate.SESSION)) appUserId() else null

    /** Throws away automatic events that wait to be sent, except the names to [keep]. */
    private fun dropAutomatic(keep: (String) -> Boolean) {
        val stays = { event: JSONObject ->
            val name = event.optString("name")
            !AutomaticGate.isAutomatic(name) || keep(name)
        }
        val buffer = eventBuffer()
        if (!buffer.all(stays)) saveEventBuffer(buffer.filter(stays))
        queue.keepEvents(stays)
    }

    /** Never in the middle of a delivery, which still has the old buffer or queue in hand. */
    private fun dropSwitchedOff() {
        val refused = refusals.count
        if (refused != refusals.handled) {
            refusals.handled = refused
            dropAutomatic { false }
        }
        if (serverListChanged) {
            serverListChanged = false
            dropAutomatic(automatic::allows)
        }
    }

    /**
     * Whether something recorded when there were [since] refusals may still go
     * out: the app's own events always, everything else while it is allowed
     * and nobody has refused it since.
     */
    private fun maySend(name: String, since: Int): Boolean =
        !AutomaticGate.isAutomatic(name) || (since == refusals.count && automatic.allows(name))

    private fun maySend(event: JSONObject, since: Int): Boolean = maySend(event.optString("name"), since)

    /**
     * Sends in-app feedback attributed to the current user, with device
     * context merged into metadata. [onResult] runs on the SDK thread.
     */
    fun sendFeedback(
        kind: FeedbackKind,
        message: String,
        rating: Int? = null,
        data: Map<String, Any?>? = null,
        metadata: Map<String, Any?>? = null,
        onResult: ((FeedbackResult) -> Unit)? = null,
    ) = run {
        val result = try {
            sendFeedbackNow(kind, message, rating, data, metadata)
        } catch (t: Throwable) {
            log.error("sendFeedback failed: ${t.message}")
            FeedbackResult.Rejected("internal error")
        }
        try {
            onResult?.invoke(result)
        } catch (t: Throwable) {
            log.error("sendFeedback onResult threw: ${t.message}")
        }
    }

    /**
     * Which SKUs this install's paywall should offer, as an ORDERED list
     * the dashboard controls (and can A/B test). Never fails: fresh cache,
     * then one short network fetch, then stale cache, then the compiled-in
     * [fallback]. [onResult] runs on the SDK's background thread — hop to
     * the main thread before touching views.
     */
    fun paywall(
        entitlement: String,
        fallback: List<String>,
        forceVariant: String? = null,
        onResult: (Paywall) -> Unit,
    ) {
        // A request parked for enrollment ahead of this fetch would hold up
        // the money path, so it is told to go out unattested instead.
        paywallsWaiting.incrementAndGet()
        attestationLock.withLock { attestationChanged.signalAll() }
        run {
            paywallsWaiting.decrementAndGet()
            val result = try {
                paywallNow(entitlement.trim(), fallback, forceVariant)
            } catch (t: Throwable) {
                log.error("paywall failed: ${t.message}")
                Paywall.fallback(entitlement, fallback)
            }
            try {
                onResult(result)
            } catch (t: Throwable) {
                log.error("paywall onResult threw: ${t.message}")
            }
        }
    }

    /**
     * Reports that a paywall actually APPEARED, with the product ids that
     * really rendered. Fetching assigns; impressions expose. No-op outside
     * an experiment; best-effort and never queued (a replayed impression
     * would count an exposure that may never have happened).
     */
    fun paywallShown(paywall: Paywall, rendered: List<String>) = run {
        val experimentId = paywall.experimentId ?: return@run
        if (paywall.isPreview) return@run
        deliver(
            Payloads.IMPRESSION_PATH,
            Payloads.impression(device.bundleId, installId(), experimentId, rendered).toString(),
            attempts = 2,
        )
    }

    /**
     * One `POST /api/sdk/v1/open` per device per UTC day (and one more after
     * an app or SDK update that day), under the current app user id
     * (anonymous before login). The server creates the user on
     * first open and records the day as active. Called each time an activity
     * resumes, so a session resumed from the background on a new day still
     * counts and a process started in the background does not. Best-effort,
     * never queued: a missed day retries on the next resume.
     */
    fun sendDailyOpen() = run {
        val today = openKey(ChurnSurveyRules.utcDay(now()), device)
        if (store.get(KEY_LAST_OPEN_DAY) == today) {
            log.debug("open already sent today, skipped")
            return@run
        }
        val context = runCatching(openContext).getOrDefault(OpenContext())
        val payload = withProof(Payloads.open(appUserId(), device, context, installId()))
        if (deliver(Payloads.OPEN_PATH, payload.toString(), attempts = 2)) store.put(KEY_LAST_OPEN_DAY, today)
    }

    /**
     * Fetches the survey and applies the client gates: the server's `show`
     * (enabled, sampling, answered recently), the dashboard's auto-renew
     * switch when [automatic], and the local frequency cap. [onResult] gets
     * null when the survey should not show. Runs on the SDK thread.
     */
    fun churnSurvey(automatic: Boolean, onResult: (ChurnSurvey?) -> Unit) = run {
        val survey = try {
            churnSurveyNow(automatic)
        } catch (t: Throwable) {
            log.debug("churnSurvey failed: ${t.message}")
            null
        }
        try {
            onResult(survey)
        } catch (t: Throwable) {
            log.error("churnSurvey onResult threw: ${t.message}")
        }
    }

    /** Stamps the local frequency cap. */
    fun churnSurveyShown() = run { store.put(KEY_CHURN_SHOWN_AT, now().toString()) }

    /** Records the answer or the skip. Queued and retried like identify. */
    fun submitChurnSurvey(survey: ChurnSurvey, result: ChurnSurveyResult, productId: String?) = run {
        val json = JSONObject()
            .put("bundleId", device.bundleId)
            .put("platform", device.platform)
            .put("appUserId", appUserId())
            .put("responseId", UUID.randomUUID().toString())
            .put("surveyVersion", survey.version)
            .put("shownOrder", org.json.JSONArray(survey.shownOrder))
            .put("store", "google")
            .put("occurredAt", isoUtc(now()))
        var extra: String? = null
        when (result) {
            is ChurnSurveyResult.NotShown -> return@run
            is ChurnSurveyResult.Option -> {
                json.put("optionKey", result.key)
                extra = result.additionalInfo
            }
            is ChurnSurveyResult.Other ->
                if (result.text.isBlank()) {
                    json.put("skipped", true)
                } else {
                    json.put("otherText", result.text.trim().take(1000))
                    extra = result.additionalInfo
                }
            is ChurnSurveyResult.Skipped -> json.put("skipped", true)
        }
        // Only with an answer, and only when the survey allows it: the server
        // rejects additional info on a survey that has it turned off.
        val info = extra?.trim().orEmpty()
        if (survey.allowAdditionalInfo && info.isNotEmpty()) json.put("additionalInfo", info.take(1000))
        productId?.let { json.put("productId", it) }
        send(Payloads.CHURN_RESPONSE_PATH, json)
    }

    /**
     * Records current auto-renew states and hands [onFresh] the first
     * purchase token whose auto-renew newly turned off (or null).
     */
    fun claimNewlyCancelled(renewals: List<Pair<String, Boolean>>, onFresh: (String?) -> Unit) = run {
        val (fresh, handled) = ChurnSurveyRules.newlyCancelled(renewals, churnHandled())
        store.put(KEY_CHURN_HANDLED, org.json.JSONArray(handled.sorted()).toString())
        onFresh(fresh.firstOrNull())
    }

    fun markChurnHandled(id: String) = run {
        val handled = churnHandled() + id
        store.put(KEY_CHURN_HANDLED, org.json.JSONArray(handled.sorted()).toString())
    }

    private fun churnHandled(): Set<String> = try {
        val arr = org.json.JSONArray(store.get(KEY_CHURN_HANDLED) ?: "[]")
        (0 until arr.length()).map { arr.getString(it) }.toSet()
    } catch (_: Throwable) {
        emptySet()
    }

    private fun churnSurveyNow(automatic: Boolean): ChurnSurvey? {
        val answer = ask(Payloads.CHURN_SURVEY_PATH, "appUserId" to appUserId(), "locale" to device.locale) ?: return null
        val parsed = ChurnSurveyRules.parse(answer.optJSONObject("survey")) ?: return null
        if (answer.has("show")) {
            if (!answer.optBoolean("show")) {
                log.debug("churn survey not shown: ${answer.optString("reason")}")
                return null
            }
        } else if (!ChurnSurveyRules.inSample(parsed.sampleRate, appUserId())) {
            return null
        }
        if (automatic && !parsed.autoRenewTrigger) return null
        val last = store.get(KEY_CHURN_SHOWN_AT)?.toLongOrNull()
        if (ChurnSurveyRules.isCapped(last, now(), parsed.maxPerUserDays)) {
            log.debug("churn survey shown recently on this device, skipped")
            return null
        }
        return parsed.survey
    }

    private fun isoUtc(ms: Long): String {
        val f = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US)
        f.timeZone = java.util.TimeZone.getTimeZone("UTC")
        return f.format(java.util.Date(ms))
    }

    // ── logins (executor thread only) ───────────────────────────────────────

    private fun identifyNow(
        id: String,
        said: Guest?,
        userHash: String?,
        attributes: Map<String, String>?,
        at: Long,
        /** From here on [id] is the one who uses the app. What comes after it may wait for the server. */
        done: () -> Unit,
    ) {
        if (LoginRules.isNobody(id)) {
            log.warn("identify: \"$id\" is no user ID, ignored. If somebody signed out, call reset()")
            return
        }
        val guest = said ?: Guest.FOUND.takeIf { LoginRules.isMadeUp(id) }
        val current = store.get(KEY_USER_ID)?.let {
            // A version before 0.13.0 did not write down that it is a guest.
            val isGuest = storedGuest()?.isGuest ?: true.takeIf { _ -> LoginRules.isMadeUp(it) }
            LoginRules.Current(it, isGuest, earlierIds(), loggedInAt?.let { then -> at - then })
        }
        val person = LoginRules.person(id, guest?.isGuest, current)
        when (person) {
            LoginRules.Person.KNOWN -> {
                // The app speaks about this ID now. A guest who made it an
                // account is none any more.
                if (id == current?.id) {
                    store.put(KEY_GUEST, guest?.wire)
                    if (userHash != null) store.put(KEY_USER_HASH, userHash)
                }
                done()
                send(Payloads.IDENTIFY_PATH, currentUser(attributes))
                reattributeSentTransactions()
                return
            }
            LoginRules.Person.FIRST -> Unit
            LoginRules.Person.GUEST -> log.info("identify: the guest signed in, both IDs are one user")
            LoginRules.Person.SOON ->
                log.info("identify: a second ID within ${LoginRules.MILLIS_FOR_SOON / 1000} seconds, taken for the same user")
            LoginRules.Person.SIGNED_OUT -> {
                log.info("identify: a guest after a user with an account, so somebody new")
                startOver()
            }
            LoginRules.Person.ANOTHER -> {
                log.warn(
                    "identify: another user ID without reset(), so this device now counts as another user. If " +
                        "somebody signed out, call reset() at that moment. If it is the same person, pass isGuest = " +
                        "true with the ID they have before they sign in, or call identify only after that.",
                )
                startOver(keepsPurchases = true)
            }
        }
        // The server merges the user it knows under the anonymous ID (opens,
        // purchases) into the new one. It is also the proof that a previous
        // user is ours.
        val request = Payloads.identify(id, device, attributes, userHash, installId())
            .put("anonymousAppUserId", anonymousId())
        if (person == LoginRules.Person.GUEST || person == LoginRules.Person.SOON) {
            val previous = appUserId()
            request.put("previousAppUserId", previous).put("previousReason", person.wire)
            store.put(KEY_EARLIER_IDS, org.json.JSONArray((earlierIds() + previous).takeLast(MAX_REMEMBERED)).toString())
        }
        // Written down first, because the process can end at any moment, and a
        // person whose login gets lost counts twice.
        val login = Login(request, guest)
        saveLogins(logins + login)
        messages.loggedIn(id, isGuess = person == LoginRules.Person.SOON) { staying -> become(login, staying) }
        loggedInAt = at
        done()
        messages.mayHaveChangedHands()
        sendLogins()
    }

    /**
     * Makes the one who logged in the current user. The ID comes last: as long
     * as it is not there, the next launch sees that something is missing, and
     * does all of this again. [staying] are keys to messages that the previous ID
     * does not hand over.
     */
    private fun become(login: Login, staying: Set<String>) {
        // The appUserId sent on paywall fetches is how purchases join
        // experiment results; a cached answer from the old identity would leave
        // the new one unlinked.
        store.put(KEY_PAYWALL_CACHE, null)
        messages.handOver(from = appUserId(), to = login.userId, staying)
        synchronized(sessions) {
            sessions.loggedIn(appUserId(), login.userId)
            // Nobody may be taken for a guest because of the one who was here
            // until now.
            store.put(KEY_GUEST, login.guest?.wire)
            store.put(KEY_USER_HASH, login.request.optString("userHash").ifEmpty { null })
            store.put(KEY_USER_ID, login.userId)
        }
    }

    /** Sends the logins that were written down, or puts them in the request queue. */
    private fun sendLogins() {
        if (logins.isEmpty()) return
        while (true) {
            val login = logins.firstOrNull() ?: break
            // Events tracked before login, and anything still queued, must
            // reach the server before this identify does: the merge moves what
            // the anonymous user has at that moment. Session totals already
            // name the new user, so they wait: they would create that user, and
            // the server would have two to merge instead of one to rename.
            flushEvents(withTotals = false)
            if (!sendBehindQueue(Payloads.IDENTIFY_PATH, login.request)) return
            renameEvents(login)
            saveLogins(logins.drop(1))
        }
        reattributeSentTransactions()
    }

    /**
     * Events that a full queue did not take are still in the buffer. They come
     * after the login now, when the user they name is gone.
     */
    private fun renameEvents(login: Login) {
        val old = setOfNotNull(login.request.opt("anonymousAppUserId"), login.request.opt("previousAppUserId"))
        val buffer = eventBuffer()
        val renamed = buffer.filter { it.opt("appUserId") in old }
        if (renamed.isEmpty()) return
        renamed.forEach { it.put("appUserId", login.userId) }
        saveEventBuffer(buffer)
    }

    /** Reads what an earlier launch wrote down, and brings to an end what it did not get to. */
    private fun recallLogins() {
        logins = storedLogins()
        val user = store.get(KEY_USER_ID)
        // Up to 0.12.0 everybody without an ID could become the user "null".
        if (user != null && LoginRules.isNobody(user)) {
            log.info("\"$user\" is no user ID, so this device starts over")
            startOver(keepsPurchases = true)
        }
        val last = logins.lastOrNull() ?: return
        if (last.userId == user || last.request.opt("anonymousAppUserId") != anonymousId()) return
        // What the previous ID had before is not known any more, so all of it stays.
        val isGuess = last.request.opt("previousReason") == LoginRules.Person.SOON.wire
        messages.loggedIn(last.userId, isGuess = false) {
            become(last, staying = if (isGuess) messages.keysOf(appUserId()) else emptySet())
        }
    }

    private fun storedLogins(): List<Login> = try {
        val arr = org.json.JSONArray(store.get(KEY_LOGINS) ?: "[]")
        (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let(Login::of) }
    } catch (_: Throwable) {
        emptyList()
    }

    private fun saveLogins(left: List<Login>) {
        logins = left.takeLast(MAX_LOGINS)
        store.put(KEY_LOGINS, if (logins.isEmpty()) null else org.json.JSONArray(logins.map { it.toJson() }).toString())
    }

    /**
     * Whoever comes next is not the one who was here. The process can end
     * between any two of these, and nothing of the old user may be left once
     * their ID is gone, so that one goes last.
     */
    private fun startOver(keepsPurchases: Boolean = false) = messages.startOver {
        if (!keepsPurchases) {
            notePurchases { JSONObject() }
            store.put(KEY_SENT_TXNS, null)
        }
        store.put(KEY_PAYWALL_CACHE, null)
        store.put(KEY_GUEST, null)
        store.put(KEY_USER_HASH, null)
        store.put(KEY_EARLIER_IDS, null)
        loggedInAt = null
        // rh_install_id survives on purpose: it names the device, not a person,
        // for paywall experiments and to find an ad install by. So does the
        // device token from enrollment, which identifies the install. Queued
        // requests and buffered events keep the appUserId they were created with.
        synchronized(sessions) {
            // With the old one the server would take the next user for the same person.
            store.put(KEY_ANON_ID, freshAnonId())
            store.put(KEY_USER_ID, null)
            sessions.switchedUser(sessionUser(), now(), elapsed())
        }
    }

    /**
     * Someone can turn a guest account of Firebase into a real one and keep the
     * ID, and the app has no reason to tell. The next person must not be taken
     * for them then.
     */
    private fun lookAgainAtGuest() {
        if (storedGuest() != Guest.FOUND) return
        val id = store.get(KEY_USER_ID) ?: return
        if (guestAccount(id) != false) return
        store.put(KEY_GUEST, null)
        log.debug("the guest has an account now")
    }

    /** Whether the current user is a guest. Null when nobody said it. */
    private fun storedGuest(): Guest? = Guest.of(store.get(KEY_GUEST))

    /** The IDs that the current user had on this device before. The app may go on reporting them. */
    private fun earlierIds(): List<String> = try {
        val arr = org.json.JSONArray(store.get(KEY_EARLIER_IDS) ?: "[]")
        (0 until arr.length()).map { arr.getString(it) }
    } catch (_: Throwable) {
        emptyList()
    }

    // ── internals (executor thread only) ────────────────────────────────────

    private fun sendFeedbackNow(
        kind: FeedbackKind,
        message: String,
        rating: Int?,
        data: Map<String, Any?>?,
        metadata: Map<String, Any?>?,
    ): FeedbackResult {
        fun reject(reason: String): FeedbackResult {
            log.warn("sendFeedback: $reason")
            return FeedbackResult.Rejected(reason)
        }
        val text = message.trim()
        if (text.isEmpty()) return reject("message is required")
        if (text.length > EventRules.MAX_FEEDBACK_MESSAGE) {
            return reject("message is too long (max ${EventRules.MAX_FEEDBACK_MESSAGE})")
        }
        if (rating != null && rating !in 1..5) return reject("rating must be an integer from 1 to 5")
        val meta = linkedMapOf<String, Any?>()
        device.osVersion?.let { meta["osVersion"] = it }
        device.deviceModel?.let { meta["deviceModel"] = it }
        device.locale?.let { meta["locale"] = it }
        device.appVersion?.let { meta["appVersion"] = it }
        metadata?.let { meta.putAll(it) }
        val dataJson = data?.let { EventRules.objectOf(it) }
        if (dataJson != null && EventRules.bytes(dataJson) > EventRules.MAX_FEEDBACK_JSON_BYTES) {
            return reject("data is too large (max ${EventRules.MAX_FEEDBACK_JSON_BYTES} bytes)")
        }
        val metaJson = EventRules.objectOf(meta)
        if (EventRules.bytes(metaJson) > EventRules.MAX_FEEDBACK_JSON_BYTES) {
            return reject("metadata is too large (max ${EventRules.MAX_FEEDBACK_JSON_BYTES} bytes)")
        }
        val json = withProof(JSONObject().put("appUserId", appUserId()))
            .put("bundleId", device.bundleId)
            .put("platform", device.platform)
            .put("kind", kind.wire)
            .put("message", text)
            // Lets the server ignore a repeat, and the app find its own message again.
            .put("clientId", newId())
        rating?.let { json.put("rating", it) }
        dataJson?.let { json.put("data", it) }
        if (meta.isNotEmpty()) json.put("metadata", metaJson)
        val body = json.toString()
        // With them the team can answer. Without them it arrives all the same.
        val keys = messages.keysForWriting()
        val response = deliverResponse(Payloads.FEEDBACK_PATH, MAX_ATTEMPTS, keys) { body }
        if (response == null) {
            return if (enqueue(Payloads.FEEDBACK_PATH, body, keys.firstOrNull()?.let(AccessKey::mark))) {
                FeedbackResult.Queued
            } else {
                reject("could not be saved for later")
            }
        }
        if (response.status !in 200..299) return FeedbackResult.Rejected("HTTP ${response.status}")
        flushQueue()
        val id = try {
            JSONObject(response.body).optString("id").ifEmpty { null }
        } catch (_: Throwable) {
            null
        }
        return FeedbackResult.Sent(id)
    }

    private fun eventBuffer(): List<JSONObject> = try {
        val arr = org.json.JSONArray(store.get(KEY_EVENT_BUFFER) ?: "[]")
        (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
    } catch (_: Throwable) {
        emptyList()
    }

    /** Returns whether the write landed. */
    private fun saveEventBuffer(events: List<JSONObject>): Boolean =
        store.putChecked(KEY_EVENT_BUFFER, if (events.isEmpty()) null else org.json.JSONArray(events).toString())

    private fun bufferEvent(name: String, properties: JSONObject?, at: Long) {
        val event = JSONObject()
            .put("id", newId())
            .put("name", name)
            .put("at", at)
            .put("appUserId", appUserId())
        properties?.let { event.put("properties", it) }
        val buffer = eventBuffer() + event
        saveEventBuffer(buffer.takeLast(EventRules.MAX_BUFFERED))
        // Not with every event above that, for when nobody takes them.
        if (buffer.size % EventRules.BATCH_THRESHOLD == 0) flushEvents() else scheduleEventFlush()
    }

    /**
     * Sends the buffer in batches of at most 50, the first one with the
     * session totals the server does not have yet. Undeliverable events are
     * queued, or stay in the buffer when the queue does not take them. Totals
     * never are: newer ones would overtake them, and they stay pending anyway.
     *
     * A batch leaves the buffer only after it was delivered or queued. This
     * runs when the app goes to the background, and the process can end at any
     * moment then. The ids make a second copy harmless. So do the events of
     * somebody whose login is still to be sent.
     *
     * Returns false when a login still waits in the queue, which has just been
     * tried then.
     */
    private fun flushEvents(withTotals: Boolean = true): Boolean {
        lookAgainAtGuest()
        val loggedIn = sendQueuedLogin()
        val loggingIn = logins.map { it.userId }
        var hasTotals = withTotals && loggedIn && loggingIn.isEmpty()
        while (true) {
            dropSwitchedOff()
            val since = refusals.handled
            val buffer = eventBuffer()
            val batch = buffer.filter { it.opt("appUserId") !in loggingIn }.take(EventRules.MAX_BATCH)
            var totals = if (hasTotals) pendingTotals(since) else emptyList()
            if (batch.isEmpty() && totals.isEmpty()) return loggedIn
            // The network is gone when a login is still in the queue, and
            // nothing may get there before it.
            val delivered = loggedIn && deliver(Payloads.EVENTS_PATH, if (batch.isEmpty()) 1 else MAX_ATTEMPTS) {
                val left = batch.filter { maySend(it, since) }
                if (hasTotals) totals = pendingTotals(since)
                if (left.isEmpty() && totals.isEmpty()) null else Payloads.events(device, left, totals).toString()
            }
            if (delivered) {
                sessions.accepted(totals)
            } else {
                val left = batch.filter { maySend(it, since) }
                if (left.isNotEmpty() && !enqueue(Payloads.EVENTS_PATH, Payloads.events(device, left).toString())) {
                    return loggedIn
                }
            }
            hasTotals = false
            if (!saveEventBuffer(buffer - batch.toSet())) {
                // Still in the buffer, the batch would be sent over and over.
                log.error("could not rewrite the event buffer in storage; the rest waits for later")
                return loggedIn
            }
        }
    }

    private fun pendingTotals(since: Int): List<SessionTotals> =
        if (maySend(AutomaticGate.SESSION, since)) sessions.pending() else emptyList()

    /**
     * Sends a login that could not be sent when it happened. What came after
     * it names the new user already, and the server renames the anonymous one
     * only as long as it has not heard of the new one. Returns whether none is
     * left.
     */
    private fun sendQueuedLogin(): Boolean {
        if (!loginIsQueued()) return true
        flushQueue()
        return !loginIsQueued()
    }

    private fun loginIsQueued(): Boolean = queue.load().any { it.isLogin }

    private fun scheduleEventFlush() {
        if (eventFlushScheduled || eventFlushDelayMs < 0) return
        eventFlushScheduled = true
        try {
            scheduler(eventFlushDelayMs) {
                run {
                    eventFlushScheduled = false
                    flushEvents()
                }
            }
        } catch (t: Throwable) {
            eventFlushScheduled = false
            log.debug("event timer failed: ${t.message}")
        }
    }

    /** The id events are reported under: the identified user, else the anon id. */
    fun appUserId(): String = synchronized(sessions) { store.get(KEY_USER_ID) ?: anonymousId() }

    private fun anonymousId(): String = synchronized(sessions) {
        store.get(KEY_ANON_ID) ?: freshAnonId().also { store.put(KEY_ANON_ID, it) }
    }

    /**
     * For a request that does not wait for a login. The server keeps the
     * anonymous ID with a user it creates, as on identify.
     */
    private fun withProof(payload: JSONObject): JSONObject =
        if (store.get(KEY_USER_ID) == null) payload else payload.put("anonymousAppUserId", anonymousId())

    private fun currentUser(attributes: Map<String, String>?): JSONObject =
        Payloads.identify(appUserId(), device, attributes, store.get(KEY_USER_HASH), installId())

    private fun attributeNow(originalTransactionId: String, productId: String?) {
        if (originalTransactionId.isEmpty()) {
            log.warn("attributePurchase called without a purchase token — ignored")
            return
        }
        val user = appUserId()
        if (sentTransactions().optString(originalTransactionId) == user) {
            log.debug("txn $originalTransactionId already attributed to $user — skipped")
            notePurchases { it.apply { remove(originalTransactionId) } }
            return
        }
        val payload = Payloads.attribute(user, device.bundleId, originalTransactionId, productId, installId())
        send(Payloads.ATTRIBUTE_PATH, payload) {
            // Said any earlier, a purchase would be lost with a process that
            // ends in between, because nobody would report it again.
            store.put(KEY_SENT_TXNS, sentTransactions().put(originalTransactionId, user).toString())
            notePurchases { it.apply { remove(originalTransactionId) } }
        }
    }

    /**
     * Changes the list of purchases that the app reported and that neither the
     * server nor the queue has: the token of each, with its product. Both
     * threads write it.
     */
    private fun notePurchases(change: (JSONObject) -> JSONObject) = synchronized(purchasesAhead) {
        val before = notedPurchases().toString()
        val after = change(notedPurchases())
        if (after.toString() != before) store.put(KEY_PURCHASES, if (after.length() == 0) null else after.toString())
    }

    private fun notedPurchases(): JSONObject = try {
        JSONObject(store.get(KEY_PURCHASES) ?: "{}")
    } catch (_: Throwable) {
        JSONObject()
    }

    private fun sentTransactions(): JSONObject = try {
        JSONObject(store.get(KEY_SENT_TXNS) ?: "{}")
    } catch (_: Throwable) {
        JSONObject()
    }

    // ── paywall internals ───────────────────────────────────────────────────

    private fun paywallNow(
        entitlement: String,
        fallback: List<String>,
        forceVariant: String?,
    ): Paywall {
        if (entitlement.isEmpty()) {
            log.warn("paywall called with an empty entitlement — serving the fallback")
            return Paywall.fallback(entitlement, fallback)
        }
        val user = appUserId()
        val cache = paywallCache()
        val cached = cache.optJSONObject(entitlement)
        val fresh = cached != null &&
            cached.optString("appUserId") == user &&
            System.currentTimeMillis() - cached.optLong("fetchedAt") <
            cached.optLong("ttlSeconds", 3600) * 1000
        if (fresh && forceVariant == null) {
            log.debug("paywall($entitlement) served from cache")
            return resolvePaywall(Paywall.fromWire(cached!!, entitlement), fallback)
        }

        // Play has no StoreKit environment to read; a debuggable build is
        // the signal that this is not production traffic.
        val environment = if (device.debuggable) "Sandbox" else null
        val body = Payloads.paywall(user, device.bundleId, installId(), entitlement, forceVariant, environment)
        val answer = fetchPaywall(body.toString())
        if (answer != null) {
            val paywall = Paywall.fromWire(answer, entitlement)
            // Forced previews are QA-only: never cached, never the real menu.
            if (forceVariant == null) {
                answer.put("fetchedAt", System.currentTimeMillis())
                answer.put(
                    "ttlSeconds",
                    answer.optLong("ttlSeconds", 3600).coerceIn(60, 86_400),
                )
                answer.put("appUserId", user)
                cache.put(entitlement, answer)
                store.put(KEY_PAYWALL_CACHE, cache.toString())
            }
            return resolvePaywall(paywall, fallback)
        }

        // Network failure: stale beats empty, however old.
        if (cached != null) {
            log.info("paywall($entitlement) network failed — serving stale cache")
            return resolvePaywall(Paywall.fromWire(cached, entitlement), fallback)
        }
        log.info("paywall($entitlement) unreachable with no cache — serving the fallback")
        return Paywall.fallback(entitlement, fallback)
    }

    /** A server answer with SKUs passes through; an empty one becomes the fallback. */
    private fun resolvePaywall(paywall: Paywall, fallback: List<String>): Paywall =
        if (paywall.skus.isNotEmpty()) paywall else Paywall.fallback(paywall.entitlement, fallback)

    /**
     * One UUID per install. Paywall experiments stick to it, and the server
     * finds the ad install of a user and of a purchase by it. It names a device,
     * not a person, and survives [reset]. SharedPreferences doesn't survive a
     * reinstall, unlike the iOS Keychain, so a new install gets a new one.
     */
    @Synchronized
    internal fun installId(): String {
        store.get(KEY_INSTALL_ID)?.let { return it }
        val fresh = UUID.randomUUID().toString().uppercase()
        store.put(KEY_INSTALL_ID, fresh)
        return fresh
    }

    private fun paywallCache(): JSONObject = try {
        JSONObject(store.get(KEY_PAYWALL_CACHE) ?: "{}")
    } catch (_: Throwable) {
        JSONObject()
    }

    /**
     * One attempt against a short deadline; null on any failure. No
     * enrollment wait either: on a fresh install it would block the paywall,
     * and the server answers unattested calls fine.
     */
    private fun fetchPaywall(body: String): JSONObject? = try {
        val url = options.baseUrl.trimEnd('/') + Payloads.PAYWALL_PATH
        val headers = requestHeaders(currentAttestation())
        val response = transport.postForBody(url, body, headers, PAYWALL_TIMEOUT_MS)
        if (response.status in 200..299) JSONObject(response.body) else {
            log.warn("${response.status} from ${Payloads.PAYWALL_PATH}")
            null
        }
    } catch (t: Throwable) {
        log.debug("network error on ${Payloads.PAYWALL_PATH}: ${t.message}")
        null
    }

    private fun reattributeSentTransactions() {
        val user = appUserId()
        val sent = sentTransactions()
        for (txn in sent.keys().asSequence().toList()) {
            if (sent.optString(txn) != user) attributeNow(txn, null)
        }
    }

    /**
     * Writes a request down, and sends everything up to and with it in the
     * order of the calls. So it is not lost with a process that ends, and no
     * older property ever replaces a newer one. It is never ahead of a login
     * either: the server would hear of the new user from this request, and only
     * then that it is the one it knows.
     *
     * Only for requests the server may get twice. [kept] runs as soon as the
     * queue or the server has it.
     */
    private fun send(path: String, payload: JSONObject, kept: () -> Unit = { }) {
        sendLogins()
        val request = PendingRequest(path, payload.toString())
        if (!queue.append(request)) {
            // Storage did not take it, so the server gets it now or nobody does.
            flushQueue()
            if (logins.isEmpty() && !loginIsQueued() && deliver(path, request.body, MAX_ATTEMPTS)) {
                kept()
            } else {
                log.warn("$path is lost: it cannot be written down, and the server does not get it")
            }
            return
        }
        kept()
        if (logins.isNotEmpty()) return
        flushQueue(MAX_ATTEMPTS)
        val left = queue.load()
        if (request !in left) return
        log.info("queued $path for later delivery")
        if (left.first() == request || left.any { it.isLogin }) return
        // The server may fail on an older one, and go on doing so. That must
        // not hold up everything new, so this one gets a try of its own. It
        // stays in the queue, because it has to come after the older ones in
        // the end.
        deliver(path, 1) { currentBody(request, refusals.handled) }
    }

    /**
     * For what is written down elsewhere until then. Never ahead of the queue:
     * with a backlog that will not drain right now, the request joins the end
     * of it. Returns false when neither the server nor the queue took it.
     */
    private fun sendBehindQueue(path: String, payload: JSONObject): Boolean {
        flushQueue()
        val body = payload.toString()
        if (queue.load().isNotEmpty() || !deliver(path, body, MAX_ATTEMPTS)) return enqueue(path, body)
        flushQueue()
        return true
    }

    /** Keeps a request that could not be delivered for the next flush. Returns whether it was kept. */
    private fun enqueue(path: String, body: String, access: String? = null): Boolean {
        if (!queue.append(PendingRequest(path, body, access))) {
            log.warn("$path not queued: the queue is full or cannot be written")
            return false
        }
        log.info("queued $path for later delivery")
        return true
    }

    /**
     * Delivers queued requests head first; stops at the first failure. The
     * queue is read again after each delivery and only what was delivered is
     * removed, so nothing appended meanwhile is lost to a stale copy.
     */
    private fun flushQueue(attempts: Int = 1) {
        while (true) {
            dropSwitchedOff()
            val since = refusals.handled
            val item = queue.load().firstOrNull() ?: return
            log.debug("flushing queued ${item.path}")
            val keys = item.access?.let(messages::keysFor).orEmpty()
            if (!deliver(item.path, attempts, keys) { currentBody(item, since) }) return
            if (!queue.removeHead(item)) {
                // Left at the head, it would be sent again on every flush.
                log.error("could not rewrite the queue in storage; the rest waits for later")
                return
            }
        }
    }

    /**
     * What a queued request sends now. A purchase that was reported for the
     * current user already goes out under that user: the server keeps whichever
     * link lands last, and one that was queued before 0.13.0 may land after a
     * newer one that was not. That would hand the purchase back to a user the
     * server has merged away. Not while a login waits behind it: the server
     * would hear of the new user from this request, and only then that it is
     * the one it knows. An event batch goes out without what was switched off
     * meanwhile, and not at all when that was all.
     */
    private fun currentBody(item: PendingRequest, since: Int): String? {
        if (item.path != Payloads.ATTRIBUTE_PATH) return item.keepEvents { maySend(it, since) }?.body
        if (loginIsQueued()) return item.body
        return try {
            val payload = JSONObject(item.body)
            val owner = sentTransactions().optString(payload.optString("originalTransactionId"))
            if (owner != appUserId() || owner == payload.optString("appUserId")) {
                item.body
            } else {
                payload.put("appUserId", owner).toString()
            }
        } catch (_: Throwable) {
            item.body
        }
    }

    /**
     * What the server says about this app. Null without an answer, which is
     * never worth a second try: nothing is lost by asking later.
     */
    private fun ask(path: String, vararg more: Pair<String, String?>): JSONObject? {
        val query = (listOf("bundleId" to device.bundleId, "platform" to device.platform) + more)
            .mapNotNull { (name, value) -> value?.let { "$name=" + java.net.URLEncoder.encode(it, "UTF-8") } }
            .joinToString("&")
        return try {
            val response = transport.get(options.baseUrl.trimEnd('/') + path + "?" + query, requestHeaders())
            if (response.status in 200..299) return JSONObject(response.body)
            log.warn("${response.status} from $path")
            null
        } catch (t: Throwable) {
            log.debug("no answer from $path: ${t.message}")
            null
        }
    }

    // ── attestation state ───────────────────────────────────────────────────

    private fun ensureEnrollmentStarted() {
        attestationLock.withLock {
            if (enrolling || attestationOutcome != null) return
            enrolling = true
            enrollmentDeadline = System.nanoTime() + enrollmentWaitMs * 1_000_000
        }
        val failed = AttestationOutcome.Unattested(UnattestedReason.ENROLL_FAILED)
        try {
            // Only the network part needs the other thread.
            attestation.settled()?.let { return enrollmentResolved(it) }
            enrollmentExecutor.execute {
                val outcome = try {
                    attestation.enroll()
                } catch (t: Throwable) {
                    log.error("swallowed: ${t.message}")
                    failed
                }
                enrollmentResolved(outcome)
            }
        } catch (t: Throwable) {
            log.error("swallowed: ${t.message}")
            enrollmentResolved(failed)
        }
    }

    private fun enrollmentResolved(outcome: AttestationOutcome) = attestationLock.withLock {
        attestationOutcome = outcome
        enrolling = false
        attestationChanged.signalAll()
    }

    /**
     * The session's attestation outcome, waiting for an enrollment under way
     * until [enrollmentWaitMs] after it started. Past that, and whenever a
     * paywall fetch is queued behind this request, the answer is `pending`:
     * the request goes out unattested and a later one can still pick up the
     * token. The deadline belongs to the enrollment, not the request, so a
     * slow enrollment holds this single thread up once and not per request.
     */
    private fun resolveAttestation(): AttestationOutcome {
        ensureEnrollmentStarted()
        return attestationLock.withLock {
            try {
                while (attestationOutcome == null && paywallsWaiting.get() == 0) {
                    val left = enrollmentDeadline - System.nanoTime()
                    if (left <= 0) break
                    attestationChanged.awaitNanos(left)
                }
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            attestationOutcome ?: AttestationOutcome.Unattested(UnattestedReason.PENDING)
        }
    }

    /** The outcome as it stands RIGHT NOW, no waiting. The paywall path uses this. */
    private fun currentAttestation(): AttestationOutcome {
        ensureEnrollmentStarted()
        return attestationLock.withLock {
            attestationOutcome ?: AttestationOutcome.Unattested(UnattestedReason.PENDING)
        }
    }

    /**
     * A 401 with a token means the server no longer accepts it. Clear it
     * and re-enroll once per session; a second 401 goes unattested.
     */
    private fun handleUnauthorized(token: String) {
        attestationLock.withLock {
            // Two threads can have sent the same one, and the other has seen to it.
            if ((attestationOutcome as? AttestationOutcome.Enrolled)?.deviceToken != token) return
            attestation.forgetDeviceToken()
            if (reenrolledAfter401) {
                log.error("401 after re-enrollment, continuing unattested this session")
                attestationOutcome = AttestationOutcome.Unattested(UnattestedReason.ENROLL_FAILED)
                return
            }
            reenrolledAfter401 = true
            log.warn("401 with device token, re-enrolling once")
            attestationOutcome = null
        }
        ensureEnrollmentStarted()
    }

    /**
     * Enrolled requests carry the device token; everything else says why
     * it does not, so the server can label the write.
     */
    private fun requestHeaders(
        outcome: AttestationOutcome = resolveAttestation(),
        keys: List<String> = emptyList(),
    ): Map<String, String> {
        val headers = mutableMapOf("Content-Type" to "application/json")
        when (outcome) {
            is AttestationOutcome.Enrolled -> headers["Authorization"] = "Bearer ${outcome.deviceToken}"
            is AttestationOutcome.Unattested -> headers["X-RevenueHog-Unattested"] = outcome.reason.wire
        }
        if (keys.isNotEmpty()) headers[ACCESS_KEY_HEADER] = keys.joinToString(",")
        return headers
    }

    // ── delivery ────────────────────────────────────────────────────────────

    /**
     * True when delivered, or permanently rejected (a request the server
     * will never accept is dropped, not retried forever).
     */
    private fun deliver(path: String, body: String, attempts: Int): Boolean = deliver(path, attempts) { body }

    /**
     * [body] is asked right before every attempt, because automatic events can
     * be switched off while a request waits. Null means that nothing of it may
     * be sent any more, which is as good as delivered. [keys] open what was
     * written with them ([AccessKey]).
     */
    private fun deliver(path: String, attempts: Int, keys: List<String> = emptyList(), body: () -> String?): Boolean {
        if (path == Payloads.OPEN_PATH || path == Payloads.EVENTS_PATH) {
            val response = deliverResponse(path, attempts, keys, body) ?: return false
            readSwitches(response)
            return true
        }
        return attempt(path, attempts, keys, body) { url, text, headers ->
            TransportResponse(transport.post(url, text, headers), "")
        } != null
    }

    /** Two of the answers say which automatic events the server wants stopped. */
    private fun readSwitches(response: TransportResponse) {
        if (response.status !in 200..299) return
        val names = try {
            JSONObject(response.body).optJSONArray("automaticOff")
        } catch (_: Throwable) {
            null
        }
        if (!automatic.serverSays(names)) return
        serverListChanged = true
        refreshSessions()
    }

    /**
     * The final response when delivered (2xx) or permanently rejected; null
     * when the request should be queued (network error, 429, 5xx).
     */
    private fun deliverResponse(
        path: String,
        attempts: Int,
        keys: List<String> = emptyList(),
        body: () -> String?,
    ): TransportResponse? = attempt(path, attempts, keys, body, ::postForBody)

    private fun postForBody(url: String, body: String, headers: Map<String, String>): TransportResponse =
        transport.postForBody(url, body, headers, 15_000)

    private fun attempt(
        path: String,
        attempts: Int,
        keys: List<String>,
        body: () -> String?,
        request: (String, String, Map<String, String>) -> TransportResponse,
    ): TransportResponse? {
        for (attempt in 0 until attempts) {
            if (attempt > 0) {
                try {
                    sleep(backoffMs(attempt - 1))
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return null
                }
            }
            val response = exchange(path, keys, body, request) ?: continue
            when (response.status) {
                in 200..299 -> return response
                401 -> {
                    log.error("401 from $path while unattested, dropped")
                    return response // never accepted; don't retry forever
                }
                429, in 500..599 -> log.warn("${response.status} from $path, backing off")
                else -> {
                    log.error("${response.status} from $path, dropped")
                    return response
                }
            }
        }
        return null
    }

    /**
     * One try, and another one right away when the server no longer takes the
     * device token. Null when nobody answered. Any thread may call it.
     */
    private fun exchange(
        path: String,
        keys: List<String>,
        body: () -> String?,
        request: (String, String, Map<String, String>) -> TransportResponse,
    ): TransportResponse? {
        while (true) {
            val outcome = resolveAttestation()
            val text = body() ?: return TransportResponse(204, "")
            val response = try {
                request(options.baseUrl.trimEnd('/') + path, text, requestHeaders(outcome, keys))
            } catch (t: Throwable) {
                log.debug("network error on $path: ${t.message}")
                return null
            }
            if (response.status != 401 || outcome !is AttestationOutcome.Enrolled) return response
            // Again with fresh credentials. `handleUnauthorized` sees to it that this ends.
            handleUnauthorized(outcome.deviceToken)
        }
    }

    /** Submits work to the executor; any escaped throwable is swallowed. */
    private fun run(work: () -> Unit) = runOn(executor, work)

    /** Like [run], for short writes that must not wait for a request. */
    private fun runState(work: () -> Unit) = runOn(stateExecutor, work)

    private fun runOn(executor: Executor, work: () -> Unit) {
        try {
            executor.execute {
                try {
                    work()
                } catch (t: Throwable) {
                    log.error("swallowed: ${t.message}")
                }
            }
        } catch (t: Throwable) {
            log.error("swallowed: ${t.message}")
        }
    }

    private fun freshAnonId() = "\$anon_" + UUID.randomUUID().toString().lowercase()

    private fun newId() = UUID.randomUUID().toString()

    private companion object {
        const val KEY_USER_ID = "rh_user_id"
        const val KEY_ANON_ID = "rh_anon_id"
        const val KEY_GUEST = "rh_guest"
        const val KEY_USER_HASH = "rh_user_hash"
        const val KEY_EARLIER_IDS = "rh_earlier_ids"
        const val KEY_LOGINS = "rh_logins"

        /** Earlier IDs that are kept at most. */
        const val MAX_REMEMBERED = 20

        /** Logins that are kept at most. Each one that goes makes two users of one person. */
        const val MAX_LOGINS = 100
        const val KEY_SENT_TXNS = "rh_sent_txns"
        const val KEY_PURCHASES = "rh_purchases"
        const val KEY_INSTALL_ID = "rh_install_id"
        const val KEY_PAYWALL_CACHE = "rh_paywall_cache"
        const val KEY_LAST_OPEN_DAY = "rh_last_open_day"

        /**
         * The once-a-day key: the UTC day plus the app version, build and SDK
         * version, so an update installed during the day sends one more ping
         * and the dashboard shows the new versions at once, not tomorrow.
         */
        internal fun openKey(day: String, device: DeviceInfo): String =
            "$day|${device.appVersion.orEmpty()}|${device.buildNumber.orEmpty()}|${SdkInfo.VERSION}"
        const val KEY_CHURN_SHOWN_AT = "rh_churn_shown_at"
        const val KEY_CHURN_HANDLED = "rh_churn_handled"
        const val KEY_EVENT_BUFFER = "rh_event_buffer"
        const val KEY_LINK_DOMAINS = "rh_link_domains"

        /** Short links on a new domain count a day later at the latest. */
        const val LINK_DOMAINS_LAST_MS = 24 * 3_600_000L
        const val MAX_ATTEMPTS = 3

        /** How long a started purchase lends its product to an outcome that names none. */
        const val PURCHASE_WINDOW_MS = 30 * 60_000L
        const val PAYWALL_TIMEOUT_MS = 2_500
        const val ACCESS_KEY_HEADER = "X-RevenueHog-Access-Key"
    }
}
