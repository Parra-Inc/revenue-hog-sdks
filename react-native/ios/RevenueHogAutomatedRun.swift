import Foundation

/// Whether this launch is a test and not a person using the app, for the
/// synchronous `automatedRun` method of the `RevenueHogAttest` module.
/// Mirrors the Swift SDK (swift/Sources/RevenueHog/AutomatedRun.swift); the
/// answer is weighed in src/automatedRun.ts.
@objc(RevenueHogAutomatedRun)
public final class RevenueHogAutomatedRun: NSObject {
    /// `ui-test`, `unit-test`, `preview`, `switched-off`, or `""` for an
    /// ordinary launch.
    @objc public static func current() -> String {
        let info = ProcessInfo.processInfo
        return reason(
            environment: info.environment,
            arguments: info.arguments,
            xctestLoaded: NSClassFromString("XCTestCase") != nil,
            uiAutomationActive: uiAutomationActive()
        )
    }

    /// Set by Xcode in a process that hosts a test bundle.
    private static let unitTestKeys = [
        "XCTestConfigurationFilePath", "XCTestBundlePath", "XCTestSessionIdentifier",
        "XCInjectBundleInto",
    ]

    static func reason(
        environment env: [String: String],
        arguments: [String],
        xctestLoaded: Bool,
        uiAutomationActive: Bool
    ) -> String {
        if isOn(env["REVENUEHOG_DISABLED"]) { return "switched-off" }
        if env["XCODE_RUNNING_FOR_PREVIEWS"] == "1" { return "preview" }
        if isOn(env["REVENUEHOG_ENABLE_IN_TESTS"]) { return "" }
        if xctestLoaded || unitTestKeys.contains(where: { env[$0] != nil }) { return "unit-test" }
        // Nothing in the launch environment of an app under UI test says so:
        // next to an ordinary run from Xcode it only gains XCODE_SCHEME_NAME
        // and a few profiling switches, none of them named for tests. The
        // automation switch is the signal. Detox drives the app from inside
        // instead and says so in its launch arguments.
        if uiAutomationActive || env["XCODE_TEST_PLAN_NAME"] != nil
            || arguments.contains("-detoxServer") {
            return "ui-test"
        }
        return ""
    }

    /// Reads the accessibility setting XCUITest (and Maestro, which drives
    /// iOS through it) turns on while a test session runs and turns off when
    /// it ends. Compiled only into debug and simulator builds: App Store
    /// binaries never contain the read.
    static func uiAutomationActive() -> Bool {
        #if DEBUG || targetEnvironment(simulator)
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
}
