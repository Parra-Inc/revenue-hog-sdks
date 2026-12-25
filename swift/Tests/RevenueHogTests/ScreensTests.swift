import XCTest
@testable import RevenueHog

final class ScreenStackTests: XCTestCase {
    private var stack = ScreenStack()

    override func setUp() {
        super.setUp()
        stack = ScreenStack()
    }

    private func at(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: 1_000_000 + seconds) }

    /// The name that got a view, and the one whose view was taken back.
    private func app(_ name: String, _ id: String? = nil, _ seconds: TimeInterval) -> [String?] {
        let news = stack.appeared(name, id: id, isAutomatic: false, at: at(seconds))
        return [news.viewed, news.undone]
    }

    private func automatic(_ name: String, _ id: String, _ seconds: TimeInterval) -> [String?] {
        let news = stack.appeared(name, id: id, isAutomatic: true, at: at(seconds))
        return [news.viewed, news.undone]
    }

    func testEachNewNameIsAView() {
        XCTAssertNil(stack.front)
        XCTAssertEqual(app("Home", 0), ["Home", nil])
        XCTAssertEqual(app("Paywall", 0.1), ["Paywall", nil])
        XCTAssertEqual(app("Home", 0.2), ["Home", nil])
        XCTAssertEqual(stack.front, "Home")
    }

    func testTheSameNameTwiceInARowIsOne() {
        _ = app("Home", 0)
        XCTAssertEqual(app("Home", 10), [nil, nil])
        XCTAssertEqual(stack.front, "Home")
        // The session that begins counts the one that is showing.
        stack.sessionBegan()
        XCTAssertEqual(app("Home", 20), [nil, nil])
    }

    /// `viewDidAppear` calls super and then the SDK.
    func testTheAppsNameWinsOverTheClass() {
        XCTAssertEqual(automatic("PaywallViewController", "1", 0), ["PaywallViewController", nil])
        XCTAssertEqual(app("Paywall", 0.5), ["Paywall", "PaywallViewController"])
        XCTAssertEqual(stack.front, "Paywall")
        // It took over the controller, whose end is known.
        stack.closed("1")
        XCTAssertNil(stack.front)
    }

    /// `viewWillAppear` calls the SDK, and the class follows after the
    /// animation. That was measured to take up to 0.55 seconds.
    func testItAlsoWinsWhenItComesFirst() {
        XCTAssertEqual(app("Paywall", 0), ["Paywall", nil])
        XCTAssertEqual(automatic("PaywallViewController", "1", 0.9), [nil, nil])
        XCTAssertEqual(stack.front, "Paywall")
        stack.closed("1")
        XCTAssertNil(stack.front)
    }

    /// An app names its home screen and puts a paywall or an introduction in
    /// front of it at once.
    func testAnotherOneRightAfterItIsAScreenOfItsOwn() {
        _ = automatic("HomeViewController", "1", 0)
        XCTAssertEqual(app("Home", 0.001), ["Home", "HomeViewController"])
        XCTAssertEqual(automatic("IntroViewController", "2", 0.55), ["IntroViewController", nil])
        XCTAssertEqual(stack.front, "IntroViewController")
        stack.closed("2")
        XCTAssertEqual(stack.front, "Home")
        // Also when the name comes before the class.
        XCTAssertEqual(app("Paywall", 10), ["Paywall", nil])
        XCTAssertEqual(automatic("PaywallViewController", "3", 10.5), [nil, nil])
        XCTAssertEqual(automatic("OfferViewController", "4", 10.9), ["OfferViewController", nil])
        // The same one again is still the one that has its name.
        _ = app("Settings", 20)
        _ = automatic("SettingsViewController", "5", 20.1)
        XCTAssertEqual(automatic("SettingsViewController", "5", 20.8), [nil, nil])
    }

    func testLaterTheyAreTwoScreens() {
        _ = automatic("HomeViewController", "1", 0)
        XCTAssertEqual(app("Paywall", 0.6), ["Paywall", nil])
        XCTAssertEqual(automatic("DetailsViewController", "2", 1.7), ["DetailsViewController", nil])
    }

    /// The class came in between, and that is not another screen in between.
    func testTheSameScreenAgainUnderBothNames() {
        _ = automatic("PaywallViewController", "1", 0)
        _ = app("Paywall", 0)
        XCTAssertEqual(automatic("PaywallViewController", "1", 60), ["PaywallViewController", nil])
        XCTAssertEqual(app("Paywall", 60), [nil, "PaywallViewController"])
    }

    /// Nothing tells that the screen behind it is showing again.
    func testASheetThatClosesUncoversWhatIsBehindIt() {
        _ = app("Home", "1", 0)
        _ = app("Paywall", "2", 5)
        _ = app("Offer", "3", 6)
        stack.closed("2")
        XCTAssertEqual(stack.front, "Offer")
        stack.closed("3")
        XCTAssertEqual(stack.front, "Home")
        // It was in between, so this is another look at it.
        XCTAssertEqual(app("Paywall", "4", 20), ["Paywall", nil])
        stack.closed("4")
        stack.sessionBegan()
        XCTAssertEqual(app("Paywall", "5", 90), ["Paywall", nil])
        stack.closed("unknown")
        XCTAssertEqual(stack.front, "Paywall")
    }

    /// Two in a row are one view. They can also be told in the other order.
    func testAScreenThatIsToldBeforeTheLastOneClosed() {
        _ = app("Home", "1", 0)
        _ = app("Details", "2", 5)
        stack.closed("1")
        XCTAssertEqual(stack.front, "Details")
        _ = app("Home", "3", 9)
        stack.closed("2")
        XCTAssertEqual(stack.front, "Home")
    }

    func testAScreenThatIsNeverClosedTakesNoRoom() {
        for index in 0..<200 { _ = app("Screen \(index)", "\(index)", Double(index)) }
        for index in 160..<200 { stack.closed("\(index)") }
        XCTAssertEqual(stack.front, "Screen 159")
        for index in 100..<160 { stack.closed("\(index)") }
        XCTAssertNil(stack.front)
    }

    /// The server measures names in UTF-16, and would throw the whole part
    /// away for one that is too long.
    func testNamesAreCleaned() {
        XCTAssertEqual(ScreenStack.cleaned("  Paywall\n"), "Paywall")
        XCTAssertNil(ScreenStack.cleaned(" \n"))
        XCTAssertEqual(ScreenStack.cleaned(String(repeating: "a", count: 61))?.count, 60)
        XCTAssertEqual(ScreenStack.cleaned(String(repeating: "🦔", count: 40)), String(repeating: "🦔", count: 30))
        XCTAssertEqual(ScreenStack.cleaned("a" + String(repeating: "🦔", count: 40))?.utf16.count, 59)
    }

    private func app(_ name: String, _ seconds: TimeInterval) -> [String?] { app(name, nil, seconds) }
}

/// Views and exits in the daily record.
final class ScreenLedgerTests: XCTestCase {
    private var ledger = SessionLedger(records: [], running: nil, hasStarted: false)
    private let start = TestSupport.date("2026-12-24T10:00:00Z")

    override func setUp() {
        super.setUp()
        ledger = SessionLedger(records: [], running: nil, hasStarted: false)
    }

    private func at(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

    private func see(_ name: String, _ seconds: TimeInterval, id: String? = nil, isAutomatic: Bool = false) {
        ledger.screenAppeared(name, id: id, isAutomatic: isAutomatic, at: at(seconds))
    }

    private func screens(_ index: Int = 0) -> [String: [Int]] {
        ledger.records[index].totals.screens?.mapValues { [$0.views, $0.exits] } ?? [:]
    }

    func testViewsAndTheExit() {
        ledger.came(at: at(0), user: "u")
        XCTAssertNil(ledger.records.first?.totals.screens)
        see("Home", 1)
        see("Paywall", 5)
        see("Home", 9)
        see("Home", 10)
        ledger.left(at: at(20))
        XCTAssertEqual(screens(), ["Home": [2, 1], "Paywall": [1, 0]])
    }

    /// The first screen appears before the app is active.
    func testASessionBeginsWithWhatIsShowing() {
        see("Home", 0)
        ledger.came(at: at(1), user: "u")
        XCTAssertEqual(screens(), ["Home": [1, 0]])
        ledger.left(at: at(10))
        ledger.came(at: at(100), user: "u")
        // An app that says so again tells nothing new.
        see("Home", 101)
        XCTAssertEqual(screens(), ["Home": [2, 1]])
        ledger.left(at: at(120))
        XCTAssertEqual(screens(), ["Home": [2, 2]])
    }

    func testBackWithinThirtySecondsTakesTheExitBack() {
        see("Home", 0)
        ledger.came(at: at(0), user: "u")
        ledger.left(at: at(10))
        XCTAssertEqual(screens(), ["Home": [1, 1]])
        ledger.came(at: at(40), user: "u")
        see("Home", 40)
        XCTAssertEqual(screens(), ["Home": [1, 0]])
        ledger.left(at: at(50))
        XCTAssertEqual(screens(), ["Home": [1, 1]])
    }

    /// A push that opens another screen before anybody is there to see it.
    func testAScreenThatChangesInTheBackgroundCountsWhenSomebodyComes() {
        see("Home", 0)
        ledger.came(at: at(0), user: "u")
        ledger.left(at: at(10))
        see("Message", 15)
        XCTAssertEqual(screens(), ["Home": [1, 1]])
        ledger.came(at: at(20), user: "u")
        XCTAssertEqual(screens(), ["Home": [1, 0], "Message": [1, 0]])
        ledger.left(at: at(30))
        see("Home", 31)
        ledger.came(at: at(90), user: "u")
        XCTAssertEqual(screens(), ["Home": [2, 0], "Message": [1, 1]])
    }

    /// The exit is from the screen behind it. A sheet does not hide that one,
    /// so nobody told that it is showing again.
    func testLeavingAfterASheetWasClosed() {
        see("Home", 0, id: "1")
        ledger.came(at: at(0), user: "u")
        for second in [10.0, 40] {
            see("Paywall", second, id: "2")
            ledger.screenClosed("2")
            ledger.left(at: at(second + 5))
            ledger.came(at: at(second + 25), user: "u")
        }
        ledger.left(at: at(100))
        XCTAssertEqual(screens(), ["Home": [1, 1], "Paywall": [1, 0]])
    }

    /// More exits than views would make the server throw the part away.
    func testThereAreNeverMoreExitsThanViews() {
        see("Home", 0, id: "1")
        ledger.came(at: at(0), user: "user_1")
        see("Paywall", 1, id: "2")
        ledger.changeUser(to: "user_2", at: at(2))
        ledger.screenClosed("2")
        ledger.left(at: at(3))
        XCTAssertEqual(screens(0), ["Home": [1, 0], "Paywall": [1, 0]])
        XCTAssertEqual(screens(1), ["Paywall": [1, 0], "Home": [1, 1]])
    }

    func testAnotherUserStartsWithTheScreenThatIsShowing() {
        see("Home", 0)
        ledger.came(at: at(0), user: "user_1")
        see("Settings", 5)
        ledger.changeUser(to: "user_2", at: at(10))
        ledger.left(at: at(20))
        XCTAssertEqual(screens(0), ["Home": [1, 0], "Settings": [1, 0]])
        XCTAssertEqual(screens(1), ["Settings": [1, 1]])
        // The same person under another name keeps it all.
        ledger.rename("user_2", to: "user_3")
        XCTAssertEqual(screens(1), ["Settings": [1, 1]])
    }

    func testTheNameOfTheAppReplacesTheClass() {
        ledger.came(at: at(0), user: "u")
        see("HomeViewController", 1, id: "1", isAutomatic: true)
        see("Home", 1.1)
        see("PaywallViewController", 5, id: "2", isAutomatic: true)
        ledger.left(at: at(10))
        XCTAssertEqual(screens(), ["Home": [1, 0], "PaywallViewController": [1, 1]])
    }

    func testThirtyNamesPerDay() {
        ledger.came(at: at(0), user: "u")
        for index in 1...31 { see("Screen \(index)", Double(index)) }
        XCTAssertEqual(screens().count, 30)
        XCTAssertNil(screens()["Screen 31"])
        // Its exit is not counted either, and the others go on.
        ledger.left(at: at(40))
        XCTAssertEqual(screens().values.reduce(0) { $0 + $1[1] }, 0)
        ledger.came(at: at(45), user: "u")
        see("Screen 1", 50)
        ledger.left(at: at(60))
        XCTAssertEqual(screens()["Screen 1"], [2, 1])
        // The next day has thirty of its own.
        ledger.came(at: at(86_400), user: "u")
        see("Screen 31", 86_401)
        XCTAssertEqual(screens(1), ["Screen 1": [1, 0], "Screen 31": [1, 0]])
    }

    func testNumbersStayWithinWhatTheServerTakes() {
        let record = SessionRecord(
            appUserId: "u", day: "2026-12-24", key: "k", sessions: 1, launches: 3_000, launchMs: 40_000_000,
            screens: ["Home": .init(views: 30_000, exits: 20_000)]
        )
        XCTAssertEqual(record.totals.launches, 1_000)
        XCTAssertEqual(record.totals.launchMs, 20_000_000)
        XCTAssertEqual(record.totals.screens, ["Home": .init(views: 10_000, exits: 10_000)])
        XCTAssertTrue(record.isPlausible)
    }

    /// One number can also go down.
    func testAnExitThatIsTakenBackGoesOutAgain() {
        see("Home", 0)
        ledger.came(at: at(0), user: "u")
        ledger.left(at: at(10))
        ledger.accept(ledger.waiting(at: at(10)), at: at(10))
        XCTAssertEqual(ledger.waiting(at: at(11)), [])
        ledger.came(at: at(12), user: "u")
        XCTAssertEqual(ledger.waiting(at: at(12)).first?.screens, ["Home": .init(views: 1)])
    }

    func testSwitchedOffItForgetsWhatIsShowing() {
        see("Home", 0)
        ledger.came(at: at(0), user: "u")
        ledger.keepOnly(widgets: true, launches: true, screens: false)
        XCTAssertNil(ledger.records.first?.totals.screens)
        ledger.left(at: at(10))
        XCTAssertNil(ledger.records.first?.totals.screens)
    }
}
