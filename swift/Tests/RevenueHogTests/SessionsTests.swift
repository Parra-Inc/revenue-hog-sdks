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
        ] {
            let client = makeClient(MockTransport())
            let user = await client.appUserId
            store.set(#"[{"appUserId":"\#(user)","day":"2026-12-24","key":"damaged","isClosed":false,\#(numbers)}]"#, forKey: "rh_sessions")
            process.value = (nil, false)
            await client.cameToForeground(at: clock.value)
            XCTAssertEqual(kept.map(\.sessions), [1], numbers)
            XCTAssertNotEqual(kept.first?.key, "damaged", numbers)
        }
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
        await client.startAutomaticEvents()
        XCTAssertEqual(kept.map(\.sessions), [1])
        XCTAssertEqual(kept.map(\.cold), [1])
        XCTAssertEqual(kept.first?.day, "2026-12-24")
        let user = await client.appUserId
        XCTAssertEqual(kept.first?.appUserId, user)
    }

    func testALaunchInTheBackgroundIsNoSession() async {
        let client = makeClient(MockTransport(), isForeground: false)
        await client.startAutomaticEvents()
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
        await client.startAutomaticEvents()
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
        await client.startAutomaticEvents()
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
        await client.startAutomaticEvents()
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
        await client.startAutomaticEvents()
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
        await client.startAutomaticEvents()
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
        await first.startAutomaticEvents()
        let key = kept.first?.key

        process = SessionProcess()
        clock.value += 60
        let transport = MockTransport()
        let second = makeClient(transport)
        await second.startAutomaticEvents()
        await second.start()
        let totals = sessions(batches(transport).first)
        XCTAssertEqual(totals.map { $0["key"] as? String }, [key])
        XCTAssertEqual(totals.first?["sessions"] as? Int, 2)
        XCTAssertEqual(totals.first?["cold"] as? Int, 2)
    }

    func testALaunchWithNothingLeftSendsNoTotals() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents()
        await client.start()
        XCTAssertTrue(batches(transport).isEmpty)
        XCTAssertEqual(kept.map(\.sessions), [1])
    }

    func testLoggingInKeepsTheKeyAndLoggingOutDoesNot() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents()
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
        await client.startAutomaticEvents()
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

    /// Without a network the identify is queued, and the totals wait for the
    /// next flush.
    func testTotalsWaitWhenALoginIsQueued() async {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net, net])
        let client = makeClient(transport)
        await client.startAutomaticEvents()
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
        let transport = MockTransport(script: [net, net, net, net])
        let client = makeClient(transport)
        await client.startAutomaticEvents()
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
        await client.startAutomaticEvents()
        await client.identify(userId: "user_42")
        await client.track("tap", properties: nil)
        let before = transport.recorded.count
        await client.flushAll()
        // The login is tried once per flush.
        XCTAssertEqual(transport.recorded.dropFirst(before).filter { $0.url.path == HogClient.identifyPath }.count, 1)
        XCTAssertFalse(batches(transport).isEmpty)
        XCTAssertTrue(batches(transport).allSatisfy { sessions($0).isEmpty })
        XCTAssertEqual(kept.map(\.isAccepted), [false])
    }

    func testSwitchingTheUserDirectlyStartsANewRecord() async {
        let client = makeClient(MockTransport())
        await client.identify(userId: "user_1")
        await client.startAutomaticEvents()
        await client.identify(userId: "user_2")
        XCTAssertEqual(kept.map(\.appUserId), ["user_1", "user_2"])
        XCTAssertEqual(kept.map(\.sessions), [1, 1])
    }

    /// An app may call `configure()` again in the middle of a session.
    func testAnotherClientInTheSameProcessGoesOnCounting() async {
        let first = makeClient(MockTransport())
        await first.startAutomaticEvents()
        clock.value += 20
        let second = makeClient(MockTransport())
        await second.startAutomaticEvents(replacing: first)
        clock.value += 5
        await second.wentToBackground(at: clock.value)
        XCTAssertEqual(kept.map(\.sessions), [1])
        XCTAssertEqual(kept.map(\.seconds), [25])
    }

    func testTheServerSwitchesTotalsOff() async {
        let transport = MockTransport(script: [.json(200, #"{"ok":true,"automaticOff":["rh_session"]}"#)])
        let client = makeClient(transport)
        await client.startAutomaticEvents()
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
            await client.startAutomaticEvents()
            await client.cameToForeground(at: clock.value)
            XCTAssertTrue(kept.isEmpty)
        }
    }
}
