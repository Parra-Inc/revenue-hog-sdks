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
    /// Callers waiting for the open ping in flight to finish (see `identify`).
    private var openWaiters: [CheckedContinuation<Void, Never>] = []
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
    /// Whether the last flush of events left a login in the request queue.
    var loginWaits = false

    // What the SDK records by itself: AutomaticEvents.swift, Sessions.swift,
    // Screens.swift, SignIns.swift and Purchases.swift extend this actor.

    /// What the system says about the app, in the order it happened.
    let mailbox = Mailbox()
    /// Watches the system. Injectable, because tests have none to watch.
    let capture: AutomaticCapturing
    var gate: AutomaticGate
    /// What `gate` was in the beginning, for `prepareCapture()`.
    let gateAtStart: AutomaticGate
    /// True once another client took over.
    var isRetired = false
    var isOnScreen = false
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
        openContext: @escaping @Sendable () async -> OpenContext = OpenContextSource.current,
        isForeground: @escaping @Sendable () async -> Bool = { await Lifecycle.isActive() },
        capture: AutomaticCapturing = AutomaticCapture.shared,
        recordsAutomaticEvents: Bool = AutomaticCapture.isSupported,
        sessionProcess: SessionProcess = .current
    ) {
        self.capture = capture
        self.sessionProcess = sessionProcess
        self.storeEnvironmentSource = storeEnvironmentSource
        self.openContext = openContext
        self.isForeground = isForeground
        self.legacyAdServicesFlag = legacyAdServicesFlag
        self.adServicesToken = adServicesToken
        self.storefront = storefront
        self.eventFlushDelay = eventFlushDelay
        self.options = options
        // Every request, attestation included, carries the SDK header.
        let transport = SDKHeaderTransport(inner: transport)
        self.transport = transport
        let storage = Storage(store: store, secure: secureStore)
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
        let log = Logger(level: options.logLevel)
        self.log = log
        let dir = queueDirectory
            ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("revenuehog", isDirectory: true)
        self.queue = DiskQueue(directory: dir)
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
    }

    /// The id events are reported under right now: the identified user,
    /// or the persisted anonymous id before login.
    var appUserId: String { storage.userId ?? storage.anonymousId }

    /// The persisted install id (see `Storage.installId`).
    var installId: String { storage.installId }

    // MARK: - Operations

    /// Called once from `configure()`: kicks off App Attest enrollment,
    /// replays anything still queued from a previous launch, and sends the
    /// daily open ping if the app is already in the foreground.
    func start() async {
        ensureEnrollmentStarted()
        startStoreEnvironmentResolution()
        prepareAutomaticEvents()
        // The session that just began can wait for the next batch. Only what an
        // earlier launch could not send is worth a request of its own.
        await flushAll(sessionsAlone: sessionsLeftOver == true)
        // Only the person bringing the app forward counts as an open. A
        // background launch skips it, and a foreground launch that is not
        // active yet gets it from the "became active" notification.
        if await isForeground() {
            await sendDailyOpen()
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
        await flushEvents(sessionsAlone ? .alsoAlone : .withEvents)
        // Else the queue has just been tried.
        if !loginWaits { await flush() }
    }

    /// One `POST /api/sdk/v1/open` per device per UTC day (and one more
    /// after an app or SDK update that day), under the current app user id (the anonymous id before login). The server creates the
    /// user on first open and records the day as active. Called when the
    /// app becomes active, and at launch if it already is, so a session
    /// resumed from the background on a new day still counts and a
    /// background launch does not. Best-effort and never queued: a
    /// missed day is simply retried on the next launch or foreground.
    func sendDailyOpen() async {
        let today = Self.openKey(day: Self.utcDay(now()), device: device)
        guard storage.lastOpenDay != today else {
            log.debug("open already sent today, skipped")
            return
        }
        // Launch and the first "became active" arrive together, and this
        // method suspends below: without the flag both would send.
        guard !openInFlight else { return }
        openInFlight = true
        defer {
            openInFlight = false
            let waiters = openWaiters
            openWaiters = []
            for waiter in waiters { waiter.resume() }
        }
        // The server files the day under production or sandbox from this
        // field, so a cold-start ping waits for StoreKit like a paywall
        // fetch does, then goes without it.
        await awaitStoreEnvironment(upTo: Self.storeEnvironmentWait)
        let context = await gatherOpenContext()
        let payload = OpenPayload(
            appUserId: appUserId,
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
            installSource: ContextMappers.installSource(environment: storeEnvironment)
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

    /// Suspends until the open ping in flight, if any, has finished.
    private func waitForOpenInFlight() async {
        guard openInFlight else { return }
        await withCheckedContinuation { openWaiters.append($0) }
    }

    static func utcDay(_ date: Date) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    func identify(userId: String, attributes: [String: String]? = nil) async {
        let trimmed = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            log.warn("identify called with empty userId, ignored")
            return
        }
        // An open ping still in flight carries the anonymous id. Let it land
        // first: if this identify overtook it, the server would merge
        // nothing, then create the anonymous user from the late ping, and
        // the person would count as two users from then on.
        await waitForOpenInFlight()
        // The first identify after anonymous use carries the anonymous id so
        // the server merges that customer (opens, purchases) into this one.
        let anonymousId = storage.userId == nil ? storage.anonymousId : nil
        if storage.userId != trimmed {
            // The appUserId sent on paywall fetches is how purchases join
            // experiment results; a cached answer from the old identity
            // would leave the new one unlinked.
            storage.paywallCache = [:]
        }
        let previous = appUserId
        storage.userId = trimmed
        moveSessions(from: previous, to: trimmed, isSamePerson: anonymousId != nil)
        var payload = identifyPayload(attributes: attributes)
        payload.anonymousAppUserId = anonymousId
        // Events tracked before login, and anything still queued, must reach
        // the server before this identify does: the merge moves what the
        // anonymous user has at that moment, and anything later would land on
        // a new anonymous user nothing merges.
        //
        // Not the session totals of someone who logs in. They are under the
        // new id already, and the server would create that user from them,
        // where it can simply rename the anonymous one.
        let isLogin = anonymousId != nil
        await flushEvents(isLogin ? .leftOut : .withEvents)
        await sendBehindQueue(Self.identifyPath, payload)
        await reattributeSentTransactions(to: trimmed)
        await flush()
        // With the identify still in the queue they would get there first.
        if isLogin, queue.load().isEmpty { await flushEvents(.alsoAlone) }
    }

    func setAttributes(_ attributes: [String: String]) async {
        await send(Self.identifyPath, identifyPayload(attributes: attributes))
    }

    func attribute(originalTransactionId: String, productId: String?, jws: String? = nil) async {
        let user = appUserId
        if storage.sentTransactions[originalTransactionId] == user {
            log.debug("txn \(originalTransactionId) already attributed to \(user), skipped")
            return
        }
        let payload = AttributePayload(
            appUserId: user,
            bundleId: device.bundleId,
            originalTransactionId: originalTransactionId,
            productId: productId,
            jws: jws
        )
        var sent = storage.sentTransactions
        sent[originalTransactionId] = user
        storage.sentTransactions = sent
        await send(Self.attributePath, payload)
    }

    static let attributePath = "/api/sdk/v1/attribute"

    /// Forgets the identified user and anonymous id (e.g. on logout).
    /// Device enrollment survives; it is not tied to a user, and so does
    /// the installId (it keys experiment assignment to the DEVICE).
    /// Only identity rotates: queued requests and buffered events keep the
    /// appUserId they were created with and still deliver.
    func reset() {
        let previous = appUserId
        storage.resetIdentity()
        moveSessions(from: previous, to: appUserId, isSamePerson: false)
        storage.paywallCache = [:]
        log.info("reset, new anonymous id issued")
    }

    /// Replays queued requests in order; stops at the first failure.
    ///
    /// A flush asked for while another runs waits for it, then drains what is
    /// left, so two never deliver the same request. A drain that stops early
    /// can leave an attribution queued behind one sent since; it then goes out
    /// under its transaction's newer owner (see `currentBody(of:)`).
    func flush() async {
        while let running = drainTask {
            await running.value
            // Its own flush clears it; until that has run, this one does.
            if drainTask == running { drainTask = nil }
        }
        let task = Task { await drain() }
        drainTask = task
        await task.value
        if drainTask == task { drainTask = nil }
    }

    /// Delivers the queue head first. The file is read again after each
    /// delivery rather than held across it: a send that fails meanwhile
    /// appends to it, and a stale copy saved at the end would undo that. No
    /// more requests than the queue can hold, so a file that fills up as fast
    /// as it empties does not keep this going forever.
    private func drain() async {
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
            guard await deliver(path: item.path, attempts: 1, body: { currentBody(of: item) }) else { return }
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

    /// What a queued request sends now. An attribution goes out under the user
    /// its transaction was last reported for: identify re-sends each one for
    /// the new user straight away, and the server keeps whichever link lands
    /// last, so an older one replayed after that would hand the purchase back
    /// to a user the server has merged away. Its `jws` stays, and the server
    /// only ever counts that in the link's favor. A batch does not go out when
    /// it is no longer the first in the queue: automatic events were switched
    /// off meanwhile, and what is left of it comes next.
    private func currentBody(of item: PendingRequest) -> Data? {
        if item.isEventBatch {
            return queue.load().first == item ? withoutForbiddenEvents(item)?.body : nil
        }
        guard item.path == Self.attributePath,
              var payload = try? JSONDecoder().decode(AttributePayload.self, from: item.body),
              let owner = storage.sentTransactions[payload.originalTransactionId],
              owner != payload.appUserId
        else { return item.body }
        payload.appUserId = owner
        return (try? Payloads.encoder.encode(payload)) ?? item.body
    }

    // MARK: - Store environment

    /// Resolves the StoreKit environment once, off the hot path. Best-effort:
    /// platforms and OS versions without AppTransaction simply omit the
    /// field, which the server reads as Production.
    private func startStoreEnvironmentResolution() {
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
        attestationOutcome = outcome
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

    private func identifyPayload(attributes: [String: String]?) -> IdentifyPayload {
        IdentifyPayload(
            appUserId: appUserId,
            bundleId: device.bundleId,
            platform: device.platform,
            osVersion: device.osVersion,
            deviceModel: device.deviceModel,
            locale: device.locale,
            attributes: attributes
        )
    }

    private func reattributeSentTransactions(to userId: String) async {
        for (txn, sentAs) in storage.sentTransactions where sentAs != userId {
            await attribute(originalTransactionId: txn, productId: nil)
        }
    }

    func send(_ path: String, _ payload: some Encodable) async {
        guard let body = try? Payloads.encoder.encode(payload) else {
            log.error("failed to encode payload for \(path)")
            return
        }
        if await deliver(path: path, body: body, attempts: 3) {
            await flush()
        } else {
            enqueue(path, body)
        }
    }

    /// Like `send`, but never ahead of the queue: with a backlog that will not
    /// drain right now, the request joins the end of it.
    func sendBehindQueue(_ path: String, _ payload: some Encodable) async {
        await flush()
        guard queue.load().isEmpty else {
            guard let body = try? Payloads.encoder.encode(payload) else {
                log.error("failed to encode payload for \(path)")
                return
            }
            enqueue(path, body)
            return
        }
        await send(path, payload)
    }

    /// Keeps a request that could not be delivered for the next flush.
    /// Returns whether it was kept.
    @discardableResult
    func enqueue(_ path: String, _ body: Data) -> Bool {
        guard queue.append(PendingRequest(path: path, body: body)) else {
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
    func deliver(path: String, attempts: Int, body: () -> Data?) async -> Bool {
        await deliverResponse(path: path, attempts: attempts, body: body) != nil
    }

    /// The final response when delivered (2xx) or permanently rejected
    /// (anything the server will never accept); nil when the request should
    /// be queued and retried later (network error, 429, 5xx).
    func deliverResponse(path: String, attempts: Int, body: () -> Data?) async -> TransportResponse? {
        let url = options.baseURL.appendingPathComponent(path)
        var attempt = 0
        while attempt < attempts {
            let headers = await requestHeaders()
            guard let body = body() else { return TransportResponse(status: 204, body: Data()) }
            do {
                let response = try await transport.post(url: url, body: body, headers: headers)
                switch response.status {
                case 200..<300:
                    if path == Self.openPath || path == Self.eventsPath { noteAutomaticOff(in: response.body) }
                    return response
                case 401:
                    guard headers["Authorization"] != nil else {
                        log.error("401 from \(path) while unattested, dropped")
                        return response // never accepted; don't retry forever
                    }
                    handleUnauthorized()
                    continue // resend with refreshed auth; bounded by handleUnauthorized
                case 429, 500..<600:
                    log.warn("\(response.status) from \(path), backing off")
                default:
                    log.error("\(response.status) from \(path), dropped")
                    return response
                }
            } catch {
                log.debug("network error on \(path): \(error.localizedDescription)")
            }
            attempt += 1
            if attempt < attempts {
                try? await Task.sleep(nanoseconds: UInt64(backoff(attempt - 1) * 1_000_000_000))
            }
        }
        return nil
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
