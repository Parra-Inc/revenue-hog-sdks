import Foundation
#if canImport(StoreKit)
import StoreKit
#endif

/// All SDK state and networking lives on this actor. Every operation is
/// best-effort: failures are logged and queued, never thrown to the host app.
actor HogClient {
    // Internal (not private): Paywall.swift extends this actor from its own
    // file and shares the plumbing.
    let options: Options
    let transport: Transport
    let storage: Storage
    let queue: DiskQueue
    let device: DeviceInfo
    let log: Logger
    private let attestation: Attestation

    /// Longest a request waits for enrollment before going out unattested.
    private let enrollmentWait: TimeInterval

    /// Deadline for the paywall fetch: the money path resolves fast and
    /// falls back rather than blocking a paywall on a slow network.
    let paywallTimeout: TimeInterval

    /// StoreKit's AppTransaction environment ("Production" | "Sandbox" |
    /// "Xcode"), resolved in the background after start(). Sent on paywall
    /// fetches so TestFlight and dev traffic are visible in experiment
    /// results; nil (omitted) until resolution lands.
    private(set) var storeEnvironment: String?

    /// Reads the StoreKit environment. Injectable so tests control its
    /// timing; nil means unknown, which the server reads as Production.
    private let storeEnvironmentSource: @Sendable () async -> String?
    private var storeEnvironmentTask: Task<Void, Never>?
    /// True while an open ping is being sent (see `sendDailyOpen`).
    private var openInFlight = false
    /// The requests about the current user that are under way, the open ping
    /// too, and who waits for them to land (see `sendLogins`).
    private var requestsInFlight = 0
    private var landingWaiters: [CheckedContinuation<Void, Never>] = []
    private var environmentWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]

    /// How long a paywall fetch waits for the environment on a cold start.
    /// The server stores an assignment's environment when it is created, so
    /// a TestFlight install that fetched before resolution would sit in
    /// Production results.
    static let storeEnvironmentWait: TimeInterval = 1

    /// Push permission and device class for the open ping. Injectable so
    /// tests never touch UIKit or UserNotifications.
    private let openContext: @Sendable () async -> OpenContext

    /// Longest the open ping waits for its asynchronous context before going
    /// without it.
    static let openContextWait: TimeInterval = 1

    /// Whether the app is in the foreground. Injectable so tests can launch
    /// in the background.
    let isForeground: @Sendable () async -> Bool

    /// Wall clock, injectable so the daily open ping and the churn survey
    /// frequency cap are testable.
    let now: @Sendable () -> Date

    /// Seconds before retry n (0-indexed). Injectable so tests don't sleep.
    private let backoff: @Sendable (Int) -> TimeInterval

    private var enrollmentTask: Task<Void, Never>?
    private var attestationOutcome: AttestationOutcome?
    private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var reenrolledAfter401 = false
    /// The drain under way. The actor interleaves at every await, so a second
    /// flush started meanwhile waits for this one rather than delivering the
    /// same requests again.
    private var drainTask: Task<Void, Never>?
    /// How many drains with several tries for each request there were.
    private var patientDrains = 0

    /// Reads the Apple Ads attribution token. Injectable so tests never
    /// touch AdServices; nil means "no token this launch, try next launch".
    let adServicesToken: @Sendable () async -> String?

    /// The App Store storefront country code, sent with the AdServices token.
    let storefront: @Sendable () async -> String?

    /// Reads a Bool from the app's own defaults for a legacy key. Injectable
    /// so tests never touch `UserDefaults.standard`.
    let legacyAdServicesFlag: @Sendable (String) -> Bool

    /// How long a tracked event may sit in the buffer before a batch goes out.
    let eventFlushDelay: TimeInterval
    var eventFlushTask: Task<Void, Never>?
    /// The batches under way (see `flushEvents`), and how many events the one
    /// on the wire has.
    var eventDrainTask: Task<Void, Never>?
    var eventsInFlight = 0
    /// Whether the last flush of events left a login behind that was not sent.
    var loginWaits = false

    // Whether anything can be read yet: FirstUnlock.swift extends this actor.

    var wasUnlocked = false
    /// Whether the app has been in front of somebody in this launch.
    var wasActive = false
    /// Whether this launch began before the first unlock.
    var hadToWait = false
    /// Who waits for the first unlock.
    var unlockWaiters: [CheckedContinuation<Void, Never>] = []

    // What StoreKit 2 has: TransactionObserver.swift extends this actor.

    /// Everything that was bought. Injectable, because tests have no StoreKit.
    let storePurchases: @Sendable () async -> [StorePurchase]
    /// The transactions that need no other look in this launch.
    var purchasesSeen: Set<UInt64> = []
    /// The look under way, and whether somebody asked for another one since it
    /// began.
    var purchaseLook: Task<Void, Never>?
    var looksOnceMore = false
    /// The looks after the app became active.
    var nextPurchaseLooks: Task<Void, Never>?

    // Who uses the app: Logins.swift extends this actor.

    /// The logins under way (see `sendLogins`).
    var loginTask: Task<Void, Never>?
    /// When the current user ID came, if it came since the client is there.
    var loggedInAt: Date?
    /// Whether an ID belongs to a guest account of Firebase. Injectable, because
    /// tests have no Firebase.
    let guestAccount: @Sendable (String) -> Bool?

    // Messages between the person and the team: Messages.swift extends this
    // actor.

    let outbox: Outbox
    var messageBox = MessageBox()
    /// Who hears what is new. Injectable, so that tests do not share it.
    let messageHub: MessageHub
    /// The pass through the outbox under way, and whether somebody asked for
    /// another one since it began.
    var outboxTask: Task<Void, Never>?
    var sendsOnceMore = false
    /// The next try after a failure.
    var nextOutboxTry: Task<Void, Never>?
    /// The keys that the current ID had on this device before it came. They stay
    /// with it when another ID follows in one go (`LoginRules.Person.soon`).
    var earlierKeys: Set<String> = []
    /// How often that has happened.
    var guesses = 0

    // What the SDK records by itself: AutomaticEvents.swift, Sessions.swift,
    // Screens.swift, SignIns.swift and Purchases.swift extend this actor.

    /// What the system says about the app, in the order it happened.
    let mailbox = Mailbox()
    /// Watches the system. Injectable, because tests have none to watch.
    let capture: AutomaticCapturing
    var gate: AutomaticGate
    /// What `gate` was in the beginning, for `prepareCapture()`.
    let gateAtStart: AutomaticGate
    /// Used when nothing may be tracked any more.
    nonisolated let stopSwitch: StopSwitch
    /// True once another client took over.
    var isRetired = false
    /// Nil until somebody said it.
    var isOnScreen: Bool?
    let sessionProcess: SessionProcess
    /// Whether an earlier launch left totals behind that the server does not
    /// have. Nil until somebody looked.
    var sessionsLeftOver: Bool?
    var purchases = PurchaseMemory()
    var signIns = EchoMemory<SignInSource>()

    init(
        options: Options,
        transport: Transport = URLSessionTransport(),
        store: KeyValueStore = DefaultsStore(),
        secureStore: KeyValueStore = KeychainStore(),
        attestService: AttestService = PlatformAttestService.make(),
        queueDirectory: URL? = nil,
        device: DeviceInfo = .current(),
        isSimulator: Bool = DeviceInfo.isSimulator,
        enrollmentWait: TimeInterval = 10,
        paywallTimeout: TimeInterval = 2.5,
        now: @escaping @Sendable () -> Date = { Date() },
        backoff: @escaping @Sendable (Int) -> TimeInterval = { pow(2, Double($0)) * 0.5 },
        adServicesToken: @escaping @Sendable () async -> String? = AdServicesSource.token,
        storefront: @escaping @Sendable () async -> String? = AdServicesSource.storefront,
        legacyAdServicesFlag: @escaping @Sendable (String) -> Bool = { UserDefaults.standard.bool(forKey: $0) },
        eventFlushDelay: TimeInterval = 10,
        storeEnvironmentSource: @escaping @Sendable () async -> String? = StoreEnvironmentSource.current,
        storePurchases: @escaping @Sendable () async -> [StorePurchase] = StorePurchase.all,
        openContext: @escaping @Sendable () async -> OpenContext = OpenContextSource.current,
        isForeground: @escaping @Sendable () async -> Bool = { await Lifecycle.isActive() },
        guestAccount: @escaping @Sendable (String) -> Bool? = GuestAccounts.isGuest,
        capture: AutomaticCapturing = AutomaticCapture.shared,
        recordsAutomaticEvents: Bool = AutomaticCapture.isSupported,
        sessionProcess: SessionProcess = .current,
        messageHub: MessageHub = .shared,
        log: Logger? = nil
    ) {
        self.messageHub = messageHub
        self.capture = capture
        self.sessionProcess = sessionProcess
        self.storeEnvironmentSource = storeEnvironmentSource
        self.storePurchases = storePurchases
        self.openContext = openContext
        self.isForeground = isForeground
        self.guestAccount = guestAccount
        self.legacyAdServicesFlag = legacyAdServicesFlag
        self.adServicesToken = adServicesToken
        self.storefront = storefront
        self.eventFlushDelay = eventFlushDelay
        self.options = options
        // Every request, attestation included, carries the SDK header.
        let stopSwitch = StopSwitch()
        self.stopSwitch = stopSwitch
        let transport = SDKHeaderTransport(inner: StoppableTransport(inner: transport, stopSwitch: stopSwitch))
        self.transport = transport
        let storage = Storage(
            store: StoppableStore(inner: store, stopSwitch: stopSwitch),
            secure: StoppableStore(inner: secureStore, stopSwitch: stopSwitch)
        )
        self.storage = storage
        let gate = AutomaticGate(
            options: options,
            supported: recordsAutomaticEvents,
            switchedOn: storage.automaticEventsEnabled,
            off: storage.automaticOff
        )
        self.gate = gate
        self.gateAtStart = gate
        self.device = device
        self.backoff = backoff
        self.enrollmentWait = enrollmentWait
        self.paywallTimeout = paywallTimeout
        self.now = now
        let log = log ?? Logger(level: options.logLevel)
        self.log = log
        let directory = queueDirectory ?? DiskQueue.standardDirectory
        self.queue = DiskQueue(directory: directory, stopSwitch: stopSwitch)
        self.outbox = Outbox(directory: directory, stopSwitch: stopSwitch)
        self.attestation = Attestation(
            service: attestService,
            transport: transport,
            baseURL: options.baseURL,
            bundleId: device.bundleId,
            storage: storage,
            log: log,
            isSimulator: isSimulator,
            now: now,
            backoff: backoff
        )
        recallLogin()
    }

    /// The id events are reported under right now: the identified user,
    /// or the persisted anonymous id before login.
    var appUserId: String { storage.userId ?? storage.anonymousId }

    /// The persisted install id (see `Storage.installId`).
    var installId: String? { storage.installId }

    // MARK: - Operations

    /// Called once from `configure()`: kicks off App Attest enrollment,
    /// replays anything still queued from a previous launch, and sends the
    /// daily open ping if the app is already in the foreground.
    func start() async {
        await waitForFirstUnlock()
        ensureEnrollmentStarted()
        startStoreEnvironmentResolution()
        prepareAutomaticEvents()
        // The app ended in the middle of a login, or before the login had handed
        // on everything that was bought on this device.
        if storage.logins.isEmpty { await reattributeSentTransactions() } else { await report(.login) }
        // The session that just began can wait for the next batch. Only what an
        // earlier launch could not send is worth a request of its own.
        await flushAll(sessionsAlone: sessionsLeftOver == true)
        // Only the person bringing the app forward counts as an open. A
        // background launch skips it, and a foreground launch that is not
        // active yet gets it from the "became active" notification.
        if await isForeground() {
            await sendDailyOpen()
            await lookForMessages()
        } else {
            log.debug("launched in the background, open ping waits for the foreground")
        }
        if options.enableAdServicesAttribution {
            await sendAdServicesTokenIfNeeded()
        }
    }

    /// Sends buffered events and session totals, then replays the request
    /// queue. This is what the public `RevenueHog.flush()` runs, and what
    /// happens when the app goes to the background.
    func flushAll(sessionsAlone: Bool = true) async {
        await sendLogins()
        await flushEvents(sessionsAlone ? .alsoAlone : .withEvents)
        // Else the queue has just been tried.
        if !loginWaits { await flush() }
        await sendOutboxAgain()
    }

    /// One `POST /api/sdk/v1/open` per device per UTC day (and one more
    /// after an app or SDK update that day), under the current app user id (the anonymous id before login). The server creates the
    /// user on first open and records the day as active. Called when the
    /// app becomes active, and at launch if it already is, so a session
    /// resumed from the background on a new day still counts and a
    /// background launch does not. Best-effort and never queued: a
    /// missed day is simply retried on the next launch or foreground.
    func sendDailyOpen() async {
        await waitForFirstUnlock()
        await sendLogins()
        let today = Self.openKey(day: Self.utcDay(now()), device: device)
        guard storage.lastOpenDay != today else {
            log.debug("open already sent today, skipped")
            return
        }
        // Launch and the first "became active" arrive together, and this
        // method suspends below: without the flag both would send.
        guard !openInFlight else { return }
        openInFlight = true
        requestTookOff()
        defer {
            openInFlight = false
            requestLanded()
        }
        let user = appUserId
        let anonymousId = proof
        // The server files the day under production or sandbox from this
        // field, so a cold-start ping waits for StoreKit like a paywall
        // fetch does, then goes without it.
        await awaitStoreEnvironment(upTo: Self.storeEnvironmentWait)
        let context = await gatherOpenContext()
        let payload = OpenPayload(
            appUserId: user,
            bundleId: device.bundleId,
            platform: device.platform,
            osVersion: device.osVersion,
            deviceModel: device.deviceModel,
            locale: device.locale,
            appVersion: device.appVersion,
            environment: storeEnvironment,
            buildNumber: device.buildNumber,
            storefront: context.storefront,
            timeZone: device.timeZone,
            appLanguage: device.appLanguage,
            pushPermission: context.pushPermission,
            deviceClass: context.deviceClass,
            installSource: ContextMappers.installSource(environment: storeEnvironment),
            anonymousAppUserId: anonymousId,
            installId: storage.installId
        )
        guard let body = try? Payloads.encoder.encode(payload) else { return }
        if await deliver(path: Self.openPath, body: body, attempts: 2) {
            storage.lastOpenDay = today
        }
    }

    static let openPath = "/api/sdk/v1/open"
    static let identifyPath = "/api/sdk/v1/identify"

    /// The once-a-day key: the UTC day plus the app version, build and SDK
    /// version, so an update installed during the day sends one more ping
    /// and the dashboard shows the new versions at once, not tomorrow.
    static func openKey(day: String, device: DeviceInfo) -> String {
        "\(day)|\(device.appVersion ?? "")|\(device.buildNumber ?? "")|\(RevenueHog.sdkVersion)"
    }

    /// Storefront, push permission and device class, read together and
    /// given `openContextWait` at most: a slow read drops its field, never
    /// the ping.
    private func gatherOpenContext() async -> OpenContext {
        let readContext = openContext
        let readStorefront = storefront
        let context = await firstResult(within: Self.openContextWait) {
            async let base = readContext()
            async let country = readStorefront()
            var out = await base
            out.storefront = await country
            return out
        } ?? OpenContext()
        return OpenContext(
            storefront: ContextMappers.nonEmpty(context.storefront),
            pushPermission: ContextMappers.nonEmpty(context.pushPermission),
            deviceClass: ContextMappers.nonEmpty(context.deviceClass)
        )
    }

    func requestTookOff() { requestsInFlight += 1 }

    func requestLanded() {
        requestsInFlight -= 1
        guard requestsInFlight == 0 else { return }
        let waiters = landingWaiters
        landingWaiters = []
        for waiter in waiters { waiter.resume() }
    }

    /// Suspends until no request about the current user is under way.
    func waitForRequestsInFlight() async {
        while requestsInFlight > 0 { await withCheckedContinuation { landingWaiters.append($0) } }
    }

    static func utcDay(_ date: Date) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    func setAttributes(_ attributes: [String: String]) async {
        await send(Self.identifyPath, attributesPayload(attributes))
    }

    func attributesPayload(_ attributes: [String: String]) -> IdentifyPayload {
        identifyPayload(for: appUserId, attributes, userHash: storage.userHash)
    }

    func attribute(originalTransactionId: String, productId: String?, jws: String? = nil) async {
        await send(Self.attributePath, attributionPayload(originalTransactionId, productId: productId, jws: jws))
    }

    /// Nil when the purchase is reported for this user already.
    func attributionPayload(_ originalTransactionId: String, productId: String?, jws: String?) -> AttributePayload? {
        let user = appUserId
        if storage.sentTransactions[originalTransactionId] == user {
            log.debug("txn \(originalTransactionId) already attributed to \(user), skipped")
            return nil
        }
        return AttributePayload(
            appUserId: user,
            bundleId: device.bundleId,
            originalTransactionId: originalTransactionId,
            productId: productId,
            jws: jws,
            installId: storage.installId
        )
    }

    static let attributePath = "/api/sdk/v1/attribute"

    /// The server or this device has the purchase for good. Said any earlier,
    /// a purchase would be lost with an app that ends in between, because
    /// nobody would report it again.
    private func noteReported(_ request: PendingRequest) {
        guard request.path == Self.attributePath,
              let purchase = try? JSONDecoder().decode(AttributePayload.self, from: request.body),
              // Whoever is here by now did not buy it.
              purchase.appUserId == appUserId
        else { return }
        storage.sentTransactions[purchase.originalTransactionId] = purchase.appUserId
    }

    /// Delivers what is in the queue in its order; stops at the first failure.
    ///
    /// A flush asked for while another runs waits for it, then drains what is
    /// left, so two never deliver the same request. One that is `patient` tries
    /// each request several times. Requests made in one go share it: what was in
    /// the queue when it began has had its chance.
    func flush(patient: Bool = false) async {
        let earlier = patientDrains
        while let running = drainTask {
            await running.value
            // Its own flush clears it; until that has run, this one does.
            if drainTask == running { drainTask = nil }
        }
        if patient {
            guard patientDrains == earlier else { return }
            patientDrains += 1
        }
        let task = Task { await drain(attempts: patient ? 3 : 1) }
        drainTask = task
        await task.value
        if drainTask == task { drainTask = nil }
    }

    /// Delivers the queue head first. The file is read again after each
    /// delivery rather than held across it: a send that fails meanwhile
    /// appends to it, and a stale copy saved at the end would undo that. No
    /// more requests than the queue can hold, so a file that fills up as fast
    /// as it empties does not keep this going forever.
    private func drain(attempts: Int) async {
        for _ in 0..<queue.maxCount {
            guard let item = queue.load().first else { return }
            log.debug("flushing queued \(item.path)")
            if item.path == Self.adServicesPath, !options.enableAdServicesAttribution {
                // Queued while the option was on. The app has turned it off
                // since, so the token is not sent.
                log.debug("AdServices is off, dropped the queued token")
                guard removeHead(item) else { return }
                continue
            }
            let keys = item.access.map(keysForRequest) ?? []
            guard await deliver(path: item.path, attempts: attempts, keys: keys, body: { currentBody(of: item) })
            else { return }
            if item.path == Self.adServicesPath { storage.adServicesSent = true }
            guard removeHead(item) else { return }
        }
    }

    /// A removal that did not land would leave the item at the head, and the
    /// drain would send it again until the server refused, so it stops.
    private func removeHead(_ item: PendingRequest) -> Bool {
        guard queue.removeHead(item) else {
            log.error("could not rewrite the queue on disk; the rest waits for later")
            return false
        }
        return true
    }

    /// What a queued request sends now. A purchase that was reported for the
    /// current user already goes out under that user: the server keeps whichever
    /// link lands last, and one that was queued before 0.13.0 may land after a
    /// newer one that was not. That would hand the purchase back to a user the
    /// server has merged away. Not while a login waits behind it: the server
    /// would hear of the new user from this request, and only then that it is
    /// the one it knows. Its `jws` stays, and the server only ever counts that
    /// in the link's favor. A batch does not go out when it is no longer the
    /// first in the queue: automatic events were switched off meanwhile, and
    /// what is left of it comes next.
    private func currentBody(of item: PendingRequest) -> Data? {
        if item.isOnlyEvents {
            return queue.load().first == item ? withoutForbiddenEvents(item)?.body : nil
        }
        guard item.path == Self.attributePath,
              var payload = try? JSONDecoder().decode(AttributePayload.self, from: item.body),
              let owner = storage.sentTransactions[payload.originalTransactionId],
              owner == appUserId, owner != payload.appUserId, !loginIsWaiting
        else { return item.body }
        payload.appUserId = owner
        return (try? Payloads.encoder.encode(payload)) ?? item.body
    }

    /// What the server says about this app. Nil without an answer, which is
    /// never worth a second try: nothing is lost by asking later.
    func ask<Answer: Decodable>(_ path: String, _ more: [URLQueryItem] = []) async -> Answer? {
        var components = URLComponents(
            url: options.baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false
        )
        components?.queryItems = [
            URLQueryItem(name: "bundleId", value: device.bundleId),
            URLQueryItem(name: "platform", value: device.platform),
        ] + more
        guard let url = components?.url else { return nil }
        let headers = await requestHeaders()
        do {
            let response = try await transport.get(url: url, headers: headers)
            guard (200..<300).contains(response.status) else {
                log.warn("\(response.status) from \(path)")
                return nil
            }
            return try? JSONDecoder().decode(Answer.self, from: response.body)
        } catch {
            log.debug("network error on \(path): \(error.localizedDescription)")
            return nil
        }
    }

    // MARK: - Store environment

    /// Resolves the StoreKit environment once, off the hot path. Best-effort:
    /// platforms and OS versions without AppTransaction simply omit the
    /// field, which the server reads as Production.
    func startStoreEnvironmentResolution() {
        guard storeEnvironment == nil, storeEnvironmentTask == nil else { return }
        let source = storeEnvironmentSource
        storeEnvironmentTask = Task.detached(priority: .utility) { [weak self] in
            guard let environment = await source() else { return }
            await self?.setStoreEnvironment(environment)
        }
    }

    func setStoreEnvironment(_ environment: String) {
        storeEnvironment = environment
    }

    /// Waits for an environment resolution still under way, up to `timeout`.
    /// Returns at once when it has landed, failed, or never started.
    func awaitStoreEnvironment(upTo timeout: TimeInterval) async {
        guard storeEnvironment == nil, let task = storeEnvironmentTask else { return }
        // Whichever lands first resumes the caller; the resolution itself
        // keeps running for later fetches.
        let id = UUID()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            environmentWaiters[id] = continuation
            Task {
                await task.value
                self.resumeEnvironmentWaiter(id)
            }
            Task {
                try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                self.resumeEnvironmentWaiter(id)
            }
        }
    }

    private func resumeEnvironmentWaiter(_ id: UUID) {
        environmentWaiters.removeValue(forKey: id)?.resume()
    }

    // MARK: - Attestation state

    private func ensureEnrollmentStarted() {
        guard enrollmentTask == nil, attestationOutcome == nil else { return }
        let attestation = self.attestation
        enrollmentTask = Task {
            let outcome = await attestation.enroll()
            self.enrollmentResolved(outcome)
        }
    }

    /// The session's attestation outcome, waiting up to `enrollmentWait`
    /// for in-flight enrollment. Times out to `.pending` (request goes
    /// unattested; a later request can still pick up the token).
    private func resolveAttestation() async -> AttestationOutcome {
        if let outcome = attestationOutcome { return outcome }
        ensureEnrollmentStarted()
        await waitForResolution(upTo: enrollmentWait)
        return attestationOutcome ?? .unattested(.pending)
    }

    private func enrollmentResolved(_ outcome: AttestationOutcome) {
        // The Keychain could not be read. It may when the next request asks.
        if outcome == .unattested(.pending) { enrollmentTask = nil } else { attestationOutcome = outcome }
        for continuation in waiters.values { continuation.resume() }
        waiters.removeAll()
    }

    /// The outcome as it stands RIGHT NOW, no waiting. The paywall path
    /// uses this: on a fresh install the enrollment grace would block the
    /// money path, and the quarantine path answers unattested calls fine.
    func currentAttestation() -> AttestationOutcome {
        attestationOutcome ?? .unattested(.pending)
    }

    /// Parks the caller until enrollment resolves or the deadline passes,
    /// whichever comes first. Enrollment itself is never cancelled.
    private func waitForResolution(upTo timeout: TimeInterval) async {
        guard attestationOutcome == nil else { return }
        let id = UUID()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            waiters[id] = continuation
            Task {
                try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                self.timeOutWaiter(id)
            }
        }
    }

    private func timeOutWaiter(_ id: UUID) {
        waiters.removeValue(forKey: id)?.resume()
    }

    /// A 401 with a token means the server no longer accepts it. Clear it
    /// and re-enroll once per session; a second 401 goes unattested.
    private func handleUnauthorized() {
        storage.deviceToken = nil
        if reenrolledAfter401 {
            log.error("401 after re-enrollment, continuing unattested this session")
            attestationOutcome = .unattested(.enrollFailed)
            enrollmentTask = nil
        } else {
            reenrolledAfter401 = true
            log.warn("401 with device token, re-enrolling once")
            attestationOutcome = nil
            let attestation = self.attestation
            enrollmentTask = Task {
                let outcome = await attestation.enroll()
                self.enrollmentResolved(outcome)
            }
        }
    }

    // MARK: - Internals

    func identifyPayload(
        for userId: String, _ attributes: [String: String]?, userHash: String?
    ) -> IdentifyPayload {
        IdentifyPayload(
            appUserId: userId,
            bundleId: device.bundleId,
            platform: device.platform,
            osVersion: device.osVersion,
            deviceModel: device.deviceModel,
            locale: device.locale,
            attributes: attributes,
            userHash: userHash,
            installId: storage.installId
        )
    }

    func reattributeSentTransactions() async {
        let user = appUserId
        for (txn, sentAs) in storage.sentTransactions where sentAs != user {
            // Somebody else may be here by now. What there is no room for comes
            // with the next look or launch.
            guard appUserId == user, hasRoomForPurchases else { return }
            await attribute(originalTransactionId: txn, productId: nil)
        }
    }

    /// Only for requests the server may get twice.
    func send<Payload: UserPayload>(_ path: String, _ payload: Payload?) async {
        guard let line = lineUp(path, payload) else { return }
        await sendLine(to: line.request, isWritten: line.isWritten)
    }

    /// `send` for the calls an app makes: the request is in line when this
    /// returns, and does not hold up the next call.
    /// Returns whether that is certain: it is written down, or there is nothing
    /// to send.
    @discardableResult
    func post<Payload: UserPayload>(_ path: String, _ payload: @Sendable (isolated HogClient) -> Payload?) -> Bool {
        guard let line = lineUp(path, payload(self)) else { return true }
        Task { await sendLine(to: line.request, isWritten: line.isWritten) }
        return line.isWritten
    }

    /// Writes a request down behind everything that was called before it. This
    /// waits for nothing, so the app can end at any moment from here on, and no
    /// older property ever replaces a newer one.
    ///
    /// What comes after a login waits with it: the server would hear of the new
    /// user from this request, and only then that it is the one it knows.
    private func lineUp(_ path: String, _ payload: (some UserPayload)?) -> (request: PendingRequest, isWritten: Bool)? {
        guard let payload, let body = encode(payload, for: path) else { return nil }
        let request = PendingRequest(path: path, body: body)
        let isWritten = waitsWithLogin(request) || queue.append(request)
        if isWritten { noteReported(request) }
        return (request, isWritten)
    }

    /// Sends everything up to and with this request.
    private func sendLine(to request: PendingRequest, isWritten: Bool) async {
        await sendLogins()
        await flush(patient: isWritten)
        guard isWritten else { return await sendUnwritten(request) }
        let left = queue.load()
        guard left.contains(request) else { return }
        log.info("queued \(request.path) for later delivery")
        guard left.first != request, !loginIsWaiting else { return }
        // The server may fail on an older one, and go on doing so. That must not
        // hold up everything new, so this one gets a try of its own. It stays in
        // line, because it has to come after the older ones in the end.
        requestTookOff()
        defer { requestLanded() }
        _ = await deliver(path: request.path, attempts: 1, body: { currentBody(of: request) })
    }

    /// Storage did not take it, so the server gets it now or nobody does.
    func sendUnwritten(_ request: PendingRequest) async {
        requestTookOff()
        defer { requestLanded() }
        if !loginIsQueued, await deliver(path: request.path, body: request.body, attempts: 3) {
            noteReported(request)
        } else {
            log.warn("\(request.path) is lost: it cannot be written down, and the server does not get it")
        }
    }

    /// For what is written down elsewhere until then. Never ahead of the queue:
    /// with a backlog that will not drain right now, the request joins the end
    /// of it. Returns false when neither the server nor the queue took it.
    func sendBehindQueue(_ path: String, _ payload: some Encodable) async -> Bool {
        guard let body = encode(payload, for: path) else { return true }
        await flush()
        guard queue.load().isEmpty, await deliver(path: path, body: body, attempts: 3) else {
            return enqueue(path, body)
        }
        await flush()
        return true
    }

    private func encode(_ payload: some Encodable, for path: String) -> Data? {
        let body = try? Payloads.encoder.encode(payload)
        if body == nil { log.error("failed to encode payload for \(path)") }
        return body
    }

    /// Keeps a request that could not be delivered for the next flush.
    /// Returns whether it was kept.
    @discardableResult
    func enqueue(_ path: String, _ body: Data, access: String? = nil) -> Bool {
        guard queue.append(PendingRequest(path: path, body: body, access: access)) else {
            log.warn("\(path) not queued: the queue is full or cannot be written")
            return false
        }
        log.info("queued \(path) for later delivery")
        return true
    }

    /// Enrolled requests carry the device token; everything else says why
    /// it doesn't, so the server can label the write.
    func requestHeaders() async -> [String: String] {
        var headers = ["Content-Type": "application/json"]
        switch await resolveAttestation() {
        case .enrolled(let token):
            headers["Authorization"] = "Bearer \(token)"
        case .unattested(let reason):
            headers["X-RevenueHog-Unattested"] = reason.rawValue
        }
        return headers
    }

    /// Returns true when delivered (or permanently rejected; a request the
    /// server will never accept is dropped, not retried forever).
    func deliver(path: String, body: Data, attempts: Int) async -> Bool {
        await deliver(path: path, attempts: attempts, body: { body })
    }

    /// `body` is asked right before every attempt, because automatic events can
    /// be switched off while a request waits. Nil means that nothing of it may
    /// be sent any more, which is as good as delivered.
    func deliver(path: String, attempts: Int, keys: [String] = [], body: () -> Data?) async -> Bool {
        await deliverResponse(path: path, attempts: attempts, keys: keys, body: body) != nil
    }

    /// The final response when delivered (2xx) or permanently rejected
    /// (anything the server will never accept); nil when the request should
    /// be queued and retried later (network error, 429, 5xx).
    func deliverResponse(
        path: String, attempts: Int, keys: [String] = [], body: () -> Data?
    ) async -> TransportResponse? {
        for attempt in 0..<attempts {
            if attempt > 0 { try? await Task.sleep(nanoseconds: UInt64(backoff(attempt - 1) * 1_000_000_000)) }
            guard let response = await exchange(path: path, keys: keys, body: body) else { continue }
            switch response.status {
            case 200..<300:
                if path == Self.openPath || path == Self.eventsPath { noteAutomaticOff(in: response.body) }
                return response
            case 401:
                log.error("401 from \(path) while unattested, dropped")
                return response // never accepted; don't retry forever
            case 429, 500..<600:
                log.warn("\(response.status) from \(path), backing off")
            default:
                log.error("\(response.status) from \(path), dropped")
                return response
            }
        }
        return nil
    }

    static let accessKeyHeader = "X-RevenueHog-Access-Key"

    /// One try, and another one right away when the server no longer takes the
    /// device token. Nil when nobody answered. `keys` open what was written with
    /// them (`AccessKey`).
    func exchange(path: String, keys: [String] = [], body: () -> Data?) async -> TransportResponse? {
        let url = options.baseURL.appendingPathComponent(path)
        while true {
            var headers = await requestHeaders()
            if !keys.isEmpty { headers[Self.accessKeyHeader] = keys.joined(separator: ",") }
            guard let body = body() else { return TransportResponse(status: 204, body: Data()) }
            do {
                let response = try await transport.post(url: url, body: body, headers: headers)
                guard response.status == 401, headers["Authorization"] != nil else { return response }
                handleUnauthorized()
                // Again with fresh credentials. `handleUnauthorized` sees to it
                // that this ends.
            } catch {
                log.debug("network error on \(path): \(error.localizedDescription)")
                return nil
            }
        }
    }
}

/// Default StoreKit environment reader: AppTransaction's environment
/// ("Production" | "Sandbox" | "Xcode"), or nil where AppTransaction is
/// unavailable or does not verify.
enum StoreEnvironmentSource {
    @Sendable static func current() async -> String? {
        #if canImport(StoreKit)
        if #available(iOS 16.0, macOS 13.0, tvOS 16.0, watchOS 9.0, *) {
            guard let result = try? await AppTransaction.shared,
                  case .verified(let transaction) = result
            else { return nil }
            return transaction.environment.rawValue
        }
        #endif
        return nil
    }
}
