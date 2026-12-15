import Foundation

/// Why the SDK stays off for this launch. Tests and previews are not people
/// using the app, so by default they send nothing: no open ping, no events,
/// no attestation. `Options.enableInTests` turns the test cases back on.
enum AutomatedRun: Equatable, Sendable {
    /// `REVENUEHOG_DISABLED` is set in the environment.
    case switchedOff
    /// An Xcode preview is rendering the app.
    case preview
    /// The process hosts a unit-test bundle.
    case unitTest
    /// A UI test is driving the app.
    case uiTest

    /// What `detect` looks at, as plain values so tests can build any case.
    struct Signals: Sendable {
        var environment: [String: String]
        /// The launch arguments. Detox, which drives the app from inside
        /// instead of through XCUITest, announces itself there.
        var arguments: [String] = []
        /// XCTest is loaded into this process, which only a test host does.
        var xctestLoaded: Bool
        /// The system's UI-automation switch, which XCUITest (and the tools
        /// built on it) turns on for as long as a test session runs.
        var uiAutomationActive: Bool
    }

    static let disabledKey = "REVENUEHOG_DISABLED"
    static let enableInTestsKey = "REVENUEHOG_ENABLE_IN_TESTS"

    /// Set by Xcode in a process that hosts a test bundle.
    private static let unitTestKeys = [
        "XCTestConfigurationFilePath", "XCTestBundlePath", "XCTestSessionIdentifier",
        "XCInjectBundleInto",
    ]

    /// `nil` when the SDK should run normally.
    static func detect(_ signals: Signals, enableInTests: Bool) -> AutomatedRun? {
        let env = signals.environment
        if isOn(env[disabledKey]) { return .switchedOff }
        if env["XCODE_RUNNING_FOR_PREVIEWS"] == "1" { return .preview }
        if enableInTests || isOn(env[enableInTestsKey]) { return nil }
        if signals.xctestLoaded || unitTestKeys.contains(where: { env[$0] != nil }) {
            return .unitTest
        }
        // Nothing in the launch environment of an app under UI test says so:
        // next to an ordinary run from Xcode it only gains XCODE_SCHEME_NAME
        // and a few profiling switches, none of them named for tests. The
        // automation switch is the signal. The test plan name only reaches
        // the app when the scheme uses a test plan.
        if signals.uiAutomationActive || env["XCODE_TEST_PLAN_NAME"] != nil
            || signals.arguments.contains("-detoxServer") {
            return .uiTest
        }
        return nil
    }

    static func liveSignals() -> Signals {
        Signals(
            environment: ProcessInfo.processInfo.environment,
            arguments: ProcessInfo.processInfo.arguments,
            xctestLoaded: NSClassFromString("XCTestCase") != nil,
            uiAutomationActive: uiAutomationActive()
        )
    }

    /// Reads the accessibility setting XCUITest turns on while a UI test
    /// session runs and turns off when it ends, even if the run is killed.
    /// Compiled only into debug and simulator builds: App Store binaries
    /// never contain the read, and they are not what UI tests run against.
    static func uiAutomationActive() -> Bool {
        #if (DEBUG || targetEnvironment(simulator)) && (os(iOS) || os(tvOS) || os(visionOS))
        let value = CFPreferencesCopyAppValue(
            "AutomationEnabled" as CFString, "com.apple.Accessibility" as CFString
        )
        return (value as? NSNumber)?.boolValue ?? false
        #else
        return false
        #endif
    }

    private static func isOn(_ value: String?) -> Bool {
        guard let value = value?.trimmingCharacters(in: .whitespaces).lowercased() else {
            return false
        }
        return ["1", "true", "yes"].contains(value)
    }

    /// One line for the console, so a developer who wonders why nothing
    /// arrives finds the answer and the switch.
    var message: String {
        switch self {
        case .switchedOff:
            return "Off for this launch: \(Self.disabledKey) is set. Nothing is sent."
        case .preview:
            return "Off for this launch: running in an Xcode preview. Nothing is sent."
        case .unitTest:
            return "Off for this launch: running in a unit test. Nothing is sent. "
                + "Set Options.enableInTests to turn it on."
        case .uiTest:
            return "Off for this launch: a UI test is driving the app. Nothing is sent. "
                + "Set Options.enableInTests or \(Self.enableInTestsKey)=1 to turn it on."
        }
    }
}
