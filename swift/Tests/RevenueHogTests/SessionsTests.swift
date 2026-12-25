import XCTest
@testable import RevenueHog

final class SessionLedgerTests: XCTestCase {
    private var ledger = SessionLedger(records: [], running: nil, hasStarted: false)
    private let start = TestSupport.date("2026-12-24T10:00:00Z")

    override func setUp() {
        super.setUp()
        ledger = SessionLedger(records: [], running: nil, hasStarted: false)
    }

    private func at(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

    private func numbers(_ record: SessionRecord?) -> [Int] {
        record.map { [$0.numbers.sessions, $0.numbers.cold, $0.numbers.seconds] } ?? []
    }

    func testTheFirstSessionOfAProcessIsCold() {
        ledger.came(at: at(0), user: "u")
        XCTAssertEqual(numbers(ledger.records.first), [1, 1, 0])
        ledger.left(at: at(60))
        ledger.came(at: at(600), user: "u")
        ledger.left(at: at(610))
        XCTAssertEqual(ledger.records.count, 1)
        XCTAssertEqual(numbers(ledger.records.first), [2, 1, 70])
    }

    /// The system says that the app comes, and then that it is active.
    func testBothSignalsCountOnce() {
        ledger.came(at: at(0), user: "u")
        ledger.came(at: at(0.4), user: "u")
        ledger.left(at: at(5))
        ledger.left(at: at(5.1))
        XCTAssertEqual(numbers(ledger.records.first), [1, 1, 5])
    }

    func testBackWithinThirtySecondsIsTheSameSession() {
        ledger.came(at: at(0), user: "u")
        ledger.left(at: at(10))
        ledger.came(at: at(40), user: "u")
        ledger.left(at: at(45))
        // The thirty seconds away are not counted.
        XCTAssertEqual(numbers(ledger.records.first), [1, 1, 15])
        ledger.came(at: at(76), user: "u")
        XCTAssertEqual(numbers(ledger.records.first), [2, 1, 15])
    }

    func testTimeIsAddedWhileTheSessionGoesOn() {
        ledger.came(at: at(0), user: "u")
        XCTAssertEqual(ledger.waiting(at: at(20)).first?.seconds, 20)
        XCTAssertEqual(ledger.waiting(at: at(50)).first?.seconds, 50)
        ledger.left(at: at(60))
        XCTAssertEqual(ledger.waiting(at: at(90)).first?.seconds, 60)
    }

    func testShortVisitsAddUp() {
        for visit in 0..<4 {
            ledger.came(at: at(Double(visit) * 100), user: "u")
            ledger.left(at: at(Double(visit) * 100 + 0.6))
        }
        XCTAssertEqual(numbers(ledger.records.first), [4, 1, 2])
    }

    func testASessionAcrossMidnightStaysWithItsDay() {
        let evening = TestSupport.date("2026-12-24T23:59:00Z")
        ledger.came(at: evening, user: "u")
        ledger.left(at: evening.addingTimeInterval(180))
        // Back within thirty seconds, on the new day already.
        ledger.came(at: evening.addingTimeInterval(190), user: "u")
        ledger.left(at: evening.addingTimeInterval(200))
        XCTAssertEqual(ledger.records.map(\.day), ["2026-12-24"])
        XCTAssertEqual(numbers(ledger.records.first), [1, 1, 190])

        ledger.came(at: evening.addingTimeInterval(3_600), user: "u")
        XCTAssertEqual(ledger.records.map(\.day), ["2026-12-24", "2026-12-25"])
        XCTAssertEqual(numbers(ledger.records.last), [1, 0, 0])
        XCTAssertNotEqual(ledger.records[0].key, ledger.records[1].key)
    }

    func testAClockThatIsSetBackTakesNothingAway() {
        ledger.came(at: at(100), user: "u")
        ledger.left(at: at(130))
        ledger.came(at: at(300), user: "u")
        ledger.left(at: at(200))
        XCTAssertEqual(numbers(ledger.records.first), [2, 1, 30])
    }

    func testAnAnonymousUserWhoLogsInKeepsTheRecord() {
        ledger.came(at: at(0), user: "$anon_1")
        let key = ledger.records[0].key
        ledger.rename("$anon_1", to: "user_42")
        ledger.left(at: at(30))
        ledger.came(at: at(100), user: "user_42")
        XCTAssertEqual(ledger.records.map(\.key), [key])
        XCTAssertEqual(ledger.records.map(\.appUserId), ["user_42"])
        XCTAssertEqual(numbers(ledger.records.first), [2, 1, 30])
    }

    func testAnotherUserGetsARecordOfTheirOwn() {
        ledger.came(at: at(0), user: "user_1")
        ledger.changeUser(to: "user_2", at: at(40))
        XCTAssertEqual(ledger.records.map(\.appUserId), ["user_1", "user_2"])
        XCTAssertNotEqual(ledger.records[0].key, ledger.records[1].key)
        ledger.left(at: at(60))
        XCTAssertEqual(numbers(ledger.records[0]), [1, 1, 40])
        // The session that was running is their first.
        XCTAssertEqual(numbers(ledger.records[1]), [1, 1, 20])
    }

    /// Back to the first user: the closed record takes nothing more.
    func testAClosedRecordStaysClosed() {
        ledger.came(at: at(0), user: "user_1")
        ledger.changeUser(to: "user_2", at: at(10))
        ledger.changeUser(to: "user_1", at: at(20))
        XCTAssertEqual(ledger.records.map(\.appUserId), ["user_1", "user_2", "user_1"])
        XCTAssertEqual(Set(ledger.records.map(\.key)).count, 3)
    }

    func testAUserWhoChangesInTheBackgroundStartsNothing() {
        ledger.came(at: at(0), user: "user_1")
        ledger.left(at: at(10))
        ledger.changeUser(to: "user_2", at: at(12))
        XCTAssertEqual(ledger.records.count, 1)
        // Within thirty seconds, but it is somebody else now.
        ledger.came(at: at(15), user: "user_2")
        XCTAssertEqual(numbers(ledger.records.last), [1, 0, 0])
        XCTAssertEqual(ledger.records.last?.appUserId, "user_2")
    }

    func testOnlyNewNumbersAreSentAgain() {
        ledger.came(at: at(0), user: "u")
        let sent = ledger.waiting(at: at(10))
        XCTAssertEqual(sent.map(\.seconds), [10])
        // The session went on while they were on their way.
        ledger.left(at: at(15))
        ledger.accept(sent, at: at(16))
        let again = ledger.waiting(at: at(20))
        XCTAssertEqual(again.map(\.seconds), [15])
        XCTAssertEqual(again.map(\.key), sent.map(\.key))
        ledger.accept(again, at: at(21))
        XCTAssertEqual(ledger.waiting(at: at(22)), [])
    }

    func testAFinishedRecordIsForgottenOnceItIsAccepted() {
        ledger.came(at: at(0), user: "user_1")
        ledger.changeUser(to: "user_2", at: at(10))
        ledger.left(at: at(20))
        ledger.accept(ledger.waiting(at: at(20)), at: at(20))
        // The one of today goes on.
        XCTAssertEqual(ledger.records.map(\.appUserId), ["user_2"])

        let tomorrow = at(86_400)
        ledger.came(at: tomorrow, user: "user_2")
        XCTAssertEqual(ledger.records.map(\.day), ["2026-12-25"])
    }

    func testDaysTheServerWouldNotTakeAreDropped() {
        for day in 0...9 {
            ledger.came(at: at(Double(day) * 86_400), user: "u")
            ledger.left(at: at(Double(day) * 86_400 + 60))
        }
        XCTAssertEqual(ledger.records.first?.day, "2026-12-26")
        XCTAssertEqual(ledger.records.last?.day, "2027-01-02")
        XCTAssertEqual(ledger.records.count, 8)

        // A clock that was wrong and is right again.
        ledger.came(at: TestSupport.date("2031-01-01T00:00:00Z"), user: "u")
        ledger.left(at: TestSupport.date("2031-01-01T00:01:00Z"))
        XCTAssertEqual(ledger.records.map(\.day), ["2031-01-01"])
        ledger.came(at: at(10 * 86_400), user: "u")
        XCTAssertEqual(ledger.records.map(\.day), ["2027-01-03"])
    }

    func testAtMostFourteenAreKept() {
        ledger.came(at: at(0), user: "user_0")
        for user in 1...20 { ledger.changeUser(to: "user_\(user)", at: at(Double(user))) }
        XCTAssertEqual(ledger.records.count, 14)
        XCTAssertEqual(ledger.records.first?.appUserId, "user_7")
        XCTAssertEqual(ledger.records.last?.appUserId, "user_20")
    }

    func testNumbersStayWithinWhatTheServerTakes() {
        let record = SessionRecord(
            appUserId: "u", day: "2026-12-24", key: "k", sessions: 4_000, cold: 2_000, seconds: 200_000
        )
        XCTAssertEqual(numbers(record), [1_000, 1_000, 86_400])
    }

    // MARK: Widgets and launches

    func testTheNewestNumberOfWidgets() {
        ledger.noteWidgets(3)
        XCTAssertTrue(ledger.records.isEmpty)
        ledger.came(at: at(0), user: "u")
        XCTAssertNil(ledger.records.first?.totals.widgets)
        ledger.noteWidgets(3)
        ledger.noteWidgets(1)
        XCTAssertEqual(ledger.records.first?.totals.widgets, 1)
        ledger.noteWidgets(0)
        XCTAssertEqual(ledger.records.first?.totals.widgets, 0)
        ledger.noteWidgets(500)
        XCTAssertEqual(ledger.records.first?.totals.widgets, 99)
        // The answer can come when the app was just left.
        ledger.left(at: at(5))
        ledger.noteWidgets(2)
        XCTAssertEqual(ledger.records.first?.totals.widgets, 2)
    }

    func testLaunchesAddUp() {
        ledger.came(at: at(0), user: "u")
        XCTAssertNil(ledger.records.first?.totals.launches)
        ledger.noteLaunch(milliseconds: 840)
        ledger.noteLaunch(milliseconds: 1_160)
        // Nothing the server would throw the whole part away for.
        ledger.noteLaunch(milliseconds: 20_001)
        ledger.noteLaunch(milliseconds: -1)
        XCTAssertEqual(ledger.records.first?.totals.launches, 2)
        XCTAssertEqual(ledger.records.first?.totals.launchMs, 2_000)
    }

    /// The widgets are still there, and the launch was the first user's.
    func testAnotherUserKeepsTheWidgetsAndNotTheLaunch() {
        ledger.came(at: at(0), user: "user_1")
        ledger.noteWidgets(2)
        ledger.noteLaunch(milliseconds: 840)
        ledger.changeUser(to: "user_2", at: at(40))
        XCTAssertEqual(ledger.records.map(\.totals.widgets), [2, 2])
        XCTAssertEqual(ledger.records.map(\.totals.launches), [1, nil])
        XCTAssertEqual(ledger.records.map(\.totals.launchMs), [840, nil])
        ledger.rename("user_2", to: "user_3")
        XCTAssertEqual(ledger.records.map(\.totals.widgets), [2, 2])
    }

    func testARecordGoesOutAgainWhenAnyPartChanged() {
        ledger.came(at: at(0), user: "u")
        ledger.left(at: at(10))
        func send() -> SessionTotals? {
            let waiting = ledger.waiting(at: at(10))
            ledger.accept(waiting, at: at(10))
            return waiting.first
        }
        XCTAssertNotNil(send())
        XCTAssertNil(send())
        ledger.noteWidgets(1)
        XCTAssertEqual(send()?.widgets, 1)
        ledger.noteWidgets(1)
        XCTAssertNil(send())
        ledger.noteWidgets(0)
        XCTAssertEqual(send()?.widgets, 0)
        ledger.noteLaunch(milliseconds: 500)
        XCTAssertEqual(send()?.launchMs, 500)
        XCTAssertNil(send())
    }

    /// And so does one that grew while it was on its way.
    func testAPartThatChangedOnTheWayGoesOutAgain() {
        ledger.came(at: at(0), user: "u")
        ledger.noteWidgets(1)
        let sent = ledger.waiting(at: at(10))
        ledger.noteWidgets(2)
        ledger.accept(sent, at: at(10))
        XCTAssertEqual(ledger.waiting(at: at(10)).map(\.widgets), [2])
    }

    /// What is switched off is taken out, and that alone sends nothing again.
    func testAPartThatIsSwitchedOffIsForgotten() {
        ledger.came(at: at(0), user: "u")
        ledger.left(at: at(10))
        ledger.noteWidgets(1)
        ledger.noteLaunch(milliseconds: 500)
        ledger.accept(ledger.waiting(at: at(10)), at: at(10))
        ledger.keepOnly(widgets: true, launches: false, screens: false)
        XCTAssertEqual(ledger.records.map(\.totals.widgets), [1])
        XCTAssertEqual(ledger.records.map(\.totals.launches), [nil])
        XCTAssertEqual(ledger.records.map(\.totals.launchMs), [nil])
        XCTAssertEqual(ledger.waiting(at: at(10)), [])
        ledger.keepOnly(widgets: false, launches: false, screens: false)
        XCTAssertEqual(ledger.records.map(\.totals.widgets), [nil])
        XCTAssertEqual(ledger.waiting(at: at(10)), [])
    }

    func testAKeyIsSixteenHexCharacters() {
        let keys = (0..<200).map { _ in SessionLedger.newKey() }
        XCTAssertEqual(Set(keys).count, 200)
        XCTAssertTrue(keys.allSatisfy { $0.range(of: "^[0-9a-f]{16}$", options: .regularExpression) != nil })
    }
}

/// The ledger inside the client: what is stored, sent and sent again.
final class SessionsTests: XCTestCase {
    private var directory: URL!
    private var store = MemoryStore()
    private var process = SessionProcess()
    private let clock = Clock(TestSupport.date("2026-12-24T10:00:00Z"))

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
        store = MemoryStore()
        process = SessionProcess()
        clock.value = TestSupport.date("2026-12-24T10:00:00Z")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    private func makeClient(
        _ transport: Transport, options: Options? = nil, isForeground: Bool = true, supported: Bool = true
    ) -> HogClient {
        let clock = clock
        return TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, now: { clock.value },
            options: options ?? Options(baseURL: URL(string: "https://example.test")!, logLevel: .silent),
            isForeground: { isForeground }, recordsAutomaticEvents: supported, sessionProcess: process
        )
    }

    private func batches(_ transport: MockTransport) -> [[String: Any]] {
        transport.recorded.filter { $0.url.path == HogClient.eventsPath }.map(\.json)
    }

    private func sessions(_ batch: [String: Any]?) -> [[String: Any]] { batch?["sessions"] as? [[String: Any]] ?? [] }

    private var kept: [SessionRecord] { Storage(store: store, secure: MemoryStore()).sessionRecords }

    /// Adding one to the largest number there is would crash the app, at every
    /// launch from then on.
    func testDamagedTotalsAreThrownAway() async {
        for numbers in [
            #""sessions":9223372036854775807,"cold":1,"seconds":1"#,
            #""sessions":3,"cold":9223372036854775807,"seconds":1"#,
            #""sessions":-1,"cold":0,"seconds":1"#,
            #""sessions":3,"cold":-1,"seconds":1"#,
            #""sessions":3,"cold":1,"seconds":-1"#,
            #""sessions":3,"cold":1,"seconds":1,"widgets":100"#,
            #""sessions":3,"cold":1,"seconds":1,"launches":9223372036854775807,"launchMs":1"#,
            #""sessions":3,"cold":1,"seconds":1,"launches":1,"launchMs":20001"#,
            #""sessions":3,"cold":1,"seconds":1,"launchMs":1"#,
            #""sessions":3,"cold":1,"seconds":1,"screens":{"Home":[9223372036854775807,0]}"#,
            #""sessions":3,"cold":1,"seconds":1,"screens":{"Home":[1,2]}"#,
            #""sessions":3,"cold":1,"seconds":1,"screens":{"Home":[1]}"#,
        ] {
            let client = makeClient(MockTransport())
            let user = await client.appUserId
            store.set(#"[{"appUserId":"\#(user)","day":"2026-12-24","key":"damaged","isClosed":false,\#(numbers)}]"#, forKey: "rh_sessions")
            process.value = .init()
            await client.cameToForeground(at: clock.value)
            XCTAssertEqual(kept.map(\.sessions), [1], numbers)
            XCTAssertNotEqual(kept.first?.key, "damaged", numbers)
        }
    }

    /// As 0.11.0 wrote them, before it was updated in the middle of the day.
    func testTotalsFromTheVersionBeforeGoOn() async {
        let transport = MockTransport()
        let client = makeClient(transport, options: Options(
            baseURL: URL(string: "https://example.test")!, logLevel: .silent,
            automaticEvents: AutomaticEvent.standard.union([.screens])
        ))
        let user = await client.appUserId
        let taken = #""accepted":{"sessions":2,"cold":1,"seconds":70}"#
        store.set(
            #"[{"appUserId":"\#(user)","day":"2026-12-24","key":"9f2c61ab04d7e35b","sessions":2,"cold":1,"seconds":70.4,"isClosed":false,\#(taken)}]"#,
            forKey: "rh_sessions"
        )
        XCTAssertEqual(kept.map(\.isAccepted), [true])
        // Nothing is sent just because of the update.
        await client.flushAll()
        XCTAssertEqual(batches(transport).count, 0)

        await client.startAutomaticEvents().value
        await client.noteForTotals(.widgets(2), at: clock.value)
        await client.screenAppeared("Home", id: nil, isAutomatic: false, at: clock.value)
        clock.value += 10
        await client.wentToBackground(at: clock.value)
        await client.flushAll()
        let totals = sessions(batches(transport).first)
        XCTAssertEqual(totals.map { $0["key"] as? String }, ["9f2c61ab04d7e35b"])
        XCTAssertEqual(totals.first?["sessions"] as? Int, 3)
        XCTAssertEqual(totals.first?["seconds"] as? Int, 80)
        XCTAssertEqual(totals.first?["widgets"] as? Int, 2)
        XCTAssertEqual(totals.first?["screens"] as? [String: [Int]], ["Home": [1, 1]])
        XCTAssertEqual(kept.map(\.isAccepted), [true])
    }

    /// The whole record as it goes over the wire.
    func testMoreInTheSameRecord() async {
        let transport = MockTransport()
        let capture = FakeCapture()
        let clock = clock
        let client = TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, now: { clock.value },
            options: Options(
                baseURL: URL(string: "https://example.test")!, logLevel: .silent,
                automaticEvents: [.sessions, .widgets, .launchTime, .screens]
            ),
            isForeground: { false }, capture: capture, recordsAutomaticEvents: true, sessionProcess: process
        )
        await client.startAutomaticEvents().value
        XCTAssertEqual(capture.names, ["rh_widgets", "rh_launch_time", "rh_screens"])
        capture.notes(.screen("Home", id: "1"), at: clock.value)
        // The launch is told before anybody counted the session it belongs to.
        capture.notes(.launch(milliseconds: 840), at: clock.value)
        await client.mailbox.settle()
        await client.cameToForeground(at: clock.value)
        capture.notes(.widgets(2), at: clock.value)
        capture.notes(.screen("Paywall", id: "2"), at: clock.value + 5)
        capture.notes(.screenClosed(id: "2"), at: clock.value + 9)
        await client.mailbox.settle()
        clock.value += 10
        await client.wentToBackground(at: clock.value)
        await client.flushAll()

        let totals = sessions(batches(transport).first).first ?? [:]
        XCTAssertEqual(Set(totals.keys), [
            "appUserId", "day", "key", "sessions", "cold", "seconds", "widgets", "launches", "launchMs", "screens",
        ])
        XCTAssertEqual(totals["sessions"] as? Int, 1)
        XCTAssertEqual(totals["widgets"] as? Int, 2)
        XCTAssertEqual(totals["launches"] as? Int, 1)
        XCTAssertEqual(totals["launchMs"] as? Int, 840)
        XCTAssertEqual(totals["screens"] as? [String: [Int]], ["Home": [1, 1], "Paywall": [1, 0]])
    }

    /// The app can be left before its launch time is told, and that must not
    /// bring the session back.
    func testALaunchThatIsToldAfterTheAppWasLeft() async {
        let client = makeClient(MockTransport(), options: Options(
            logLevel: .silent, automaticEvents: [.sessions, .launchTime]
        ))
        await client.startAutomaticEvents().value
        let start = clock.value
        await client.cameToForeground(at: start)
        clock.value = start + 1
        await client.wentToBackground(at: clock.value)
        await client.noteForTotals(.launch(milliseconds: 700), at: start)
        clock.value = start + 3_600
        await client.cameToForeground(at: clock.value)
        clock.value = start + 3_660
        await client.wentToBackground(at: clock.value)
        XCTAssertEqual(kept.map(\.sessions), [2])
        XCTAssertEqual(kept.map(\.seconds), [61])
        XCTAssertEqual(kept.map(\.launches), [1])
    }

    /// Each part has a name of its own in the server's list.
    func testTheServerSwitchesOnePartOff() async {
        let client = makeClient(MockTransport(), options: Options(
            logLevel: .silent, automaticEvents: [.sessions, .widgets, .launchTime, .screens]
        ))
        await client.startAutomaticEvents().value
        func fill() async {
            await client.noteForTotals(.widgets(2), at: clock.value)
            await client.noteForTotals(.launch(milliseconds: 840), at: clock.value)
            await client.screenAppeared("Home", id: nil, isAutomatic: false, at: clock.value)
        }
        await fill()
        await client.noteAutomaticOff(in: Data(#"{"automaticOff":["rh_launch_time","rh_screens"]}"#.utf8))
        XCTAssertEqual(kept.map(\.widgets), [2])
        XCTAssertEqual(kept.map(\.launches), [nil])
        XCTAssertEqual(kept.map(\.screens), [nil])
        await fill()
        XCTAssertEqual(kept.map(\.launches), [nil])
        XCTAssertEqual(kept.map(\.screens), [nil])
        await client.noteAutomaticOff(in: Data(#"{"automaticOff":["rh_widgets"]}"#.utf8))
        XCTAssertEqual(kept.map(\.widgets), [nil])
        XCTAssertEqual(kept.map(\.sessions), [1])
        await fill()
        XCTAssertEqual(kept.map(\.widgets), [nil])
        XCTAssertEqual(kept.map(\.launches), [1])
        XCTAssertEqual(kept.first?.screens, ["Home": .init(views: 1)])
    }

    /// Nothing of it is asked for by the options of this launch.
    func testPartsThatAnUpdateLeavesOutAreForgotten() async {
        let every = Options(logLevel: .silent, automaticEvents: [.sessions, .widgets, .launchTime, .screens])
        let first = makeClient(MockTransport(), options: every)
        await first.startAutomaticEvents().value
        await first.noteForTotals(.widgets(2), at: clock.value)
        await first.screenAppeared("Home", id: nil, isAutomatic: false, at: clock.value)

        process = SessionProcess()
        let second = makeClient(MockTransport(), options: Options(logLevel: .silent, automaticEvents: [.sessions]))
        await second.startAutomaticEvents().value
        XCTAssertEqual(kept.map(\.sessions), [2])
        XCTAssertEqual(kept.map(\.widgets), [nil])
        XCTAssertEqual(kept.map(\.screens), [nil])
    }

    /// More seconds than a day has are possible: a screen that is never off.
    func testAVeryLongSessionIsNoDamage() async {
        let client = makeClient(MockTransport())
        await client.cameToForeground(at: clock.value)
        clock.value = clock.value.addingTimeInterval(3 * 86_400)
        await client.wentToBackground(at: clock.value)
        XCTAssertEqual(kept.first?.seconds, 3 * 86_400)
        XCTAssertEqual(kept.first?.totals.seconds, 86_400)
    }

    func testASessionIsOnDiskFromItsFirstMoment() async {
        let client = makeClient(MockTransport())
        await client.startAutomaticEvents().value
        XCTAssertEqual(kept.map(\.sessions), [1])
        XCTAssertEqual(kept.map(\.cold), [1])
        XCTAssertEqual(kept.first?.day, "2026-12-24")
        let user = await client.appUserId
        XCTAssertEqual(kept.first?.appUserId, user)
    }

    /// Only the main thread knows whether the app is on screen, and at launch
    /// the app may keep it busy.
    func testNothingInTheMailboxWaitsForTheMainThread() async {
        let gate = Gate(), clock = clock
        let client = TestSupport.makeClient(
            transport: MockTransport(), store: store, queueDirectory: directory, now: { clock.value },
            isForeground: { await gate.wait(); return true }, recordsAutomaticEvents: true, sessionProcess: process
        )
        let started = await firstResult(within: 5) { () -> Task<Void, Never>? in
            let look = await client.startAutomaticEvents()
            await client.mailbox.post { await client.track("tap", properties: nil) }
            await client.mailbox.settle()
            return look
        }
        XCTAssertNotNil(started ?? nil)
        XCTAssertTrue(kept.isEmpty)
        gate.open()
        await started??.value
        XCTAssertEqual(kept.map(\.sessions), [1])
    }

    /// The answer can be older than what the system has said since.
    func testAnAnswerThatComesAfterTheAppWasLeftStartsNoSession() async {
        let gate = Gate(), clock = clock
        let client = TestSupport.makeClient(
            transport: MockTransport(), store: store, queueDirectory: directory, now: { clock.value },
            isForeground: { await gate.wait(); return true }, recordsAutomaticEvents: true, sessionProcess: process
        )
        let look = await client.startAutomaticEvents()
        await client.wentToBackground(at: clock.value)
        gate.open()
        await look.value
        XCTAssertTrue(kept.isEmpty)
    }

    func testALaunchInTheBackgroundIsNoSession() async {
        let client = makeClient(MockTransport(), isForeground: false)
        await client.startAutomaticEvents().value
        XCTAssertTrue(kept.isEmpty)
        // The first time somebody looks at it is still the start of the process.
        await client.cameToForeground(at: clock.value)
        XCTAssertEqual(kept.map(\.cold), [1])
    }

    /// The whole batch as it goes over the wire.
    func testLeavingSendsTheTotals() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "user_42")
        await client.startAutomaticEvents().value
        clock.value += 812.9
        await client.wentToBackground(at: clock.value)
        await client.flushAll()

        XCTAssertEqual(batches(transport).count, 1)
        let batch = batches(transport).first
        XCTAssertEqual(batch?["bundleId"] as? String, "com.example.app")
        XCTAssertEqual(batch?["platform"] as? String, "ios")
        XCTAssertEqual((batch?["events"] as? [Any])?.count, 0)
        let totals = sessions(batch).first ?? [:]
        XCTAssertEqual(Set(totals.keys), ["appUserId", "day", "key", "sessions", "cold", "seconds"])
        XCTAssertEqual(totals["appUserId"] as? String, "user_42")
        XCTAssertEqual(totals["day"] as? String, "2026-12-24")
        XCTAssertEqual(totals["key"] as? String, kept.first?.key)
        XCTAssertEqual(totals["sessions"] as? Int, 1)
        XCTAssertEqual(totals["cold"] as? Int, 1)
        XCTAssertEqual(totals["seconds"] as? Int, 812)
    }

    func testTotalsTheServerHasAreNotSentAgain() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        clock.value += 5
        await client.wentToBackground(at: clock.value)
        await client.flushAll()
        await client.flushAll()
        XCTAssertEqual(batches(transport).count, 1)
    }

    func testALostRequestIsRepeatedWithTheSameKey() async {
        let net = MockTransport.Response.networkError
        // Refused for good is an answer too, so the third one is the last.
        let transport = MockTransport(script: [net, net, net, .status(503), net, net, .status(400)])
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        clock.value += 5
        await client.wentToBackground(at: clock.value)
        for _ in 0..<4 { await client.flushAll() }
        let sent = batches(transport).map { sessions($0).first }
        XCTAssertEqual(sent.count, 7)
        XCTAssertEqual(Set(sent.map { $0?["key"] as? String }).count, 1)
        XCTAssertEqual(Set(sent.map { $0?["seconds"] as? Int }), [5])
    }

    func testTotalsGoAlongWithTheNextBatch() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        clock.value += 3
        // On their own they wait for the app to be left.
        await client.flushEvents()
        XCTAssertEqual(batches(transport).count, 0)

        await client.track("tap", properties: nil)
        clock.value += 4
        await client.flushEvents()
        XCTAssertEqual(batches(transport).count, 1)
        XCTAssertEqual((batches(transport)[0]["events"] as? [Any])?.count, 1)
        XCTAssertEqual(sessions(batches(transport)[0]).first?["seconds"] as? Int, 7)
    }

    /// Newer totals make up for a lost request, so it is never kept.
    func testTotalsNeverWaitInTheQueue() async {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net, net, net, net])
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        clock.value += 10
        await client.flushEvents(.alsoAlone)
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)

        await client.track("tap", properties: nil)
        await client.flushEvents()
        let queued = DiskQueue(directory: directory).load()
        XCTAssertEqual(queued.count, 1)
        XCTAssertFalse(String(decoding: queued[0].body, as: UTF8.self).contains("sessions"))

        clock.value += 10
        await client.flushEvents(.alsoAlone)
        let last = sessions(batches(transport).last).first
        XCTAssertEqual(last?["seconds"] as? Int, 20)
        XCTAssertEqual(last?["key"] as? String, kept.first?.key)
    }

    /// Killed in the middle of it: the next launch still reports the session.
    func testTheNextLaunchSendsWhatIsLeft() async {
        let first = makeClient(MockTransport())
        await first.startAutomaticEvents().value
        let key = kept.first?.key

        process = SessionProcess()
        clock.value += 60
        let transport = MockTransport()
        let second = makeClient(transport)
        await second.startAutomaticEvents().value
        await second.start()
        let totals = sessions(batches(transport).first)
        XCTAssertEqual(totals.map { $0["key"] as? String }, [key])
        XCTAssertEqual(totals.first?["sessions"] as? Int, 2)
        XCTAssertEqual(totals.first?["cold"] as? Int, 2)
    }

    func testALaunchWithNothingLeftSendsNoTotals() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.start()
        XCTAssertTrue(batches(transport).isEmpty)
        XCTAssertEqual(kept.map(\.sessions), [1])
    }

    func testLoggingInKeepsTheKeyAndLoggingOutDoesNot() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        let key = kept[0].key
        await client.identify(userId: "user_1")
        XCTAssertEqual(kept.map(\.key), [key])
        XCTAssertEqual(kept.map(\.appUserId), ["user_1"])
        // The same user again changes nothing.
        await client.identify(userId: "user_1")
        XCTAssertEqual(kept.map(\.key), [key])

        clock.value += 10
        await client.reset()
        let anonymous = await client.appUserId
        XCTAssertEqual(kept.map(\.appUserId), ["user_1", anonymous])
        XCTAssertEqual(kept.map(\.seconds), [10, 0])

        await client.identify(userId: "user_2")
        // The login sends both. What is over and delivered is not kept.
        XCTAssertEqual(sessions(batches(transport).last).map { $0["appUserId"] as? String }, ["user_1", "user_2"])
        XCTAssertEqual(kept.map(\.appUserId), ["user_2"])
        XCTAssertNotEqual(kept.first?.key, key)
    }

    /// Totals under the new ID would make the server create that user, where it
    /// can simply rename the anonymous one.
    func testALoginSendsTheTotalsAfterTheIdentify() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        let key = kept[0].key
        await client.track("tap", properties: nil)
        await client.identify(userId: "user_42")

        XCTAssertEqual(
            transport.recorded.map(\.url.path), [HogClient.eventsPath, "/api/sdk/v1/identify", HogClient.eventsPath]
        )
        let before = transport.recorded.first?.json, after = transport.recorded.last?.json
        XCTAssertEqual((before?["events"] as? [[String: Any]])?.count, 1)
        XCTAssertNil(before?["sessions"])
        XCTAssertEqual(sessions(after).map { $0["appUserId"] as? String }, ["user_42"])
        XCTAssertEqual(sessions(after).map { $0["key"] as? String }, [key])
        XCTAssertEqual(kept.map(\.isAccepted), [true])

        // The same user again, as at every launch, is no reason for a request
        // of their own.
        clock.value += 10
        await client.identify(userId: "user_42")
        XCTAssertEqual(transport.recorded.map(\.url.path).suffix(2), [HogClient.eventsPath, "/api/sdk/v1/identify"])
    }

    func testAGuestWhoSignsInKeepsTheRecord() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.identify(userId: "guest_1", guest: .yes)
        let before = sessions(transport.recorded.last?.json).first
        XCTAssertEqual(before?["appUserId"] as? String, "guest_1")
        clock.value += 60
        await client.identify(userId: "user_42")
        let after = sessions(transport.recorded.last?.json)
        XCTAssertEqual(after.map { $0["appUserId"] as? String }, ["user_42"])
        XCTAssertEqual(after.map { $0["key"] as? String }, [before?["key"] as? String])
        XCTAssertEqual(after.map { $0["seconds"] as? Int }, [60])
    }

    /// Without a network the identify is queued, and the totals wait for the
    /// next flush.
    func testTotalsWaitWhenALoginIsQueued() async {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net])
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.identify(userId: "user_42")
        XCTAssertEqual(Set(transport.recorded.map(\.url.path)), ["/api/sdk/v1/identify"])
        XCTAssertEqual(kept.map(\.isAccepted), [false])

        await client.flushAll()
        XCTAssertEqual(kept.map(\.isAccepted), [true])
    }

    /// The server renames the anonymous user only as long as it has not heard
    /// of the new one.
    func testALoginThatWaitedGoesOutBeforeWhatCameAfterIt() async {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net])
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.identify(userId: "user_42")
        await client.track("tap", properties: nil)
        let before = transport.recorded.count

        await client.flushAll()
        let sent = transport.recorded.dropFirst(before)
        XCTAssertEqual(sent.map(\.url.path), [HogClient.identifyPath, HogClient.eventsPath])
        XCTAssertEqual(sessions(sent.last?.json).map { $0["appUserId"] as? String }, ["user_42"])
    }

    func testTotalsStayAsLongAsALoginWaits() async {
        let transport = MockTransport(script: Array(repeating: .networkError, count: 40))
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.identify(userId: "user_42")
        await client.track("tap", properties: nil)
        let before = transport.recorded.count
        await client.flushAll()
        // The login is tried once per flush.
        XCTAssertEqual(transport.recorded.dropFirst(before).filter { $0.url.path == HogClient.identifyPath }.count, 1)
        // The events join the queue behind it, without the totals.
        XCTAssertEqual(batches(transport).count, 0)
        let queued = DiskQueue(directory: directory).load()
        XCTAssertEqual(queued.map(\.path), [HogClient.identifyPath, HogClient.eventsPath])
        let batch = queued.last.flatMap { try? JSONSerialization.jsonObject(with: $0.body) } as? [String: Any]
        XCTAssertEqual((batch?["events"] as? [Any])?.count, 1)
        XCTAssertEqual(sessions(batch).count, 0)
        XCTAssertEqual(kept.map(\.isAccepted), [false])
    }

    func testSwitchingTheUserDirectlyStartsANewRecord() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "user_1")
        await client.startAutomaticEvents().value
        clock.value += 11
        await client.identify(userId: "user_2")
        let sent = sessions(batches(transport).last)
        XCTAssertEqual(sent.map { $0["appUserId"] as? String }, ["user_1", "user_2"])
        XCTAssertEqual(sent.map { $0["sessions"] as? Int }, [1, 1])
        // The first one is finished, and the server has it.
        XCTAssertEqual(kept.map(\.appUserId), ["user_2"])
    }

    /// An app may call `configure()` again in the middle of a session.
    func testAnotherClientInTheSameProcessGoesOnCounting() async {
        let first = makeClient(MockTransport())
        await first.startAutomaticEvents().value
        clock.value += 20
        let second = makeClient(MockTransport())
        await second.startAutomaticEvents(replacing: first).value
        clock.value += 5
        await second.wentToBackground(at: clock.value)
        XCTAssertEqual(kept.map(\.sessions), [1])
        XCTAssertEqual(kept.map(\.seconds), [25])
    }

    func testTheServerSwitchesTotalsOff() async {
        let transport = MockTransport(script: [.json(200, #"{"ok":true,"automaticOff":["rh_session"]}"#)])
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.track("tap", properties: nil)
        await client.flushEvents()
        XCTAssertTrue(kept.isEmpty)
        await client.cameToForeground(at: clock.value)
        XCTAssertTrue(kept.isEmpty)
    }

    func testNothingIsCountedWhereNothingIsRecorded() async {
        for (options, supported) in [
            (Options(logLevel: .silent), false),
            (Options(logLevel: .silent, enableAutomaticEvents: false), true),
            (Options(logLevel: .silent, automaticEvents: [.reviewPrompt]), true),
        ] {
            let client = makeClient(MockTransport(), options: options, supported: supported)
            await client.startAutomaticEvents().value
            await client.cameToForeground(at: clock.value)
            XCTAssertTrue(kept.isEmpty)
        }
    }
}
