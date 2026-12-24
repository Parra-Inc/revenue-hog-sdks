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

    /// When `true` (default) the SDK listens to StoreKit 2
    /// `Transaction.updates` and reports attribution for every verified
    /// transaction automatically.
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
    /// that were started and given up, shares and screenshots. The README
    /// lists them all. `false` switches all of them off, and
    /// `RevenueHog.setAutomaticEventsEnabled(true)` does not bring them back.
    ///
    /// An app for children, or one that needs consent for analytics, has to
    /// switch them off here, or call
    /// `RevenueHog.setAutomaticEventsEnabled(false)` before `configure()` and
    /// switch them on once the person agrees.
    public var enableAutomaticEvents: Bool

    /// Which groups of automatic events are recorded, `AutomaticEvent.standard`
    /// by default.
    public var automaticEvents: Set<AutomaticEvent>

    /// When `true` (default) the SDK wraps three public methods, because no
    /// notification reports what they do: asking for a rating, opening a link,
    /// and the share sheet coming up. `false` leaves them alone. Then a rating
    /// prompt that did not appear, links to the "write a review" and
    /// subscriptions pages, and sharing are not recorded.
    public var enableMethodWrapping: Bool

    public init(
        baseURL: URL = URL(string: "https://revenuehog.dev")!,
        enableAutoAttribution: Bool = true,
        logLevel: LogLevel = .warn,
        enableChurnSurveyAutoTrigger: Bool = true,
        enableAdServicesAttribution: Bool = true,
        enableInTests: Bool = false,
        enableAutomaticEvents: Bool = true,
        automaticEvents: Set<AutomaticEvent> = AutomaticEvent.standard,
        enableMethodWrapping: Bool = true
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
    }
}

struct Logger: Sendable {
    let level: LogLevel

    func debug(_ message: @autoclosure () -> String) { emit(.debug, message()) }
    func info(_ message: @autoclosure () -> String) { emit(.info, message()) }
    func warn(_ message: @autoclosure () -> String) { emit(.warn, message()) }
    func error(_ message: @autoclosure () -> String) { emit(.error, message()) }

    private func emit(_ at: LogLevel, _ message: String) {
        guard at >= level, level != .silent else { return }
        print("[revenuehog] \(message)")
    }
}
