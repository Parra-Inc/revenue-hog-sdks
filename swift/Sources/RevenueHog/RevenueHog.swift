import Foundation

/// RevenueHog user-level attribution.
///
/// One required line, in your `App` init or
/// `application(_:didFinishLaunchingWithOptions:)`:
///
/// ```swift
/// RevenueHog.configure()
/// ```
///
/// That's it. No API key: the SDK enrolls the device with App Attest and
/// the server maps the attested bundle id to your org. Purchases are
/// attributed automatically via StoreKit 2. Call `identify(userId:)` when
/// you know who the user is.
///
/// Note: RevenueHog's revenue tracking works entirely server-side without
/// this SDK. Installing it adds user-level attribution: knowing *which*
/// of your users a purchase belongs to.
public enum RevenueHog {
    private static let lock = NSLock()
    private static var client: HogClient?
    private static var listener: Task<Void, Never>?
    private static var observers: [NSObjectProtocol] = []
    private static var rolloverTask: Task<Void, Never>?
    /// Set when `configure()` found a test or a preview and stayed off.
    private static var offReason: AutomatedRun?
    /// Set by `startWithoutTracking()` until `configure()` is called.
    private static var isUntracked = false
    /// The client that `startWithoutTracking()` ended, while it lets go of the
    /// system. The next one waits for it.
    private static var leaving: Task<Void, Never>?
    /// Clients that another one took over from. They may still be sending.
    private static var replaced: [StopSwitch] = []
    /// Telling the server that there is an install without tracking.
    private(set) static var untrackedReport: Task<Void, Never>?

    /// Sets up the SDK. Call once, as early as possible. Safe to call
    /// again (reconfigures); safe to never call (everything else no-ops).
    ///
    /// Anywhere later than in the `init` of the `App` or in
    /// `application(_:didFinishLaunchingWithOptions:)`, the notification or
    /// the link that started the app is missed.
    ///
    /// In a unit test, a UI test or an Xcode preview the SDK stays off and
    /// sends nothing, unless `Options.enableInTests` says otherwise.
    public static func configure(options: Options = Options()) {
        configure(options: options, signals: AutomatedRun.liveSignals())
    }

    /// `signals` is a seam for tests; the app always gets the live ones.
    static func configure(options: Options, signals: AutomatedRun.Signals) {
        lock.lock()
        defer { lock.unlock() }
        stopListening()
        isUntracked = false
        let previous = client
        if let previous { replaced.append(previous.stopSwitch) }
        let log = Logger(level: options.logLevel)
        if let reason = AutomatedRun.detect(signals, enableInTests: options.enableInTests) {
            client = nil
            offReason = reason
            Task { await previous?.retire() }
            log.warn(reason.message)
            return
        }
        offReason = nil
        let client = HogClient(options: options)
        self.client = client
        client.prepareCapture()
        let leaving = Self.leaving
        Self.leaving = nil
        client.mailbox.post {
            await leaving?.value
            await client.startAutomaticEvents(replacing: previous)
        }
        observers = Lifecycle.observe(for: client)
        Task.detached(priority: .utility) { EntitlementCheck.run(log: log) }
        Task {
            await client.start()
            if options.enableChurnSurveyAutoTrigger {
                await autoChurnSurvey(client)
            }
        }
        #if canImport(StoreKit)
        if options.enableAutoAttribution {
            listener = TransactionObserver.start(client: client)
        }
        #endif
        // A session that runs across UTC midnight never becomes active
        // again, so the new day gets its ping from a timer, and only while
        // the app is in the foreground. The sleep does not advance while the
        // device is asleep; it then fires late and the day guard decides.
        rolloverTask = Task {
            while !Task.isCancelled {
                let wait = DayRollover.delay(from: Date())
                try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
                if Task.isCancelled { return }
                if await Lifecycle.isActive() { await client.sendDailyOpen() }
            }
        }
    }

    /// Starts the SDK for somebody who must not be tracked, for example a child
    /// or a person who said no. Call it instead of `configure()`, at every
    /// launch.
    ///
    /// No user, no install ID, no App Attest, no automatic events. Once per
    /// install it sends the bundle ID and the platform, so that RevenueHog can
    /// count how many installs are not tracked. That request names neither the
    /// device nor the person, and not the reason.
    ///
    /// If the SDK is running, it stops: what it has not sent is thrown away, and
    /// its IDs and caches are erased from the device. A request that is on its way
    /// already arrives. What the server knows from before stays there.
    ///
    /// Every other call does nothing from then on, except that
    /// `purchase(_:options:)` and `restorePurchases()` still buy and restore.
    /// `configure()` starts tracking, with a new install ID.
    ///
    /// Of `options`, only `baseURL`, `logLevel` and `enableInTests` matter here. In
    /// a test or an Xcode preview nothing is sent, as with `configure()`.
    public static func startWithoutTracking(options: Options = Options()) {
        startWithoutTracking(
            options: options, signals: AutomatedRun.liveSignals(), install: UntrackedInstall(options: options)
        )
    }

    /// `signals` and `install` are seams for tests.
    static func startWithoutTracking(options: Options, signals: AutomatedRun.Signals, install: UntrackedInstall) {
        lock.lock()
        defer { lock.unlock() }
        stopListening()
        isUntracked = true
        offReason = AutomatedRun.detect(signals, enableInTests: options.enableInTests)
        replaced.forEach { $0.stop() }
        replaced = []
        if let previous = client {
            client = nil
            previous.stopSwitch.stop()
            let before = leaving
            leaving = Task {
                await before?.value
                await previous.leave()
            }
        } else if offReason != nil {
            // A test that never started the SDK has nothing of it either.
            return
        }
        // At every launch: an earlier one may have tracked, or had no access yet.
        install.erase()
        MessageHub.shared.forgetDrafts()
        MessageHub.shared.tell(MessageNews())
        guard offReason == nil else { return }
        install.log.info("started without tracking")
        let before = untrackedReport
        untrackedReport = Task.detached(priority: .utility) {
            // One after the other, or two calls would both count.
            await before?.value
            await install.report()
        }
    }

    /// With the lock held.
    private static func stopListening() {
        listener?.cancel()
        listener = nil
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        rolloverTask?.cancel()
        rolloverTask = nil
    }

    /// Tells RevenueHog who this user is. Anything reported before this
    /// call (under the persisted anonymous id) is re-attributed to `userId`.
    ///
    /// One person should have one ID here. Call `reset()` when somebody signs
    /// out. If your app also gives an ID to people who have not signed in, use
    /// `identify(userId:isGuest:)`. A text that is no ID, such as `"null"`, is
    /// ignored.
    public static func identify(userId: String) {
        logIn(userId, isGuest: nil)
    }

    /// Tells RevenueHog who this user is, in an app that also gives an ID to
    /// people who have not signed in. `isGuest` says whether this is such an
    /// ID. When that person signs in, the next ID takes over everything from
    /// the guest, and RevenueHog counts one user.
    ///
    /// The anonymous accounts of Firebase Authentication and the anonymous IDs
    /// of RevenueCat and Superwall are recognized without this. When a guest
    /// account becomes a real one and keeps its ID, call `identify` with that
    /// ID again.
    ///
    /// `userHash` is for an app that has identity verification switched on in the
    /// dashboard. It is what your server signed: the HMAC-SHA256 of `userId` with
    /// the app's signing secret, in hex. Devices that App Attest verified do not
    /// need it. A Mac or a simulator does. The SDK remembers it for this user, so
    /// later calls can leave it out.
    public static func identify(userId: String, isGuest: Bool? = nil, userHash: String? = nil) {
        logIn(userId, isGuest: isGuest, userHash: userHash)
    }

    private static func logIn(_ userId: String, isGuest: Bool?, userHash: String? = nil) {
        guard let client = clientOrWarning() else { return }
        let userId = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        // Both at once, because Firebase only knows who is signed in now, and
        // the mailbox may take a moment.
        let guest = isGuest.map(Guest.init) ?? (client.guestAccount(userId) == true ? .found : nil)
        let at = client.now()
        client.mailbox.post {
            guard let news = await client.logIn(userId, guest: guest, userHash: userHash, at: at) else { return }
            // Not in the mailbox, which must not wait for the network.
            Task { await client.report(news) }
        }
    }

    /// Attaches flat string key/values to the current user's profile.
    public static func setAttributes(_ attributes: [String: String]) {
        send(HogClient.identifyPath) { $0.attributesPayload(attributes) }
    }

    /// Sets typed user properties (for example `["cook_frequency": "daily",
    /// "sells_on": .strings(["app_store", "stripe"])]`) that the dashboard can
    /// split by. Keys follow event-name rules (snake_case, no `rh_`); values
    /// are strings, numbers, booleans or string lists. A `nil` value clears
    /// that key. Up to 20 per call and 32 distinct keys per app; extra keys
    /// are dropped by the server. Retried and queued offline like events.
    public static func setUserProperties(_ properties: [String: PropertyValue?]) {
        send(HogClient.propertiesPath) { $0.propertiesPayload(properties) }
    }

    /// Manually links a purchase to the current user. Only needed when
    /// `enableAutoAttribution` is off, when purchases happen outside StoreKit 2,
    /// and for a consumable that the app does not buy with
    /// `purchase(_:options:)`.
    /// `jws` is the StoreKit 2 signed transaction
    /// (`VerificationResult.jwsRepresentation`); pass it when you have it so
    /// the link verifies server-side even without App Attest.
    public static func attributePurchase(
        originalTransactionId: String, productId: String? = nil, jws: String? = nil
    ) {
        send(HogClient.attributePath) {
            $0.attributionPayload(originalTransactionId, productId: productId, jws: jws)
        }
    }

    /// Records a funnel milestone ("signpost") such as `onboarding_completed`.
    /// Names are snake_case, start with a letter, at most 48 characters, and
    /// may not start with `rh_`; invalid names are dropped with a warning.
    /// Properties are a small flat map (2 KB of JSON at most). Events are
    /// buffered on disk and sent in batches of up to 50: when 20 are
    /// waiting, about 10 seconds after the first one, when the app goes to
    /// the background, on `flush()`, and on the next launch. Offline batches
    /// wait in the persistent queue.
    ///
    /// The reserved name `onboarding_step` with `["step": "welcome",
    /// "index": 0]` feeds the dashboard's onboarding funnel.
    public static func track(_ name: String, properties: [String: PropertyValue]? = nil) {
        inOrder { client in
            if await client.record(name, properties: properties) { Task { await client.flushEvents() } }
        }
    }

    /// Sends in-app feedback (a bug, idea, question or praise) attributed to
    /// the current user, with device context added to `metadata`. Never
    /// throws: returns `.sent`, `.queued` (offline; it is persisted and
    /// delivered later) or `.rejected` (invalid input, see the reason).
    /// `message` is required (max 5000 characters); `rating` is 1 to 5.
    @discardableResult
    public static func sendFeedback(
        kind: FeedbackKind,
        message: String,
        rating: Int? = nil,
        data: [String: PropertyValue]? = nil,
        metadata: [String: PropertyValue]? = nil
    ) async -> FeedbackResult {
        let client = currentClient()
        guard let client else {
            return .rejected(reason: warnNoClient())
        }
        guard await settled(client) else { return .rejected(reason: lockedReason) }
        return await client.sendFeedback(
            kind: kind, message: message, rating: rating, data: data, metadata: metadata
        )
    }

    /// Switches the automatic events on or off while the app runs, for example
    /// when someone agrees to analytics or changes their mind. The choice is
    /// remembered across launches until this is called again, and it can be
    /// made before `configure()`.
    ///
    /// `false` also throws away what was recorded and not sent yet. `true`
    /// does not switch on what `Options` leaves off. Everything else, like
    /// `track` and purchase attribution, goes on as before.
    public static func setAutomaticEventsEnabled(_ enabled: Bool) {
        lock.lock()
        defer { lock.unlock() }
        guard offReason == nil else { return }
        // Written here and not on the client, so the choice holds even when
        // the app is killed in the next moment.
        let storage = client?.storage ?? Storage(store: DefaultsStore(), secure: KeychainStore())
        storage.automaticEventsEnabled = enabled
        guard let client else { return }
        client.mailbox.post { await client.switchAutomaticEvents(on: enabled) }
    }

    /// Sends buffered events and retries everything in the offline queue now,
    /// for example when connectivity returns. The SDK does this itself when
    /// the app goes to the background. Never throws.
    public static func flush() async {
        let client = currentClient()
        guard let client else {
            warnNoClient()
            return
        }
        if await settled(client) { await client.flushAll() }
    }

    /// This install's id: a UUID string (`UUID().uuidString`, uppercase),
    /// minted on first use, kept in the Keychain and unchanged by
    /// `reset()`. `nil` before `configure()`, and while the Keychain cannot be
    /// read: before the first unlock after a restart. Prefer
    /// `appAccountToken` when handing it to StoreKit.
    public static var installId: String? {
        get async {
            guard let client = currentClient() else { return nil }
            return await client.installId
        }
    }

    /// `installId` as a `UUID`, ready for StoreKit's
    /// `Product.PurchaseOption.appAccountToken(_:)` so App Store
    /// notifications for the purchase join this install. `nil` when `installId`
    /// is.
    public static var appAccountToken: UUID? {
        get async {
            guard let id = await installId else { return nil }
            return UUID(uuidString: id)
        }
    }

    /// Forgets the current user (call on logout). A fresh anonymous id is
    /// issued for whatever happens next.
    public static func reset() {
        inOrder { await $0.reset() }
    }

    /// Which SKUs this install's paywall should offer for `entitlement`, as
    /// an ORDERED list the dashboard controls (and can A/B test) without an
    /// app update. Never throws and never blocks long: fresh cache, then a
    /// short network fetch, then stale cache, then your `fallback` list.
    ///
    /// `fallback` is required on purpose: the paywall is the money path,
    /// and the compiled-in list is what renders when RevenueHog cannot
    /// answer. Call this when the paywall is about to show, render the SKUs
    /// in the returned order (see `Paywall.products()`), and call
    /// `paywallShown(_:rendered:)` once it is on screen.
    ///
    /// `forceVariant` is for QA only: it previews a named variant, is
    /// honored by the server only for non-Production StoreKit environments,
    /// and records nothing.
    public static func paywall(
        for entitlement: String,
        fallback: [String],
        forceVariant: String? = nil
    ) async -> Paywall {
        let client = currentClient()
        guard let client else {
            warnNoClient()
            return .fallback(entitlement: entitlement, productIds: fallback)
        }
        guard await settled(client) else { return .fallback(entitlement: entitlement, productIds: fallback) }
        return await client.paywall(
            entitlement: entitlement, fallback: fallback, forceVariant: forceVariant
        )
    }

    /// Reports that a paywall actually APPEARED, with the product ids that
    /// really rendered (after StoreKit loading). Fetching assigns;
    /// impressions expose: this is what keeps prefetched-but-never-shown
    /// paywalls out of experiment denominators, and what surfaces a variant
    /// whose SKU failed to load as a broken test instead of a losing offer.
    /// No-op when no experiment is running.
    public static func paywallShown(_ paywall: Paywall, rendered: [String]) {
        withClient { await $0.paywallShown(paywall, rendered: rendered) }
    }

    /// Shows the churn survey now, for apps with their own "Manage
    /// subscription" button: call it right before opening subscription
    /// management. Respects the dashboard switch, sampling and the
    /// once-per-90-days cap; returns `.notShown` when any of them says no.
    /// The answer (or the skip) is recorded automatically.
    @discardableResult
    public static func presentChurnSurvey(productId: String? = nil) async -> ChurnSurveyResult {
        let client = currentClient()
        guard let client else {
            warnNoClient()
            return .notShown
        }
        guard await client.isUnlocked() else { return .notShown }
        return await present(client, ignoreTrigger: true, productId: productId)
    }

    /// `presenter` is a seam for tests; the app always gets the built-in sheet.
    static func present(
        _ client: HogClient,
        ignoreTrigger: Bool,
        productId: String?,
        presenter: @MainActor (ChurnSurvey) async -> ChurnSurveyResult = { await ChurnSurveyPresenter.present($0) }
    ) async -> ChurnSurveyResult {
        guard let survey = await client.churnSurvey(ignoreTrigger: ignoreTrigger) else { return .notShown }
        let previous = await client.churnSurveyShown()
        let result = await presenter(survey)
        if result == .notShown {
            // Nothing appeared, so the cap must not start.
            await client.churnSurveyNotShown(restoring: previous)
        }
        await client.submitChurnSurvey(survey, result: result, productId: productId)
        return result
    }

    /// First launch after auto-renew turned off: ask once per cancellation.
    private static func autoChurnSurvey(_ client: HogClient) async {
        guard let cancelled = await client.claimNewlyCancelledSubscription() else { return }
        // Give the host app a moment to put its first screen up.
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        let result = await present(client, ignoreTrigger: false, productId: cancelled.productId)
        if result != .notShown {
            await client.markSubscriptionHandled(cancelled.originalId)
        }
    }

    /// Waits until the calls made so far have taken effect. False when they
    /// cannot yet, before the first unlock, and then the app must not wait.
    static func settled(_ client: HogClient) async -> Bool {
        guard await client.isUnlocked() else { return false }
        await client.mailbox.settle()
        return true
    }

    static let lockedReason = "nobody has unlocked the device since it started"

    /// Synchronous so it is callable from async contexts without holding
    /// the lock across a suspension point.
    static func currentClient() -> HogClient? {
        lock.lock()
        defer { lock.unlock() }
        return client
    }

    /// The client, after a warning when `configure()` was never called.
    static func clientOrWarning() -> HogClient? {
        let client = currentClient()
        if client == nil { warnNoClient() }
        return client
    }

    /// Why there is no client. Warns only when `configure()` was never
    /// called: a launch that is off on purpose stays quiet after its one line.
    @discardableResult
    private static func warnNoClient() -> String {
        lock.lock()
        let off = offReason
        let isUntracked = Self.isUntracked
        lock.unlock()
        if isUntracked { return "started without tracking" }
        if off != nil { return "off for this launch" }
        Logger(level: .warn).warn("not configured, call RevenueHog.configure() first")
        return "not configured"
    }

    /// A seam for tests, which cannot get a client from `configure()`.
    static func use(_ client: HogClient) {
        lock.lock()
        defer { lock.unlock() }
        if let previous = self.client { replaced.append(previous.stopSwitch) }
        self.client = client
        offReason = nil
        isUntracked = false
    }

    /// `nil` when the SDK is running; otherwise why `configure()` kept it off.
    static var currentOffReason: AutomatedRun? {
        lock.lock()
        defer { lock.unlock() }
        return offReason
    }

    private static func withClient(_ work: @escaping @Sendable (HogClient) async -> Void) {
        guard let client = clientOrWarning() else { return }
        Task { await work(client) }
    }

    /// Like `withClient`, but in the order of the calls and of what happens to
    /// the app. Only for work that does not wait for the network.
    static func inOrder(_ work: @escaping @Sendable (HogClient) async -> Void) {
        guard let client = clientOrWarning() else { return }
        client.mailbox.post { await work(client) }
    }

    /// Makes a request in the order of the calls, because it is about the
    /// current user, and sends it without holding up the next one.
    private static func send<Payload: UserPayload>(
        _ path: String, _ payload: @escaping @Sendable (isolated HogClient) -> Payload?
    ) {
        inOrder { client in await client.post(path, payload) }
    }
}
