import Foundation

/// How chatty the SDK is. Everything logs with a `[revenuehog]` prefix.
/// Nothing the SDK logs is ever fatal; errors are swallowed by design.
public enum LogLevel: Int, Comparable, Sendable {
    case debug = 0
    case info = 1
    case warn = 2
    case error = 3
    case silent = 4

    public static func < (lhs: LogLevel, rhs: LogLevel) -> Bool {
        lhs.rawValue < rhs.rawValue
    }
}

/// Optional knobs for `RevenueHog.configure(options:)`.
public struct Options: Sendable {
    /// API host. Override for self-hosted deployments or local dev.
    public var baseURL: URL

    /// When `true` (default) the SDK reports the verified transactions of
    /// StoreKit 2 by itself: what `Transaction.updates` brings, and what the
    /// person has when the app starts, becomes active or goes to the
    /// background. A consumable that the app finishes at once is only seen when
    /// it is bought with `RevenueHog.purchase(_:options:)`.
    public var enableAutoAttribution: Bool

    /// Defaults to `.warn`.
    public var logLevel: LogLevel

    /// When `true` (default) the SDK checks StoreKit renewal info at launch
    /// and shows the churn survey on the first launch after auto-renew turns
    /// off, if the survey is enabled in the dashboard.
    public var enableChurnSurveyAutoTrigger: Bool

    /// When `true` (default) the SDK reads the Apple Ads attribution token
    /// (`AAAttribution.attributionToken()`) once per install, on the first
    /// launch after `configure()`, and sends it to RevenueHog so the server
    /// can resolve which Apple Ads campaign and keyword produced the install.
    /// The token carries no user or device identifier and needs no ATT
    /// prompt. Platforms without AdServices skip it silently.
    public var enableAdServicesAttribution: Bool

    /// When `false` (default) the SDK turns itself off in unit tests, UI
    /// tests and Xcode previews: `configure()` sends nothing, every call is
    /// a no-op and `paywall(for:fallback:)` returns your fallback list. Set
    /// it to `true` to exercise the integration from a test. A UI test can
    /// also pass `REVENUEHOG_ENABLE_IN_TESTS=1` in the app's launch
    /// environment. `REVENUEHOG_DISABLED=1` turns the SDK off for any launch.
    public var enableInTests: Bool

    /// When `true` (default) the SDK records a short list of events by itself
    /// on iPhone and iPad: what became of the rating prompt, how often and how
    /// long people use the app, answers to permission questions, purchases
    /// that were started and given up, sign-ins, what opened the app and what
    /// people left it for. The README lists them all. `false` switches all of
    /// them off, and `RevenueHog.setAutomaticEventsEnabled(true)` does not
    /// bring them back.
    ///
    /// An app for children, or one that needs consent for analytics, has to
    /// switch them off here, or call
    /// `RevenueHog.setAutomaticEventsEnabled(false)` before `configure()` and
    /// switch them on once the person agrees.
    public var enableAutomaticEvents: Bool

    /// Which groups of automatic events are recorded, `AutomaticEvent.standard`
    /// by default. Add the ones that are off with
    /// `AutomaticEvent.standard.union([.screens])`.
    public var automaticEvents: Set<AutomaticEvent>

    /// When `true` (default) the SDK wraps a few public methods, because no
    /// notification reports what they do: asking for a rating, opening a link,
    /// the share sheet and the App Store sheet coming up, a sign-in, and how a
    /// notification or a link opens the app. `false` leaves them alone. Then a
    /// rating prompt that did not appear, sharing and the ways out of the app
    /// are not recorded. Sign-ins, screens, and opens from notifications and
    /// links need their one line in the app then.
    public var enableMethodWrapping: Bool

    /// Your own pages outside of the app, to tell them apart when people leave
    /// for them: `["example.com/terms", "help.example.com"]`. The longest entry
    /// that fits a link is recorded with it. Of every other link only its kind
    /// is.
    ///
    /// An entry is a host, or a host with the start of a path, without
    /// `https://`: at most 80 lowercase letters, digits, dots, slashes,
    /// underscores and hyphens. At most 50 entries.
    public var ownPages: [String]

    public init(
        baseURL: URL = URL(string: "https://revenuehog.dev")!,
        enableAutoAttribution: Bool = true,
        logLevel: LogLevel = .warn,
        enableChurnSurveyAutoTrigger: Bool = true,
        enableAdServicesAttribution: Bool = true,
        enableInTests: Bool = false,
        enableAutomaticEvents: Bool = true,
        automaticEvents: Set<AutomaticEvent> = AutomaticEvent.standard,
        enableMethodWrapping: Bool = true,
        ownPages: [String] = []
    ) {
        self.baseURL = baseURL
        self.enableAutoAttribution = enableAutoAttribution
        self.logLevel = logLevel
        self.enableChurnSurveyAutoTrigger = enableChurnSurveyAutoTrigger
        self.enableAdServicesAttribution = enableAdServicesAttribution
        self.enableInTests = enableInTests
        self.enableAutomaticEvents = enableAutomaticEvents
        self.automaticEvents = automaticEvents
        self.enableMethodWrapping = enableMethodWrapping
        self.ownPages = ownPages
    }
}

struct Logger: Sendable {
    let level: LogLevel
    /// Injectable so tests can read what a developer would.
    var write: @Sendable (String) -> Void = { print($0) }

    func debug(_ message: @autoclosure () -> String) { emit(.debug, message()) }
    func info(_ message: @autoclosure () -> String) { emit(.info, message()) }
    func warn(_ message: @autoclosure () -> String) { emit(.warn, message()) }
    func error(_ message: @autoclosure () -> String) { emit(.error, message()) }

    private func emit(_ at: LogLevel, _ message: String) {
        guard at >= level, level != .silent else { return }
        write("[revenuehog] \(message)")
    }
}
