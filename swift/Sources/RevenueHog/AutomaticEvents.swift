import Foundation

/// The groups of events the SDK records by itself, on iPhone and iPad. Pass a
/// set of them as `Options.automaticEvents` to keep only some.
public enum AutomaticEvent: String, CaseIterable, Sendable {
    /// The rating prompt appeared, was closed, or did not appear although the
    /// app asked for it, and the app opened its "write a review" page. The
    /// stars cannot be known.
    case reviewPrompt
    /// How often and how long people use the app, as totals per day.
    case sessions
    /// How people answered permission questions, for example for
    /// notifications or the camera.
    case permissions
    /// Purchases that were started, cancelled or failed, and restores. A
    /// finished purchase is not one of them: the server hears of it from the
    /// App Store.
    case purchases
    /// Someone opened the page to manage their subscriptions.
    case manageSubscription
    /// The share sheet was used or closed. Never what is shared.
    case sharing
    /// Someone took a screenshot. Never what is on it.
    case screenshots
    /// Someone opened the app from a notification, or with a button on one.
    /// Never what the notification says.
    case notifications
    /// Someone opened the app from a link outside of it. The domain and the
    /// campaign tags are kept, and nothing else of the link. A tap on one of
    /// the app's own short links is also counted for that link.
    case links
    /// A sign-in was finished, cancelled or failed, and who it was with.
    /// Never who signed in.
    case signIn
    /// The ways out of the app: Settings, an App Store page, a website or
    /// another app. No address is sent but the ones in `Options.ownPages`.
    case leaving
    /// Someone deleted the app and came back.
    case reinstalls
    /// How many of the app's widgets are in use, as part of the daily totals.
    /// Needs `sessions`.
    case widgets
    /// Which screens people see and which one they leave the app from, as part
    /// of the daily totals. Needs `sessions`. Off until an app asks for it.
    case screens
    /// How long the app takes to start, as part of the daily totals. Needs
    /// `sessions`. Off until an app asks for it, which then names Performance
    /// Data in its privacy answers.
    case launchTime
    /// The app crashed, hung or ran out of memory, and in which version. Off
    /// until an app asks for it, which then names Crash Data in its privacy
    /// answers.
    case stability
    /// Someone copied something in the app. Never what. Off until an app asks
    /// for it.
    case copies

    /// What is on when an app does not choose: every group but `screens`,
    /// `launchTime`, `stability` and `copies`.
    public static let standard: Set<AutomaticEvent> =
        // Any other way to write this takes a millisecond of the app's launch.
        Set(allCases.filter { ![.screens, .launchTime, .stability, .copies].contains($0) })
}

extension AutomaticEvent {
    /// Sessions go out as totals and not as events. This name stands for them
    /// in the server's list.
    static let session = "rh_session"
    // Parts of these totals, which have names of their own in that list.
    static let widgetCount = "rh_widgets"
    static let screenViews = "rh_screens"
    static let launchDuration = "rh_launch_time"
    /// Every automatic event, in the server's list.
    static let everything = "*"

    static let signInFinished = "rh_sign_in_finished"
    static let openedFromLink = "rh_opened_from_link"

    /// The names on the wire, from docs/automatic-events.md.
    var names: [String] {
        switch self {
        case .reviewPrompt:
            return [
                "rh_review_prompt_shown", "rh_review_prompt_closed",
                "rh_review_prompt_not_shown", "rh_review_page_opened",
            ]
        case .sessions: return [Self.session]
        case .permissions: return ["rh_permission_answered"]
        case .purchases:
            return [
                "rh_purchase_started", "rh_purchase_cancelled",
                "rh_purchase_failed", "rh_restore_finished",
            ]
        case .manageSubscription: return ["rh_manage_subscription_opened"]
        case .sharing: return ["rh_shared"]
        case .screenshots: return ["rh_screenshot_taken"]
        case .notifications: return ["rh_notification_opened"]
        case .links: return [Self.openedFromLink]
        case .signIn: return [Self.signInFinished]
        case .leaving: return ["rh_settings_opened", "rh_app_store_page_opened", "rh_outside_link_opened"]
        case .reinstalls: return ["rh_app_reinstalled"]
        case .widgets: return [Self.widgetCount]
        case .screens: return [Self.screenViews]
        case .launchTime: return [Self.launchDuration]
        case .stability: return ["rh_app_crashed", "rh_app_hung", "rh_app_out_of_memory"]
        case .copies: return ["rh_content_copied"]
        }
    }
}

/// Decides which automatic events are recorded. The app's options, its switch
/// at run time and the server's list all have to allow one.
struct AutomaticGate: Equatable {
    /// The groups the options leave on. Empty where nothing is recorded, like
    /// on a Mac.
    let groups: Set<AutomaticEvent>
    /// `RevenueHog.setAutomaticEventsEnabled(_:)`.
    var switchedOn: Bool
    /// The last list the server sent.
    var off: Set<String>

    init(options: Options, supported: Bool, switchedOn: Bool, off: [String]) {
        groups = supported && options.enableAutomaticEvents ? options.automaticEvents : []
        self.switchedOn = switchedOn
        self.off = Set(off)
    }

    var names: Set<String> {
        guard switchedOn, !off.contains(AutomaticEvent.everything) else { return [] }
        let names = Set(groups.flatMap(\.names)).subtracting(off)
        // These travel in the daily totals, so without totals there are none.
        return names.contains(AutomaticEvent.session) ? names : names.subtracting(Self.partsOfTotals)
    }

    private static let partsOfTotals = [
        AutomaticEvent.widgetCount, AutomaticEvent.screenViews, AutomaticEvent.launchDuration,
    ]

    func allows(_ name: String) -> Bool { names.contains(name) }

    /// The ones `AutomaticCapture` looks out for, and the parts of the totals
    /// it knows. Sessions and purchases are followed without it.
    var captured: Set<String> {
        names.subtracting(AutomaticEvent.sessions.names + AutomaticEvent.purchases.names)
    }

    /// Whether any news about a purchase is recorded.
    var allowsPurchases: Bool {
        allows("rh_purchase_started") || allows("rh_purchase_cancelled") || allows("rh_purchase_failed")
    }
}

/// Keeps a page that is opened in a loop, or a hook that misbehaves, from
/// flooding the server.
struct AutomaticLimits: Codable, Equatable {
    /// Of one name, per install and UTC day.
    static let perDay = 50
    /// A page that is opened again this soon was opened once, and an open that
    /// is told twice this soon was one.
    static let sameVisit: TimeInterval = 5
    private static let visits: Set<String> = [
        "rh_manage_subscription_opened", "rh_review_page_opened", "rh_settings_opened",
        "rh_app_store_page_opened", "rh_notification_opened", "rh_opened_from_link",
    ]

    private var day = ""
    private var counts: [String: Int] = [:]
    private var lastVisit: [String: Date] = [:]

    /// Whether one more may be recorded, which is then counted. `now` is for
    /// what happened before today and is only told now, like a crash.
    mutating func admit(_ name: String, at: Date, now: Date? = nil) -> Bool {
        if Self.visits.contains(name) {
            if let last = lastVisit[name], abs(at.timeIntervalSince(last)) < Self.sameVisit { return false }
        }
        let today = HogClient.utcDay(now ?? at)
        if day != today {
            day = today
            counts = [:]
        }
        let count = counts[name, default: 0]
        // A count below zero can only come from a damaged file.
        guard (0..<Self.perDay).contains(count) else { return false }
        counts[name] = count + 1
        if Self.visits.contains(name) { lastVisit[name] = at }
        return true
    }
}

/// What the client needs from `AutomaticCapture`, so tests can stand in for
/// the system.
protocol AutomaticCapturing: Sendable {
    func prepare(names: Set<String>, methodWrapping: Bool)
    func start(
        names: Set<String>,
        methodWrapping: Bool,
        ownPages: [String],
        statuses: [String: String],
        saveStatuses: @escaping @Sendable ([String: String]) -> Void,
        note: @escaping AutomaticCapture.Note,
        report: @escaping AutomaticCapture.Report
    )
    func stop()
}

extension AutomaticCapture: AutomaticCapturing {}

/// Runs pieces of work one after the other, in the order they were handed
/// over. What happens to the app has to reach the client in the order it
/// happened, and a `Task` for each does not promise that.
///
/// Nothing in here may wait for the network or for the main thread, because
/// everything behind it waits too.
final class Mailbox: Sendable {
    private let work: AsyncStream<@Sendable () async -> Void>.Continuation

    init() {
        let (stream, continuation) = AsyncStream.makeStream(of: (@Sendable () async -> Void).self)
        work = continuation
        Task { for await next in stream { await next() } }
    }

    deinit { work.finish() }

    func post(_ next: @escaping @Sendable () async -> Void) { work.yield(next) }

    /// Waits until everything handed over so far has run.
    func settle() async {
        await withCheckedContinuation { done in post { done.resume() } }
    }
}

extension HogClient {
    // MARK: - Automatic events

    /// Called in the middle of `configure()`, while the app waits. A link that
    /// starts the app arrives before `startAutomaticEvents` gets a turn, and
    /// the launch is over soon after. Only on the main thread, where both
    /// happen.
    nonisolated func prepareCapture() {
        let names = gateAtStart.captured
        guard Thread.isMainThread, !names.isEmpty else { return }
        capture.prepare(names: names, methodWrapping: options.enableMethodWrapping)
    }

    /// Called once from `configure()`, ahead of every other signal: takes out
    /// what may not be sent any more, starts to watch the system, and counts
    /// the session if the app is already on screen. `previous` is the client
    /// this one replaces, which has to let go of the system first.
    ///
    /// Only the main thread knows whether the app is on screen, and the app may
    /// keep it busy for a while. That is what the result waits for, and nothing
    /// in the mailbox may.
    @discardableResult
    func startAutomaticEvents(replacing previous: HogClient? = nil) async -> Task<Void, Never> {
        // Everything else in the mailbox waits behind it.
        await waitForFirstUnlock()
        if let previous {
            // The system tells only this client of the unlock.
            await previous.stopWaiting()
            await previous.mailbox.settle()
            // This client starts the capture again in a moment. Stopping it in
            // between would lose what it has just seen.
            await previous.retire(stopsCapture: false)
        }
        for page in OwnPages(options.ownPages).ignored {
            log.warn("ownPages: \"\(page)\" is no page, or one too many")
        }
        prepareAutomaticEvents()
        watchTheSystem()
        return Task {
            let isInFront = await isForeground()
            // What the system has said meanwhile is newer.
            if isInFront, isOnScreen == nil { cameToForeground(at: now()) }
        }
    }

    /// Runs before this launch records or sends anything, whichever of the two
    /// comes first.
    func prepareAutomaticEvents() {
        guard sessionsLeftOver == nil else { return }
        // The options can have changed with an app update.
        dropWhatIsNotAllowed()
        sessionsLeftOver = !storage.sessionRecords.allSatisfy(\.isAccepted)
    }

    /// Lets go of the system for good: another client takes over, or the SDK
    /// turned itself off.
    func retire(stopsCapture: Bool = true) {
        isRetired = true
        nextPurchaseLooks?.cancel()
        nextOutboxTry?.cancel()
        if stopsCapture { capture.stop() }
        #if canImport(StoreKit)
        PaymentQueueWatch.shared.stop()
        #endif
    }

    /// Lets go of everything after `stopSwitch` was used. What still waits runs
    /// into the switch.
    func leave() async {
        stopWaiting()
        retire()
        eventFlushTask?.cancel()
        await mailbox.settle()
        // The process remembers the session under way, for the next client.
        forgetSessions()
    }

    /// `RevenueHog.setAutomaticEventsEnabled(_:)`, which has already
    /// remembered the choice. Switching off also forgets what was recorded and
    /// not sent, because that is what withdrawing consent means.
    func switchAutomaticEvents(on: Bool) {
        // The settings took nothing before the first unlock.
        if hadToWait { storage.automaticEventsEnabled = on }
        guard gate.switchedOn != on else { return }
        gate.switchedOn = on
        log.info("automatic events are \(on ? "on" : "off")")
        gateChanged()
    }

    /// Reads the server's own switch out of an answer. An answer without it
    /// changes nothing, and an empty list switches everything back on.
    func noteAutomaticOff(in answer: Data) {
        guard let json = (try? JSONSerialization.jsonObject(with: answer)) as? [String: Any],
              let list = json["automaticOff"] as? [Any]
        else { return }
        let off = Set(list.compactMap { $0 as? String })
        guard off != gate.off else { return }
        storage.automaticOff = off.sorted()
        gate.off = off
        log.info("the server switched these automatic events off: \(off.isEmpty ? "none" : off.sorted().joined(separator: ", "))")
        gateChanged()
    }

    private func gateChanged() {
        dropWhatIsNotAllowed()
        watchTheSystem()
        // Sessions that were just switched on count from now.
        if isOnScreen == true { cameToForeground(at: now()) }
    }

    /// Watches what is allowed and nothing else.
    private func watchTheSystem() {
        guard !isRetired else { return }
        watchPaymentQueue()
        guard !gate.captured.isEmpty else {
            capture.stop()
            return
        }
        let mailbox = self.mailbox
        capture.start(
            names: gate.captured,
            methodWrapping: options.enableMethodWrapping,
            ownPages: options.ownPages,
            statuses: storage.permissionStatuses,
            saveStatuses: { [weak self] statuses in
                mailbox.post { [weak self] in await self?.keepPermissionStatuses(statuses) }
            },
            note: { [weak self] fact, at in
                mailbox.post { [weak self] in await self?.noteForTotals(fact, at: at) }
            },
            report: { [weak self] name, properties, at in
                let properties = properties.compactMapValues(PropertyValue.init(captured:))
                mailbox.post { [weak self] in await self?.recordCaptured(name, properties, at: at) }
            }
        )
    }

    private func recordCaptured(_ name: String, _ properties: [String: PropertyValue], at: Date) {
        switch name {
        case AutomaticEvent.signInFinished: signInFinished(properties, at: at, from: .system)
        case AutomaticEvent.openedFromLink: openedFromLink(properties, at: at)
        default: recordAutomatic(name, properties, at: at)
        }
    }

    private func watchPaymentQueue() {
        #if canImport(StoreKit)
        guard gate.allowsPurchases else {
            PaymentQueueWatch.shared.stop()
            return
        }
        let mailbox = self.mailbox
        PaymentQueueWatch.shared.start { [weak self] finding, at in
            mailbox.post { [weak self] in await self?.noteQueue(finding, at: at) }
        }
        #endif
    }

    private func keepPermissionStatuses(_ statuses: [String: String]) {
        guard gate.allows("rh_permission_answered") else { return }
        storage.permissionStatuses = statuses
    }

    /// Records an automatic event if everything allows it, and returns whether
    /// it did. Never waits for the network.
    @discardableResult
    func recordAutomatic(_ name: String, _ properties: [String: PropertyValue] = [:], at: Date) -> Bool {
        guard gate.allows(name) else { return false }
        var limits = storage.automaticLimits
        guard limits.admit(name, at: at, now: now()) else {
            log.debug("\(name) not recorded, there were too many")
            return false
        }
        storage.automaticLimits = limits
        let isFull = buffer(BufferedEvent(
            name: name,
            properties: properties.isEmpty ? nil : properties,
            at: Int64(at.timeIntervalSince1970 * 1000),
            appUserId: appUserId
        ))
        if isFull { Task { await flushEvents() } }
        return true
    }

    /// The app's own events always, automatic ones while everything allows them.
    private func maySend(_ event: BufferedEvent) -> Bool { !event.isAutomatic || gate.allows(event.name) }

    /// A queued request without the events that may not be sent any more. Nil
    /// when nothing is left of it.
    func withoutForbiddenEvents(_ item: PendingRequest) -> PendingRequest? {
        if item.isLinkTap { return gate.allows(AutomaticEvent.openedFromLink) ? item : nil }
        guard item.isEventBatch,
              var batch = try? JSONDecoder().decode(EventBatchPayload.self, from: item.body),
              !batch.events.allSatisfy(maySend)
        else { return item }
        batch.events = batch.events.filter(maySend)
        guard !batch.events.isEmpty, let body = try? Payloads.encoder.encode(batch) else { return nil }
        return PendingRequest(path: item.path, body: body)
    }

    /// Takes automatic events that may not be recorded any more out of
    /// everything that is waiting to be sent.
    private func dropWhatIsNotAllowed() {
        storage.inOneStep {
            let waiting = storage.eventBuffer
            let kept = waiting.filter(maySend)
            if kept.count < waiting.count { storage.eventBuffer = kept }
        }
        queue.rewrite(withoutForbiddenEvents)
        if !gate.allows(AutomaticEvent.session) { forgetSessions() }
        forgetPartsOfSessions()
        if !gate.allowsPurchases { purchases = PurchaseMemory() }
        if !gate.allows(AutomaticEvent.signInFinished) { signIns = EchoMemory() }
        // Read again from scratch when they are switched back on: an answer
        // from the time in between is not news any more.
        if !gate.allows("rh_permission_answered"), !storage.permissionStatuses.isEmpty {
            storage.permissionStatuses = [:]
        }
    }
}

extension PropertyValue {
    /// The plain values the capture reports.
    init?(captured value: any Sendable) {
        switch value {
        case let value as Bool: self = .bool(value)
        case let value as Double: self = .double(value)
        case let value as String: self = .string(value)
        default: return nil
        }
    }
}
