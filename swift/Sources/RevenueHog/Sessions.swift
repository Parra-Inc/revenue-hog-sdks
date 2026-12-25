import Foundation

/// The totals of one user, one UTC day and one random key, as they are sent.
struct SessionTotals: Codable, Equatable {
    var appUserId: String
    var day: String
    var key: String
    var sessions: Int
    var cold: Int
    var seconds: Int
    // Left out when they are not known, or when their group is off.
    var widgets: Int?
    var launches: Int?
    var launchMs: Int?
    var screens: [String: ScreenCount]?

    var numbers: SessionRecord.Numbers {
        .init(
            sessions: sessions, cold: cold, seconds: seconds,
            widgets: widgets, launches: launches, launchMs: launchMs, screens: screens
        )
    }
}

/// How often a screen was shown, and how often the app was left from it.
/// `[views, exits]` on the wire.
struct ScreenCount: Codable, Equatable {
    var views = 0
    var exits = 0

    init(views: Int = 0, exits: Int = 0) {
        self.views = views
        self.exits = exits
    }

    init(from decoder: Decoder) throws {
        var list = try decoder.unkeyedContainer()
        views = try list.decode(Int.self)
        exits = try list.decode(Int.self)
    }

    func encode(to encoder: Encoder) throws {
        var list = encoder.unkeyedContainer()
        try list.encode(views)
        try list.encode(exits)
    }
}

/// The same totals as they are kept on disk until the server has them.
struct SessionRecord: Codable, Equatable {
    /// What is optional here came with 0.12.0. A record from before has none
    /// of it, and what the server took of it stays taken.
    struct Numbers: Codable, Equatable {
        var sessions: Int
        var cold: Int
        var seconds: Int
        var widgets: Int?
        var launches: Int?
        var launchMs: Int?
        var screens: [String: ScreenCount]?
    }

    static let mostWidgets = 99
    /// A launch that takes longer was started ahead of time by the system.
    static let longestLaunch = 20_000
    /// Screens after that many are not counted that day.
    static let mostScreens = 30

    var appUserId: String
    /// The UTC day the sessions started on.
    var day: String
    /// Names the record within its app and day, whoever the user is. So the
    /// record can be sent as often as needed and never counts twice.
    var key: String
    var sessions = 0
    /// How many of them were the first of their process.
    var cold = 0
    /// With fractions, so that many short visits do not add up to nothing.
    var seconds: Double = 0
    /// How many of the app's widgets were in use at the last look.
    var widgets: Int?
    /// The launches that were measured, and how long they took together.
    var launches: Int?
    var launchMs: Int?
    var screens: [String: ScreenCount]?
    /// The user changed, so no other session is counted here.
    var isClosed = false
    /// The numbers the server has taken.
    var accepted: Numbers?

    /// False for numbers nobody can have counted. They come from a damaged
    /// file, and one more on top of the largest there is would crash the app.
    var isPlausible: Bool {
        let possible = 0...1_000_000
        let launches = launches ?? 0
        return possible.contains(sessions) && (0...sessions).contains(cold) && seconds >= 0
            && (0...Self.mostWidgets).contains(widgets ?? 0)
            && possible.contains(launches) && (0...launches * Self.longestLaunch).contains(launchMs ?? 0)
            && (screens ?? [:]).values.allSatisfy { possible.contains($0.views) && (0...$0.views).contains($0.exits) }
    }

    /// Within the limits of the server, which drops what is outside of them.
    var numbers: Numbers {
        let launches = launches.map { min($0, 1_000) }
        return Numbers(
            sessions: min(sessions, 1_000), cold: min(cold, 1_000), seconds: Int(min(max(seconds, 0), 86_400)),
            widgets: widgets,
            launches: launches,
            launchMs: launches.map { min(launchMs ?? 0, $0 * Self.longestLaunch) },
            screens: screens?.mapValues { .init(views: min($0.views, 10_000), exits: min($0.exits, 10_000)) }
        )
    }

    var isAccepted: Bool { accepted == numbers }

    var totals: SessionTotals {
        let numbers = numbers
        return SessionTotals(
            appUserId: appUserId, day: day, key: key,
            sessions: numbers.sessions, cold: numbers.cold, seconds: numbers.seconds,
            widgets: numbers.widgets, launches: numbers.launches, launchMs: numbers.launchMs, screens: numbers.screens
        )
    }

    // MARK: Screens

    mutating func addView(of screen: String) {
        guard isCounted(screen) else { return }
        screens = screens ?? [:]
        screens?[screen, default: ScreenCount()].views += 1
    }

    /// The view was one of the same screen under another name.
    mutating func takeBackView(of screen: String) {
        guard let count = screens?[screen] else { return }
        screens?[screen] = count.views > 1 ? ScreenCount(views: count.views - 1, exits: count.exits) : nil
        if screens?.isEmpty == true { screens = nil }
    }

    /// The app was left from this screen. Returns whether that was counted.
    mutating func addExit(from screen: String) -> Bool {
        guard isCounted(screen) else { return false }
        var count = screens?[screen] ?? ScreenCount()
        count.exits += 1
        // It was seen again when what was on top of it closed, which nobody
        // told.
        count.views = max(count.views, count.exits)
        screens = screens ?? [:]
        screens?[screen] = count
        return true
    }

    mutating func takeBackExit(from screen: String) {
        guard let exits = screens?[screen]?.exits, exits > 0 else { return }
        screens?[screen]?.exits = exits - 1
    }

    private func isCounted(_ screen: String) -> Bool {
        screens?[screen] != nil || (screens?.count ?? 0) < Self.mostScreens
    }
}

/// Counts sessions into records. A session starts when the app comes to the
/// foreground and ends when it goes to the background. Pure: it is told the
/// time and keeps nothing by itself.
struct SessionLedger {
    /// Someone who is back within this many seconds never left.
    static let sameSession: TimeInterval = 30
    static let daysKept = 7
    static let recordsKept = 14

    /// The session of this process. It is gone when the process is.
    struct Running: Equatable {
        /// The record it counts into.
        var key: String
        var isCold: Bool
        /// Time in the foreground that is not in the record yet starts here.
        /// Nil while the app is in the background.
        var since: Date?
        var leftAt: Date?
        /// The screen that got an exit then.
        var leftFrom: String?
    }

    var records: [SessionRecord]
    var running: Running?
    /// Whether this process has counted a session before.
    var hasStarted: Bool
    /// The screens that are up. Like the session, they go with the process.
    var screens = ScreenStack()

    /// The app is in the foreground. Asked twice, it counts once.
    mutating func came(at: Date, user: String) {
        if var session = running {
            if session.since != nil { return }
            // Either way around, because the clock may have been set back.
            if let left = session.leftAt, abs(at.timeIntervalSince(left)) <= Self.sameSession {
                let leftFrom = session.leftFrom
                session.since = at
                session.leftAt = nil
                session.leftFrom = nil
                running = session
                guard let index = current else { return }
                if let leftFrom { records[index].takeBackExit(from: leftFrom) }
                // Another screen came up while nobody was looking.
                if let front = screens.front, front != leftFrom { records[index].addView(of: front) }
                return
            }
        }
        begin(at: at, user: user, isCold: !hasStarted)
    }

    /// The app went to the background.
    mutating func left(at: Date) {
        guard running?.since != nil else { return }
        addTime(until: at)
        running?.since = nil
        running?.leftAt = at
        if let index = current, let front = screens.front, records[index].addExit(from: front) {
            running?.leftFrom = front
        }
    }

    /// Brings the record up to date while the session goes on.
    mutating func addTime(until at: Date) {
        guard let since = running?.since else { return }
        running?.since = at
        guard let index = current else { return }
        // A clock that was set back must not take time away.
        records[index].seconds += max(0, at.timeIntervalSince(since))
    }

    /// The record the running session counts into.
    private var current: Int? {
        guard let running else { return nil }
        return records.firstIndex { $0.key == running.key }
    }

    /// An anonymous user logged in. It is the same person, so the records move
    /// along with their keys.
    mutating func rename(_ old: String, to new: String) {
        for index in records.indices where records[index].appUserId == old {
            records[index].appUserId = new
        }
    }

    /// Somebody else uses the app from now on. The session that is running is
    /// the first one of theirs, and the widgets are still there.
    mutating func changeUser(to user: String, at: Date) {
        addTime(until: at)
        let widgets = current.flatMap { records[$0].widgets }
        for index in records.indices { records[index].isClosed = true }
        guard let session = running else { return }
        running = nil
        guard session.since != nil else { return }
        begin(at: at, user: user, isCold: session.isCold)
        if let index = current, let widgets { records[index].widgets = widgets }
    }

    // MARK: More in the same record

    mutating func noteWidgets(_ count: Int) {
        guard let index = current else { return }
        records[index].widgets = min(max(count, 0), SessionRecord.mostWidgets)
    }

    mutating func noteLaunch(milliseconds: Int) {
        guard let index = current, (0...SessionRecord.longestLaunch).contains(milliseconds) else { return }
        records[index].launches = (records[index].launches ?? 0) + 1
        records[index].launchMs = (records[index].launchMs ?? 0) + milliseconds
    }

    /// See `ScreenStack.appeared`.
    mutating func screenAppeared(_ name: String, id: String?, isAutomatic: Bool, at: Date) {
        let news = screens.appeared(name, id: id, isAutomatic: isAutomatic, at: at)
        // In the background nobody sees it. It counts once somebody is back.
        guard running?.since != nil, let index = current else { return }
        if let undone = news.undone { records[index].takeBackView(of: undone) }
        if let viewed = news.viewed { records[index].addView(of: viewed) }
    }

    mutating func screenClosed(_ id: String) { screens.closed(id) }

    /// Forgets the parts that are switched off, and what the server took of
    /// them, or every record would go out once more without them.
    mutating func keepOnly(widgets: Bool, launches: Bool, screens: Bool) {
        for index in records.indices {
            if !widgets {
                records[index].widgets = nil
                records[index].accepted?.widgets = nil
            }
            if !launches {
                records[index].launches = nil
                records[index].launchMs = nil
                records[index].accepted?.launches = nil
                records[index].accepted?.launchMs = nil
            }
            if !screens {
                records[index].screens = nil
                records[index].accepted?.screens = nil
            }
        }
        if !screens {
            self.screens = ScreenStack()
            running?.leftFrom = nil
        }
    }

    /// Brings everything up to `at` and returns what the server does not have
    /// yet.
    mutating func waiting(at: Date) -> [SessionTotals] {
        addTime(until: at)
        tidy(at: at)
        return records.filter { !$0.isAccepted }.map(\.totals)
    }

    /// The server took these. The numbers may have grown since they were sent.
    mutating func accept(_ sent: [SessionTotals], at: Date) {
        for totals in sent {
            guard let index = records.firstIndex(where: { $0.key == totals.key && $0.day == totals.day }) else { continue }
            records[index].accepted = totals.numbers
        }
        tidy(at: at)
    }

    private mutating func begin(at: Date, user: String, isCold: Bool) {
        let day = HogClient.utcDay(at)
        var index = records.lastIndex { $0.appUserId == user && $0.day == day && !$0.isClosed }
        if index == nil {
            records.append(SessionRecord(appUserId: user, day: day, key: Self.newKey()))
            index = records.count - 1
        }
        guard let index else { return }
        records[index].sessions += 1
        if isCold { records[index].cold += 1 }
        screens.sessionBegan()
        if let front = screens.front { records[index].addView(of: front) }
        running = Running(key: records[index].key, isCold: isCold, since: at)
        hasStarted = true
        tidy(at: at)
    }

    /// Drops what is over the limit, what is finished and with the server, and
    /// what the server would not take: days that are too long ago, or that a
    /// wrong clock made up.
    private mutating func tidy(at: Date) {
        let today = HogClient.utcDay(at)
        let oldest = HogClient.utcDay(at.addingTimeInterval(-Double(Self.daysKept) * 86_400))
        let newest = HogClient.utcDay(at.addingTimeInterval(86_400))
        records.removeAll { record in
            guard record.key != running?.key else { return false }
            return record.day < oldest || record.day > newest
                || (record.isAccepted && (record.isClosed || record.day < today))
        }
        if records.count > Self.recordsKept { records.removeFirst(records.count - Self.recordsKept) }
    }

    /// 16 random hex characters.
    static func newKey() -> String {
        String(format: "%016llx", UInt64.random(in: .min ... .max))
    }
}

/// The part of the ledger that lives as long as the process. An app may call
/// `configure()` again, and the session that is running must not start over.
final class SessionProcess: @unchecked Sendable {
    struct State {
        var running: SessionLedger.Running?
        var hasStarted = false
        var screens = ScreenStack()
    }

    static let current = SessionProcess()

    private let lock = NSLock()
    private var state = State()

    var value: State {
        get { lock.withLock { state } }
        set { lock.withLock { state = newValue } }
    }
}

extension HogClient {
    // MARK: - Sessions

    /// The app came to the foreground, or was found there.
    func cameToForeground(at: Date) {
        isOnScreen = true
        lookAgainAtGuest()
        guard gate.allows(AutomaticEvent.session) else { return }
        let user = appUserId
        updateSessions { $0.came(at: at, user: user) }
    }

    func wentToBackground(at: Date) {
        isOnScreen = false
        lookAgainAtGuest()
        updateSessions { $0.left(at: at) }
    }

    /// Totals the server does not have, up to this moment.
    func waitingSessions() -> [SessionTotals] {
        guard gate.allows(AutomaticEvent.session) else { return [] }
        let at = now()
        return updateSessions { $0.waiting(at: at) }
    }

    func acceptSessions(_ sent: [SessionTotals]) {
        guard !sent.isEmpty else { return }
        let at = now()
        updateSessions { $0.accept(sent, at: at) }
    }

    /// Forgets every total and the session that is running.
    func forgetSessions() {
        updateSessions {
            $0.records = []
            $0.running = nil
            $0.screens = ScreenStack()
        }
    }

    /// Takes the parts out of the totals that may not be recorded any more.
    func forgetPartsOfSessions() {
        let gate = gate
        updateSessions {
            $0.keepOnly(
                widgets: gate.allows(AutomaticEvent.widgetCount),
                launches: gate.allows(AutomaticEvent.launchDuration),
                screens: gate.allows(AutomaticEvent.screenViews)
            )
        }
    }

    /// What the capture found out for the totals.
    func noteForTotals(_ fact: DailyFact, at: Date) {
        switch fact {
        case .widgets(let count):
            guard gate.allows(AutomaticEvent.widgetCount) else { return }
            updateSessions { $0.noteWidgets(count) }
        case .launch(let milliseconds):
            guard gate.allows(AutomaticEvent.launchDuration) else { return }
            // The launch is over because the app is active, so there is a
            // session, whichever of the two is told first.
            // One that is known already may be over by now.
            if sessionProcess.value.running == nil { cameToForeground(at: at) }
            updateSessions { $0.noteLaunch(milliseconds: milliseconds) }
        case .screen(let name, let id):
            screenAppeared(name, id: id, isAutomatic: true, at: at)
        case .screenClosed(let id):
            screenClosed(id)
        }
    }

    /// The user ID is about to change, or has just changed.
    nonisolated func moveSessions(from old: String, to new: String, isSamePerson: Bool) {
        guard old != new else { return }
        let at = now()
        updateSessions { isSamePerson ? $0.rename(old, to: new) : $0.changeUser(to: new, at: at) }
    }

    @discardableResult
    nonisolated func updateSessions<Result>(_ change: (inout SessionLedger) -> Result) -> Result {
        storage.inOneStep {
            let before = storage.sessionRecords
            let process = sessionProcess.value
            var ledger = SessionLedger(
                records: before, running: process.running, hasStarted: process.hasStarted, screens: process.screens
            )
            let result = change(&ledger)
            sessionProcess.value = .init(
                running: ledger.running, hasStarted: ledger.hasStarted, screens: ledger.screens
            )
            if ledger.records != before { storage.sessionRecords = ledger.records }
            return result
        }
    }
}
