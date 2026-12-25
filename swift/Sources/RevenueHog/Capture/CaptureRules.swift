import Foundation

/// What the capture finds out for the daily totals. It is no event of its own.
enum DailyFact: Equatable, Sendable {
    /// How many of the app's widgets are in use.
    case widgets(Int)
    /// From the start of the process until the app was active.
    case launch(milliseconds: Int)
    /// A screen of the app's own appeared, named after its class. `id` tells
    /// which one it was when it closes.
    case screen(String, id: String)
    case screenClosed(id: String)
}

/// Whether the app is in front, and since when. What opens an app arrives
/// shortly before it is active, or a moment after.
struct AppFront {
    /// An app that became active no longer ago than this was opened by what
    /// arrives now. SwiftUI hands a link over after the app is active.
    static let justNow: TimeInterval = 2

    private(set) var isInForeground = false
    /// Nil until the app was active in this process.
    private(set) var firstActive: Date?
    /// Nil while it is not active.
    private(set) var activeSince: Date?
    /// Goes up each time the app comes to the front.
    private(set) var visits = 0
    private var lastActiveVisit = 0

    mutating func cameToForeground() {
        guard !isInForeground else { return }
        isInForeground = true
        visits += 1
    }

    /// Returns whether it is for the first time since it came to the front.
    mutating func becameActive(at: Date) -> Bool {
        cameToForeground()
        activeSince = at
        firstActive = firstActive ?? at
        defer { lastActiveVisit = visits }
        return lastActiveVisit != visits
    }

    mutating func turnedInactive() { activeSince = nil }

    mutating func wentToBackground() {
        isInForeground = false
        activeSince = nil
    }

    /// Whether what arrived at `at` started the app.
    func isCold(at: Date) -> Bool { firstActive.map { Self.isJustNow($0, at) } ?? true }

    /// Whether the app was already in use at `at`.
    func isInUse(at: Date) -> Bool { activeSince.map { !Self.isJustNow($0, at) } ?? false }

    /// Either way around, because the clock may have been set back.
    private static func isJustNow(_ active: Date, _ at: Date) -> Bool {
        abs(at.timeIntervalSince(active)) <= justNow
    }
}

/// Counts copies from the notices the system posts about the clipboard, which
/// nobody here ever looks at.
struct CopyWatch {
    /// One copy can bring more than one notice.
    static let sameCopy: TimeInterval = 1
    private var last: Date?

    /// Whether a notice is a new copy. iOS also posts one when the app comes
    /// back and something was copied elsewhere, so the first moment does not
    /// count.
    mutating func changed(at: Date, activeSince: Date?) -> Bool {
        guard let activeSince, abs(at.timeIntervalSince(activeSince)) > Self.sameCopy else { return false }
        if let last, abs(at.timeIntervalSince(last)) <= Self.sameCopy { return false }
        last = at
        return true
    }
}

/// Counts screenshots. The system can tell of the same one twice, at the same
/// moment.
struct ScreenshotWatch {
    /// Nobody takes two screenshots this close together.
    static let sameScreenshot: TimeInterval = 0.5
    private var last: Date?

    /// Whether a notice is a new screenshot.
    mutating func taken(at: Date) -> Bool {
        if let last, abs(at.timeIntervalSince(last)) <= Self.sameScreenshot { return false }
        last = at
        return true
    }
}

/// The places of the App Store the capture recognises in a link. The link
/// itself is never kept or sent.
enum StoreLink: Equatable {
    case writeReview
    case manageSubscriptions
    /// Everything else in the App Store.
    case page

    /// Links that open the store: web links, and the store's own schemes.
    private static let schemes: Set<String> = ["https", "http", "itms-apps", "itms-appss", "itms", "itmss"]
    private static let pages: Set<String> = ["apps.apple.com", "itunes.apple.com"]
    /// Older addresses of the subscriptions page, still used by apps.
    private static let accounts: Set<String> = ["buy.itunes.apple.com", "finance-app.itunes.apple.com"]
    /// `itunes.apple.com` has music and films too. These are its apps.
    private static let apps: Set<String> = ["app", "app-bundle", "developer", "viewsoftware"]

    /// Nil for every link that leads somewhere else.
    init?(_ url: URL) {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let scheme = parts.scheme?.lowercased(), Self.schemes.contains(scheme)
        else { return nil }
        let host = parts.host?.lowercased() ?? ""
        // The last pieces of the path, so a country in front does not matter.
        let path = parts.path.lowercased().split(separator: "/")
        if Self.pages.contains(host) || Self.accounts.contains(host),
           path.suffix(2) == ["account", "subscriptions"] || path.last == "managesubscriptions" {
            self = .manageSubscriptions
            return
        }
        let asksForReview = parts.queryItems?.contains {
            $0.name.lowercased() == "action" && $0.value?.lowercased() == "write-review"
        } ?? false
        // The second one is how links asked for reviews before iOS 11.
        if Self.pages.contains(host), asksForReview || path.last == "viewcontentsuserreviews" {
            self = .writeReview
            return
        }
        guard scheme.hasPrefix("itms-apps") || host == "apps.apple.com"
            || (host == "itunes.apple.com" && path.contains { Self.apps.contains(String($0)) })
        else { return nil }
        self = .page
    }
}

/// Where something was shared to, in the few words that are sent. Everything
/// that is not one of Apple's own targets is `other`: the name of another
/// company's extension would show which apps are installed.
struct ShareTargets {
    /// Our word for each activity type of the system.
    let known: [String: String]

    /// Nil when the sheet was closed without a choice.
    func name(for type: String?) -> String? {
        type.map { known[$0] ?? "other" }
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import UIKit

extension ShareTargets {
    static let system: ShareTargets = {
        var known: [UIActivity.ActivityType: String] = [
            .message: "messages",
            .mail: "mail",
            .copyToPasteboard: "copy",
            .airDrop: "airdrop",
            .saveToCameraRoll: "save",
        ]
        if #available(iOS 16.0, *) { known[.collaborationCopyLink] = "copy" }
        return ShareTargets(known: Dictionary(uniqueKeysWithValues: known.map { ($0.key.rawValue, $0.value) }))
    }()
}
#endif
