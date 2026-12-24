import Foundation

/// The totals of one user, one UTC day and one random key, as they are sent.
struct SessionTotals: Codable, Equatable {
    var appUserId: String
    var day: String
    var key: String
    var sessions: Int
    var cold: Int
    var seconds: Int
}

/// The same totals as they are kept on disk until the server has them.
struct SessionRecord: Codable, Equatable {
    struct Numbers: Codable, Equatable {
        var sessions: Int
        var cold: Int
        var seconds: Int
    }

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
    /// The user changed, so no other session is counted here.
    var isClosed = false
    /// The numbers the server has taken.
    var accepted: Numbers?

    /// False for numbers nobody can have counted. They come from a damaged
    /// file, and one more on top of the largest there is would crash the app.
    var isPlausible: Bool {
        (0...1_000_000).contains(sessions) && (0...sessions).contains(cold) && seconds >= 0
    }

    /// Within the limits of the server, which drops a record outside of them.
    var numbers: Numbers {
        Numbers(sessions: min(sessions, 1_000), cold: min(cold, 1_000), seconds: Int(min(max(seconds, 0), 86_400)))
    }

    var isAccepted: Bool { accepted == numbers }

    var totals: SessionTotals {
        let numbers = numbers
        return SessionTotals(
            appUserId: appUserId, day: day, key: key,
            sessions: numbers.sessions, cold: numbers.cold, seconds: numbers.seconds
        )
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
    }

    var records: [SessionRecord]
    var running: Running?
    /// Whether this process has counted a session before.
    var hasStarted: Bool

    /// The app is in the foreground. Asked twice, it counts once.
    mutating func came(at: Date, user: String) {
        if var session = running {
            if session.since != nil { return }
            // Either way around, because the clock may have been set back.
            if let left = session.leftAt, abs(at.timeIntervalSince(left)) <= Self.sameSession {
                session.since = at
                session.leftAt = nil
                running = session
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
    }

    /// Brings the record up to date while the session goes on.
    mutating func addTime(until at: Date) {
        guard let since = running?.since else { return }
        running?.since = at
        guard let index = records.firstIndex(where: { $0.key == running?.key }) else { return }
        // A clock that was set back must not take time away.
        records[index].seconds += max(0, at.timeIntervalSince(since))
    }

    /// An anonymous user logged in. It is the same person, so the records move
    /// along with their keys.
    mutating func rename(_ old: String, to new: String) {
        for index in records.indices where records[index].appUserId == old {
            records[index].appUserId = new
        }
    }

    /// Somebody else uses the app from now on. The session that is running is
    /// the first one of theirs.
    mutating func changeUser(to user: String, at: Date) {
        addTime(until: at)
        for index in records.indices { records[index].isClosed = true }
        guard let session = running else { return }
        running = nil
        if session.since != nil { begin(at: at, user: user, isCold: session.isCold) }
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
            records[index].accepted = .init(sessions: totals.sessions, cold: totals.cold, seconds: totals.seconds)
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
    static let current = SessionProcess()

    private let lock = NSLock()
    private var state: (running: SessionLedger.Running?, hasStarted: Bool) = (nil, false)

    var value: (running: SessionLedger.Running?, hasStarted: Bool) {
        get { lock.withLock { state } }
        set { lock.withLock { state = newValue } }
    }
}

extension HogClient {
    // MARK: - Sessions

    /// The app came to the foreground, or was found there.
    func cameToForeground(at: Date) {
        isOnScreen = true
        guard gate.allows(AutomaticEvent.session) else { return }
        let user = appUserId
        updateSessions { $0.came(at: at, user: user) }
    }

    func wentToBackground(at: Date) {
        isOnScreen = false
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
        }
    }

    /// The user ID is about to change, or has just changed.
    func moveSessions(from old: String, to new: String, isSamePerson: Bool) {
        guard old != new else { return }
        let at = now()
        updateSessions { isSamePerson ? $0.rename(old, to: new) : $0.changeUser(to: new, at: at) }
    }

    @discardableResult
    private func updateSessions<Result>(_ change: (inout SessionLedger) -> Result) -> Result {
        storage.inOneStep {
            let before = storage.sessionRecords
            let process = sessionProcess.value
            var ledger = SessionLedger(records: before, running: process.running, hasStarted: process.hasStarted)
            let result = change(&ledger)
            sessionProcess.value = (ledger.running, ledger.hasStarted)
            if ledger.records != before { storage.sessionRecords = ledger.records }
            return result
        }
    }
}
