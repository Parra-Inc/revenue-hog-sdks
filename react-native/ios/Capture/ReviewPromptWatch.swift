import Foundation

/// Works out what became of a rating prompt from what the app and the system
/// did, and when. Free of UIKit, so it can be tested anywhere.
///
/// The stars, and whether the person sent them, cannot be known. Nothing here
/// guesses them from the time.
struct ReviewPromptWatch {
    enum Finding: Equatable {
        case shown(at: Date)
        case closed(seconds: Double, at: Date)
        /// `at` is the moment the app asked, not the moment it became certain.
        case notShown(at: Date)
    }

    /// How long a prompt may take to appear. A phone may have to ask the App
    /// Store first.
    static let patience: TimeInterval = 10
    /// An app that turns inactive this soon after asking has the prompt drawn
    /// on top of it, outside of its own windows.
    static let turnsInactiveWithin: TimeInterval = 1
    /// Longest a prompt is said to have been up. Something may keep its
    /// window alive.
    static let longest: TimeInterval = 600

    private enum State {
        case idle
        /// Asked for, and nothing has appeared yet.
        case waiting(request: Int, since: Date)
        /// Drawn outside the app, or the person is on the way out of it.
        /// `told` once it is certain which.
        case outside(request: Int, since: Date, told: Bool)
        case open(window: UUID, since: Date)
    }

    private var state = State.idle
    private var requests = 0
    private var inBackground = false
    /// Time the app was in the background while the prompt was up.
    private var away: TimeInterval = 0
    private var leftAt: Date?

    /// The app asked for a prompt. Returns the request to pass to `timeIsUp`
    /// after `patience`. Nil when it does not count: one is already waited
    /// for or on screen, or the app is in the background.
    mutating func asked(at: Date) -> Int? {
        guard case .idle = state, !inBackground else { return nil }
        requests += 1
        state = .waiting(request: requests, since: at)
        return requests
    }

    /// A window of the prompt appeared.
    mutating func appeared(_ window: UUID, at: Date) -> [Finding] {
        if case .outside(_, let since, told: true) = state {
            state = .open(window: window, since: since)
            return []
        }
        away = 0
        leftAt = inBackground ? at : nil
        state = .open(window: window, since: at)
        return [.shown(at: at)]
    }

    /// The window was freed, so the prompt is gone.
    mutating func closed(_ window: UUID, at: Date) -> [Finding] {
        guard case .open(window, let since) = state else { return [] }
        state = .idle
        return [.closed(seconds: secondsUp(from: since, to: at), at: at)]
    }

    mutating func turnedInactive(at: Date) -> [Finding] {
        // Either way around, because the clock may have been set back.
        if case .waiting(let request, let since) = state,
           abs(at.timeIntervalSince(since)) <= Self.turnsInactiveWithin {
            away = 0
            leftAt = nil
            state = .outside(request: request, since: at, told: false)
        }
        return []
    }

    mutating func becameActive(at: Date) -> [Finding] {
        guard case .outside(_, let since, let told) = state else { return [] }
        state = .idle
        let closed = Finding.closed(seconds: secondsUp(from: since, to: at), at: at)
        return told ? [closed] : [.shown(at: since), closed]
    }

    /// Leaving before anything was certain means that nobody can say whether
    /// a prompt would have come, or was the reason to turn inactive.
    mutating func wentToBackground(at: Date) -> [Finding] {
        inBackground = true
        switch state {
        case .idle: break
        case .waiting, .outside(_, _, told: false): state = .idle
        case .outside, .open: leftAt = at
        }
        return []
    }

    mutating func cameToForeground(at: Date) -> [Finding] {
        inBackground = false
        if let left = leftAt { away += max(0, at.timeIntervalSince(left)) }
        leftAt = nil
        return []
    }

    /// `patience` is over for a request that `asked` returned.
    mutating func timeIsUp(_ request: Int) -> [Finding] {
        switch state {
        case .waiting(request, let since):
            state = .idle
            return [.notShown(at: since)]
        case .outside(request, let since, told: false):
            state = .outside(request: request, since: since, told: true)
            return [.shown(at: since)]
        default:
            return []
        }
    }

    /// Whole seconds and tenths, without the time in the background.
    private func secondsUp(from start: Date, to end: Date) -> Double {
        let left = leftAt.map { max(0, end.timeIntervalSince($0)) } ?? 0
        let up = end.timeIntervalSince(start) - away - left
        return (min(max(up, 0), Self.longest) * 10).rounded() / 10
    }
}
