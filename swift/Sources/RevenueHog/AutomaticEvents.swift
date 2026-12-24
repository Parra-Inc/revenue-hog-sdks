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

    /// What is on when an app does not choose. All of them today. A group that
    /// is added later can start out switched off.
    public static let standard: Set<AutomaticEvent> = Set(allCases)
}

extension AutomaticEvent {
    /// Sessions go out as totals and not as events. This name stands for them
    /// in the server's list.
    static let session = "rh_session"
    /// Every automatic event, in the server's list.
    static let everything = "*"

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
        return Set(groups.flatMap(\.names)).subtracting(off)
    }

    func allows(_ name: String) -> Bool { names.contains(name) }

    /// The ones `AutomaticCapture` looks out for. Sessions and purchases are
    /// followed without it.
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
    /// A page that is opened again this soon was opened once.
    static let sameVisit: TimeInterval = 5
    private static let visits: Set<String> = ["rh_manage_subscription_opened", "rh_review_page_opened"]

    private var day = ""
    private var counts: [String: Int] = [:]
    private var lastVisit: [String: Date] = [:]

    /// Whether one more may be recorded, which is then counted.
    mutating func admit(_ name: String, at: Date) -> Bool {
        if Self.visits.contains(name) {
            if let last = lastVisit[name], abs(at.timeIntervalSince(last)) < Self.sameVisit { return false }
        }
        let today = HogClient.utcDay(at)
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
    func start(
        names: Set<String>,
        methodWrapping: Bool,
        statuses: [String: String],
        saveStatuses: @escaping @Sendable ([String: String]) -> Void,
        report: @escaping AutomaticCapture.Report
    )
    func stop()
}

extension AutomaticCapture: AutomaticCapturing {}

/// Runs pieces of work one after the other, in the order they were handed
/// over. What happens to the app has to reach the client in the order it
/// happened, and a `Task` for each does not promise that.
///
/// Nothing in here may wait for the network, because everything behind it
/// waits too.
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

    /// Called once from `configure()`, ahead of every other signal: takes out
    /// what may not be sent any more, starts to watch the system, and counts
    /// the session if the app is already on screen. `previous` is the client
    /// this one replaces, which has to let go of the system first.
    func startAutomaticEvents(replacing previous: HogClient? = nil) async {
        if let previous {
            await previous.mailbox.settle()
            await previous.retire()
        }
        prepareAutomaticEvents()
        watchTheSystem()
        if await isForeground() { cameToForeground(at: now()) }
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
    func retire() {
        isRetired = true
        capture.stop()
        #if canImport(StoreKit)
        PaymentQueueWatch.shared.stop()
        #endif
    }

    /// `RevenueHog.setAutomaticEventsEnabled(_:)`, which has already
    /// remembered the choice. Switching off also forgets what was recorded and
    /// not sent, because that is what withdrawing consent means.
    func switchAutomaticEvents(on: Bool) {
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
        if isOnScreen { cameToForeground(at: now()) }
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
            statuses: storage.permissionStatuses,
            saveStatuses: { [weak self] statuses in
                mailbox.post { [weak self] in await self?.keepPermissionStatuses(statuses) }
            },
            report: { [weak self] name, properties, at in
                let properties = properties.compactMapValues(PropertyValue.init(captured:))
                mailbox.post { [weak self] in await self?.recordAutomatic(name, properties, at: at) }
            }
        )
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

    /// Records an automatic event if everything allows it. Never waits for
    /// the network.
    func recordAutomatic(_ name: String, _ properties: [String: PropertyValue] = [:], at: Date) {
        guard gate.allows(name) else { return }
        var limits = storage.automaticLimits
        guard limits.admit(name, at: at) else {
            log.debug("\(name) not recorded, there were too many")
            return
        }
        storage.automaticLimits = limits
        let isFull = buffer(BufferedEvent(
            name: name,
            properties: properties.isEmpty ? nil : properties,
            at: Int64(at.timeIntervalSince1970 * 1000),
            appUserId: appUserId
        ))
        if isFull { Task { await flushEvents() } }
    }

    /// Takes automatic events that may not be recorded any more out of
    /// everything that is waiting to be sent.
    private func dropWhatIsNotAllowed() {
        let mayStay: @Sendable (BufferedEvent) -> Bool = { [gate] in !$0.isAutomatic || gate.allows($0.name) }
        storage.inOneStep {
            let waiting = storage.eventBuffer
            let kept = waiting.filter(mayStay)
            if kept.count < waiting.count { storage.eventBuffer = kept }
        }
        queue.rewrite { item in
            guard item.isEventBatch,
                  var batch = try? JSONDecoder().decode(EventBatchPayload.self, from: item.body),
                  !batch.events.allSatisfy(mayStay)
            else { return item }
            batch.events = batch.events.filter(mayStay)
            guard !batch.events.isEmpty, let body = try? Payloads.encoder.encode(batch) else { return nil }
            return PendingRequest(path: item.path, body: body)
        }
        if !gate.allows(AutomaticEvent.session) { forgetSessions() }
        if !gate.allowsPurchases { purchases = PurchaseMemory() }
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
