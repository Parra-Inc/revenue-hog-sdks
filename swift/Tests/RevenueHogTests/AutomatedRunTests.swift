import XCTest
@testable import RevenueHog

final class AutomatedRunTests: XCTestCase {
    private func signals(
        _ environment: [String: String] = [:],
        arguments: [String] = [],
        xctest: Bool = false,
        automation: Bool = false
    ) -> AutomatedRun.Signals {
        AutomatedRun.Signals(
            environment: environment, arguments: arguments, xctestLoaded: xctest,
            uiAutomationActive: automation
        )
    }

    func testAnOrdinaryLaunchRuns() {
        XCTAssertNil(AutomatedRun.detect(signals(), enableInTests: false))
    }

    /// What an app started from Xcode with the debugger attached carries,
    /// measured on the iOS 27.2 simulator. None of it means a test.
    func testARunFromXcodeRuns() {
        let env = [
            "__XCODE_BUILT_PRODUCTS_DIR_PATHS": "/DerivedData/Build/Products/Debug-iphonesimulator",
            "DYLD_FRAMEWORK_PATH": "/DerivedData/Build/Products/Debug-iphonesimulator",
            "DYLD_INSERT_LIBRARIES": "/usr/lib/libViewDebuggerSupport.dylib",
            "IDE_CHOSEN_LOGGING_METHOD": "1",
            "SWIFTUI_VIEW_DEBUG": "287",
            "TESTMANAGERD_SIM_SOCK": "/private/var/tmp/testmanagerd",
        ]
        XCTAssertNil(AutomatedRun.detect(signals(env), enableInTests: false))
    }

    func testAHostedUnitTestIsOff() {
        for key in ["XCTestConfigurationFilePath", "XCTestBundlePath", "XCTestSessionIdentifier", "XCInjectBundleInto"] {
            // Xcode sets XCTestConfigurationFilePath to an empty string.
            XCTAssertEqual(AutomatedRun.detect(signals([key: ""]), enableInTests: false), .unitTest, key)
        }
        XCTAssertEqual(AutomatedRun.detect(signals(xctest: true), enableInTests: false), .unitTest)
    }

    func testAUITestIsOff() {
        XCTAssertEqual(AutomatedRun.detect(signals(automation: true), enableInTests: false), .uiTest)
        XCTAssertEqual(
            AutomatedRun.detect(signals(["XCODE_TEST_PLAN_NAME": "App"]), enableInTests: false), .uiTest
        )
    }

    func testADetoxLaunchIsOff() {
        let detox = ["/App.app/App", "-detoxServer", "ws://localhost:8099", "-detoxSessionId", "app"]
        XCTAssertEqual(AutomatedRun.detect(signals(arguments: detox), enableInTests: false), .uiTest)
        XCTAssertNil(AutomatedRun.detect(signals(arguments: ["/App.app/App", "-AppleLanguages", "(en)"]), enableInTests: false))
    }

    /// The scheme name alone is not a test signal: nothing says a later
    /// Xcode will keep it out of ordinary runs.
    func testTheSchemeNameAloneDoesNotTurnItOff() {
        XCTAssertNil(AutomatedRun.detect(signals(["XCODE_SCHEME_NAME": "App"]), enableInTests: false))
    }

    func testEnableInTestsTurnsTestsBackOn() {
        XCTAssertNil(AutomatedRun.detect(signals(xctest: true, automation: true), enableInTests: true))
        let env = ["REVENUEHOG_ENABLE_IN_TESTS": "1", "XCTestBundlePath": "PlugIns/AppTests.xctest"]
        XCTAssertNil(AutomatedRun.detect(signals(env, automation: true), enableInTests: false))
    }

    func testThePreviewStaysOffEvenWhenTestsAreEnabled() {
        let env = ["XCODE_RUNNING_FOR_PREVIEWS": "1"]
        XCTAssertEqual(AutomatedRun.detect(signals(env), enableInTests: true), .preview)
        XCTAssertNil(AutomatedRun.detect(signals(["XCODE_RUNNING_FOR_PREVIEWS": "0"]), enableInTests: false))
    }

    func testTheOffSwitchWinsOverEverything() {
        for value in ["1", "true", "YES", " 1 "] {
            let env = ["REVENUEHOG_DISABLED": value, "REVENUEHOG_ENABLE_IN_TESTS": "1"]
            XCTAssertEqual(AutomatedRun.detect(signals(env), enableInTests: true), .switchedOff, value)
        }
        for value in ["0", "false", "", "no"] {
            XCTAssertNil(AutomatedRun.detect(signals(["REVENUEHOG_DISABLED": value]), enableInTests: false), value)
        }
    }

    /// This test process is itself a unit test, so the live signals must say so.
    func testTheLiveSignalsSeeThisTestRun() {
        XCTAssertEqual(AutomatedRun.detect(AutomatedRun.liveSignals(), enableInTests: false), .unitTest)
    }

    func testEveryReasonExplainsItself() {
        for reason in [AutomatedRun.switchedOff, .preview, .unitTest, .uiTest] {
            XCTAssertTrue(reason.message.hasPrefix("Off for this launch: "))
            XCTAssertTrue(reason.message.contains("Nothing is sent."))
            XCTAssertFalse(reason.message.contains("\u{2014}"))
        }
        XCTAssertTrue(AutomatedRun.unitTest.message.contains("enableInTests"))
        XCTAssertTrue(AutomatedRun.uiTest.message.contains("REVENUEHOG_ENABLE_IN_TESTS"))
    }

    /// The real entry point, called the way an app calls it: in a test it
    /// must leave the SDK off and every call a quiet no-op.
    func testConfigureInAUnitTestLeavesTheSDKOff() async {
        RevenueHog.configure()
        XCTAssertEqual(RevenueHog.currentOffReason, .unitTest)

        RevenueHog.identify(userId: "user_1")
        RevenueHog.track("onboarding_step", properties: ["step": "welcome", "index": 0])
        RevenueHog.setAttributes(["plan": "pro"])
        RevenueHog.reset()
        await RevenueHog.flush()

        let installId = await RevenueHog.installId
        XCTAssertNil(installId)
        let token = await RevenueHog.appAccountToken
        XCTAssertNil(token)

        let paywall = await RevenueHog.paywall(for: "pro", fallback: ["pro.monthly", "pro.yearly"])
        XCTAssertEqual(paywall.productIds, ["pro.monthly", "pro.yearly"])
        RevenueHog.paywallShown(paywall, rendered: ["pro.monthly"])

        let feedback = await RevenueHog.sendFeedback(kind: .bug, message: "It broke.")
        XCTAssertEqual(feedback, .rejected(reason: "off for this launch"))
        let survey = await RevenueHog.presentChurnSurvey()
        XCTAssertEqual(survey, .notShown)
    }

    func testConfigureWithTheOffSwitchStaysOffEvenWhenTestsAreEnabled() {
        RevenueHog.configure(
            options: Options(enableInTests: true),
            signals: signals(["REVENUEHOG_DISABLED": "1"])
        )
        XCTAssertEqual(RevenueHog.currentOffReason, .switchedOff)
        // Leave the shared state the way the other tests expect it.
        RevenueHog.configure()
    }
}
