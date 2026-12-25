import XCTest
@testable import RevenueHog

final class AutomaticGateTests: XCTestCase {
    private func gate(
        _ options: Options = Options(), supported: Bool = true, switchedOn: Bool = true, off: [String] = []
    ) -> AutomaticGate {
        AutomaticGate(options: options, supported: supported, switchedOn: switchedOn, off: off)
    }

    /// Every name in docs/automatic-events.md that is on by default.
    private let all: Set<String> = [
        "rh_review_prompt_shown", "rh_review_prompt_closed", "rh_review_prompt_not_shown", "rh_review_page_opened",
        "rh_session", "rh_permission_answered", "rh_purchase_started", "rh_purchase_cancelled", "rh_purchase_failed",
        "rh_restore_finished", "rh_manage_subscription_opened", "rh_shared", "rh_screenshot_taken",
        "rh_notification_opened", "rh_opened_from_link", "rh_sign_in_finished", "rh_settings_opened",
        "rh_app_store_page_opened", "rh_outside_link_opened", "rh_app_reinstalled", "rh_widgets",
    ]
    /// And the ones an app has to ask for.
    private let onRequest: Set<String> = [
        "rh_screens", "rh_launch_time", "rh_app_crashed", "rh_app_hung", "rh_app_out_of_memory", "rh_content_copied",
    ]

    func testAllButFourGroupsAreOnByDefault() {
        XCTAssertEqual(gate().names, all)
        XCTAssertEqual(
            AutomaticEvent.standard.symmetricDifference(AutomaticEvent.allCases),
            [.screens, .launchTime, .stability, .copies]
        )
        XCTAssertTrue(Options().enableMethodWrapping)
        XCTAssertEqual(Options().ownPages, [])
    }

    func testTheOthersAreOnWhenAnAppAsksForThem() {
        let more = Options(automaticEvents: AutomaticEvent.standard.union([.screens, .copies]))
        XCTAssertEqual(gate(more).names, all.union(["rh_screens", "rh_content_copied"]))
        XCTAssertEqual(gate(Options(automaticEvents: Set(AutomaticEvent.allCases))).names, all.union(onRequest))
    }

    /// They travel in the daily totals.
    func testThePartsOfTheTotalsNeedTheTotals() {
        let parts: Set<AutomaticEvent> = [.widgets, .screens, .launchTime]
        XCTAssertEqual(gate(Options(automaticEvents: parts)).names, [])
        let options = Options(automaticEvents: parts.union([.sessions]))
        XCTAssertEqual(gate(options).names, ["rh_session", "rh_widgets", "rh_screens", "rh_launch_time"])
        XCTAssertEqual(gate(options, off: ["rh_session"]).names, [])
        XCTAssertEqual(gate(options, off: ["rh_widgets", "rh_launch_time"]).names, ["rh_session", "rh_screens"])
    }

    func testEachSwitchCanSayNo() {
        XCTAssertEqual(gate(supported: false).names, [])
        XCTAssertEqual(gate(switchedOn: false).names, [])
        XCTAssertEqual(gate(Options(enableAutomaticEvents: false)).names, [])
        XCTAssertEqual(gate(off: ["*"]).names, [])
        XCTAssertEqual(gate(Options(automaticEvents: [.screenshots, .sessions])).names, ["rh_screenshot_taken", "rh_session"])
        XCTAssertEqual(gate(off: ["rh_shared", "rh_unheard_of"]).names, all.subtracting(["rh_shared"]))
    }

    /// The options decide what there is, so the run time switch cannot bring
    /// back what they leave off.
    func testTheRunTimeSwitchDoesNotOverruleTheOptions() {
        var gate = gate(Options(enableAutomaticEvents: false), switchedOn: false)
        gate.switchedOn = true
        XCTAssertEqual(gate.names, [])
    }

    func testTheCaptureHearsNothingOfSessionsAndPurchases() {
        XCTAssertEqual(gate(Options(automaticEvents: [.sessions, .purchases])).captured, [])
        XCTAssertEqual(gate().captured, all.subtracting([
            "rh_session", "rh_purchase_started", "rh_purchase_cancelled", "rh_purchase_failed", "rh_restore_finished",
        ]))
    }
}

final class AutomaticLimitsTests: XCTestCase {
    private let noon = TestSupport.date("2026-12-24T12:00:00Z")

    func testFiftyOfOneNamePerDay() {
        var limits = AutomaticLimits()
        let admitted = (0..<60).filter { limits.admit("rh_shared", at: noon.addingTimeInterval(Double($0))) }
        XCTAssertEqual(admitted.count, 50)
        // Another name has a count of its own, and so has the next UTC day.
        XCTAssertTrue(limits.admit("rh_screenshot_taken", at: noon))
        XCTAssertFalse(limits.admit("rh_shared", at: TestSupport.date("2026-12-24T23:59:59Z")))
        XCTAssertTrue(limits.admit("rh_shared", at: TestSupport.date("2026-12-25T00:00:00Z")))
    }

    /// Counts from a damaged file neither crash nor lift the limit.
    func testDamagedCountsStillLimit() throws {
        for count in ["-9223372036854775808", "9223372036854775807"] {
            let json = #"{"day":"2026-12-24","counts":{"rh_shared":\#(count)},"lastVisit":{}}"#
            var limits = try JSONDecoder().decode(AutomaticLimits.self, from: Data(json.utf8))
            let admitted = (0..<200).filter { _ in limits.admit("rh_shared", at: noon) }
            XCTAssertLessThanOrEqual(admitted.count, 50, count)
        }
    }

    /// The last visit is in the future once the clock was set back.
    func testAClockThatWasSetBackDoesNotSwallowVisits() {
        var limits = AutomaticLimits()
        XCTAssertTrue(limits.admit("rh_review_page_opened", at: noon))
        XCTAssertTrue(limits.admit("rh_review_page_opened", at: noon.addingTimeInterval(-3_600)))
    }

    /// What went wrong yesterday is told today, one by one and in any order.
    func testWhatIsToldLateCountsForToday() {
        var limits = AutomaticLimits()
        let tomorrow = noon.addingTimeInterval(86_400)
        for _ in 0..<49 { XCTAssertTrue(limits.admit("rh_app_hung", at: tomorrow, now: tomorrow)) }
        XCTAssertTrue(limits.admit("rh_app_hung", at: noon, now: tomorrow))
        XCTAssertFalse(limits.admit("rh_app_hung", at: noon, now: tomorrow))
        XCTAssertFalse(limits.admit("rh_app_hung", at: tomorrow, now: tomorrow))
    }

    func testAPageOpenedTwiceAtOnceCountsOnce() {
        for name in [
            "rh_manage_subscription_opened", "rh_review_page_opened", "rh_settings_opened",
            "rh_app_store_page_opened", "rh_notification_opened", "rh_opened_from_link",
        ] {
            var limits = AutomaticLimits()
            XCTAssertTrue(limits.admit(name, at: noon))
            XCTAssertFalse(limits.admit(name, at: noon.addingTimeInterval(0.2)))
            XCTAssertFalse(limits.admit(name, at: noon.addingTimeInterval(4.9)))
            XCTAssertTrue(limits.admit(name, at: noon.addingTimeInterval(5)))
        }
        var limits = AutomaticLimits()
        XCTAssertTrue(limits.admit("rh_manage_subscription_opened", at: noon))
        XCTAssertTrue(limits.admit("rh_review_page_opened", at: noon))
        // Only these can be the same one twice.
        for name in ["rh_shared", "rh_outside_link_opened", "rh_sign_in_finished"] {
            XCTAssertTrue(limits.admit(name, at: noon))
            XCTAssertTrue(limits.admit(name, at: noon))
        }
    }
}

final class AutomaticEventsTests: XCTestCase {
    private var directory: URL!
    private var store = MemoryStore()
    private var capture = FakeCapture()
    private let clock = Clock(TestSupport.date("2026-12-24T10:00:00Z"))

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
        store = MemoryStore()
        capture = FakeCapture()
        clock.value = TestSupport.date("2026-12-24T10:00:00Z")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    private func makeClient(_ transport: Transport, options: Options? = nil) -> HogClient {
        let clock = clock
        return TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, now: { clock.value },
            options: options ?? Options(baseURL: URL(string: "https://example.test")!, logLevel: .silent),
            storeEnvironmentSource: { "Xcode" }, isForeground: { false },
            capture: capture, recordsAutomaticEvents: true
        )
    }

    private var storage: Storage { Storage(store: store, secure: MemoryStore()) }
    private var waiting: [String] { storage.eventBuffer.map(\.name) }

    private func names(_ request: RecordedRequest) -> [String] {
        (request.json["events"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String }
    }

    private func events(_ transport: MockTransport) -> [[String: Any]] {
        transport.recorded.filter { $0.url.path == HogClient.eventsPath }
            .flatMap { $0.json["events"] as? [[String: Any]] ?? [] }
    }

    // MARK: - From the system to the server

    func testWhatTheSystemTellsGoesOutWithTheNextBatch() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.identify(userId: "user_42")
        capture.happens("rh_review_prompt_closed", ["seconds": 4.6], at: clock.value)
        capture.happens("rh_shared", ["completed": true, "to": "copy"], at: clock.value + 1)
        capture.happens("rh_screenshot_taken", at: clock.value + 2)
        await client.mailbox.settle()
        await client.flushEvents()

        let sent = events(transport)
        XCTAssertEqual(sent.map { $0["name"] as? String }, ["rh_review_prompt_closed", "rh_shared", "rh_screenshot_taken"])
        XCTAssertEqual(sent.map { $0["appUserId"] as? String }, ["user_42", "user_42", "user_42"])
        XCTAssertEqual(sent.map { $0["at"] as? Int }, [1_798_106_400_000, 1_798_106_401_000, 1_798_106_402_000])
        XCTAssertEqual((sent[0]["properties"] as? [String: Any])?["seconds"] as? Double, 4.6)
        let shared = sent[1]["properties"] as? [String: Any]
        XCTAssertEqual(shared?["completed"] as? Bool, true)
        XCTAssertEqual(shared?["to"] as? String, "copy")
        XCTAssertNil(sent[2]["properties"])
    }

    /// A boolean must not turn into a number on the way, or the other way
    /// around.
    func testCapturedValuesKeepTheirType() {
        XCTAssertEqual(PropertyValue(captured: true), .bool(true))
        XCTAssertEqual(PropertyValue(captured: 1.0), .double(1))
        XCTAssertEqual(PropertyValue(captured: 0.0), .double(0))
        XCTAssertEqual(PropertyValue(captured: "copy"), .string("copy"))
        XCTAssertNil(PropertyValue(captured: [1]))
    }

    func testTwentyOfThemSendABatch() async throws {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        for _ in 0..<20 { capture.happens("rh_screenshot_taken", at: clock.value) }
        await client.mailbox.settle()
        for _ in 0..<100 where events(transport).isEmpty { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(events(transport).count, 20)
    }

    func testOnlyWhatTheOptionsAskForIsWatched() async {
        let some = makeClient(MockTransport(), options: Options(
            logLevel: .silent, automaticEvents: [.screenshots, .sessions], enableMethodWrapping: false
        ))
        await some.startAutomaticEvents().value
        XCTAssertEqual(capture.names, ["rh_screenshot_taken"])
        XCTAssertEqual(capture.methodWrapping, false)

        let none = makeClient(MockTransport(), options: Options(logLevel: .silent, enableAutomaticEvents: false))
        await none.startAutomaticEvents().value
        XCTAssertNil(capture.names)
        await none.purchaseStarted("pro", at: clock.value, from: .app)
        await none.recordAutomatic("rh_manage_subscription_opened", at: clock.value)
        XCTAssertEqual(waiting, [])
    }

    func testTheDailyLimitHoldsAcrossLaunches() async {
        let first = makeClient(MockTransport())
        for _ in 0..<50 { await first.recordAutomatic("rh_screenshot_taken", at: clock.value) }
        await first.flushEvents()
        XCTAssertEqual(waiting, [])
        let second = makeClient(MockTransport())
        await second.recordAutomatic("rh_screenshot_taken", at: clock.value)
        await second.recordAutomatic("rh_shared", at: clock.value)
        XCTAssertEqual(waiting, ["rh_shared"])
        // `track` has no such limit.
        for _ in 0..<5 { await second.track("tap", properties: nil) }
        XCTAssertEqual(waiting.count, 6)
    }

    func testPermissionStatusesAreKeptForTheNextLaunch() async {
        let first = makeClient(MockTransport())
        await first.startAutomaticEvents().value
        XCTAssertEqual(capture.statuses, [:])
        capture.finds(["push": "not_asked"])
        await first.mailbox.settle()

        let second = makeClient(MockTransport())
        await second.startAutomaticEvents().value
        XCTAssertEqual(capture.statuses, ["push": "not_asked"])
    }

    /// `configure()` was called again.
    func testAClientThatWasReplacedLetsGoOfTheSystem() async {
        let first = makeClient(MockTransport())
        await first.startAutomaticEvents().value
        let second = makeClient(MockTransport(), options: Options(logLevel: .silent, automaticEvents: [.sharing]))
        await second.startAutomaticEvents(replacing: first).value
        XCTAssertEqual(capture.names, ["rh_shared"])
        // A stop in between would lose the link that opened the app.
        XCTAssertEqual(capture.stops, 0)
        // Whatever the first one still hears, the system belongs to the second.
        await first.noteAutomaticOff(in: Data(#"{"automaticOff":["rh_shared"]}"#.utf8))
        XCTAssertEqual(capture.names, ["rh_shared"])
    }

    /// The new options can leave everything out, and a test switches the whole
    /// SDK off.
    func testTheLastOneToLetGoStopsTheCapture() async {
        let first = makeClient(MockTransport())
        await first.startAutomaticEvents().value
        let second = makeClient(MockTransport(), options: Options(logLevel: .silent, enableAutomaticEvents: false))
        await second.startAutomaticEvents(replacing: first).value
        XCTAssertNil(capture.names)

        let third = makeClient(MockTransport())
        await third.startAutomaticEvents(replacing: second).value
        XCTAssertNotNil(capture.names)
        await third.retire()
        XCTAssertNil(capture.names)
    }

    /// The link that starts the app arrives while `configure()` still runs.
    @MainActor
    func testTheCaptureLooksBeforeAnybodyListens() async {
        let client = makeClient(MockTransport(), options: Options(
            logLevel: .silent, automaticEvents: [.links, .sessions, .launchTime], enableMethodWrapping: false,
            ownPages: ["example.com/terms"]
        ))
        client.prepareCapture()
        XCTAssertEqual(capture.preparedNames, ["rh_opened_from_link", "rh_launch_time"])
        XCTAssertEqual(capture.methodWrapping, false)
        XCTAssertNil(capture.names)
        await client.startAutomaticEvents().value
        XCTAssertEqual(capture.names, ["rh_opened_from_link", "rh_launch_time"])
        XCTAssertEqual(capture.ownPages, ["example.com/terms"])
    }

    /// It knows what the server and the person said at an earlier launch.
    @MainActor
    func testNothingIsPreparedForWhatIsOff() {
        storage.automaticOff = ["rh_opened_from_link"]
        makeClient(MockTransport(), options: Options(logLevel: .silent, automaticEvents: [.links])).prepareCapture()
        XCTAssertNil(capture.preparedNames)
        storage.automaticOff = []
        storage.automaticEventsEnabled = false
        makeClient(MockTransport()).prepareCapture()
        XCTAssertNil(capture.preparedNames)
    }

    /// Only the main thread sees the first scene come.
    func testNothingIsPreparedOffTheMainThread() async {
        await Task.detached { [self] in makeClient(MockTransport()).prepareCapture() }.value
        XCTAssertNil(capture.preparedNames)
    }

    /// A crash of yesterday, told by today's launch.
    func testSomethingFromYesterdayKeepsItsTime() async {
        let client = makeClient(MockTransport(), options: Options(logLevel: .silent, automaticEvents: [.stability]))
        await client.startAutomaticEvents().value
        let yesterday = clock.value - 86_400
        capture.happens("rh_app_hung", ["version": "2.1.0", "seconds": 3.2], at: yesterday)
        await client.mailbox.settle()
        XCTAssertEqual(storage.eventBuffer.map(\.at), [Int64(yesterday.timeIntervalSince1970 * 1000)])
        XCTAssertEqual(storage.eventBuffer.first?.properties, ["version": .string("2.1.0"), "seconds": .double(3.2)])
    }

    // MARK: - The app's switch

    func testSwitchingOffForgetsWhatWasNotSent() async throws {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net])
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.cameToForeground(at: clock.value)
        capture.finds(["push": "allowed"])
        await client.track("queued", properties: nil)
        capture.happens("rh_shared", ["completed": false], at: clock.value)
        await client.mailbox.settle()
        await client.flushEvents()
        await client.track("buffered", properties: nil)
        capture.happens("rh_screenshot_taken", at: clock.value)
        await client.purchaseStarted("pro", at: clock.value, from: .app)
        await client.mailbox.settle()
        XCTAssertEqual(storage.sessionRecords.count, 1)

        storage.automaticEventsEnabled = false
        await client.switchAutomaticEvents(on: false)

        XCTAssertEqual(waiting, ["buffered"])
        let queued = try DiskQueue(directory: directory).load().map {
            try JSONDecoder().decode(EventBatchPayload.self, from: $0.body)
        }
        XCTAssertEqual(queued.map { $0.events.map(\.name) }, [["queued"]])
        XCTAssertEqual(storage.sessionRecords, [])
        XCTAssertEqual(storage.permissionStatuses, [:])
        XCTAssertNil(capture.names)

        // Nothing is recorded from here on, but `track` still is.
        await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
        await client.purchaseEnded(.cancelled, product: nil, at: clock.value, from: .app)
        await client.cameToForeground(at: clock.value + 100)
        await client.track("still_here", properties: nil)
        XCTAssertEqual(waiting, ["buffered", "still_here"])
        XCTAssertEqual(storage.sessionRecords, [])
    }

    /// A batch with nothing but automatic events leaves no empty one behind.
    func testABatchOfAutomaticEventsLeavesTheQueue() async {
        let net = MockTransport.Response.networkError
        let client = makeClient(MockTransport(script: [net, net, net]))
        await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
        await client.flushEvents()
        XCTAssertEqual(DiskQueue(directory: directory).load().count, 1)
        await client.switchAutomaticEvents(on: false)
        XCTAssertEqual(DiskQueue(directory: directory).load().count, 0)
    }

    func testTheSwitchIsRememberedAndCanBeSetFirst() async {
        storage.automaticEventsEnabled = false
        let client = makeClient(MockTransport())
        await client.startAutomaticEvents().value
        XCTAssertNil(capture.names)
        await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
        XCTAssertEqual(waiting, [])

        storage.automaticEventsEnabled = true
        await client.switchAutomaticEvents(on: true)
        XCTAssertNotNil(capture.names)
        await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
        XCTAssertEqual(waiting, ["rh_screenshot_taken"])
    }

    /// Somebody agrees on the second screen. The session they are in counts.
    func testSwitchingOnInTheMiddleOfASessionCountsIt() async {
        storage.automaticEventsEnabled = false
        let client = makeClient(MockTransport())
        await client.startAutomaticEvents().value
        await client.cameToForeground(at: clock.value)
        XCTAssertEqual(storage.sessionRecords, [])
        clock.value += 30
        await client.switchAutomaticEvents(on: true)
        clock.value += 10
        await client.wentToBackground(at: clock.value)
        XCTAssertEqual(storage.sessionRecords.map(\.sessions), [1])
        XCTAssertEqual(storage.sessionRecords.map(\.cold), [1])
        XCTAssertEqual(storage.sessionRecords.map(\.seconds), [10])
    }

    /// Consent is withdrawn while a batch that will fail is under way.
    func testABatchUnderWayDoesNotBringForgottenEventsBack() async throws {
        let transport = HookTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.track("tap", properties: nil)
        await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
        transport.onPost = { [weak client] _ in
            await client?.switchAutomaticEvents(on: false)
            throw URLError(.notConnectedToInternet)
        }
        await client.flushEvents()
        let queued = try DiskQueue(directory: directory).load().map {
            try JSONDecoder().decode(EventBatchPayload.self, from: $0.body)
        }
        XCTAssertEqual(queued.map { $0.events.map(\.name) }, [["tap"]])
        XCTAssertEqual(waiting, [])
    }

    /// The first attempt has left already. The next one goes without what was
    /// taken back, also when somebody has agreed again by then.
    func testANoReachesARequestThatWaitsForItsNextAttempt() async {
        for agreesAgain in [false, true] {
            store = MemoryStore()
            let transport = HookTransport()
            let client = makeClient(transport)
            await client.startAutomaticEvents().value
            await client.cameToForeground(at: clock.value)
            await client.track("tap", properties: nil)
            await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
            transport.onPost = { [unowned transport, weak client] _ in
                guard transport.recorded.count == 1 else { return }
                await client?.switchAutomaticEvents(on: false)
                if agreesAgain { await client?.switchAutomaticEvents(on: true) }
                throw HookTransport.Status(code: 503)
            }
            await client.flushEvents()

            XCTAssertEqual(transport.recorded.map(names), [["tap", "rh_screenshot_taken"], ["tap"]])
            XCTAssertEqual(waiting, [])
            let keys = transport.recorded.map { ($0.json["sessions"] as? [[String: Any]])?.map { $0["key"] as? String } }
            XCTAssertEqual(keys.first??.count, 1)
            if agreesAgain {
                XCTAssertEqual(keys.last??.count, 1)
                XCTAssertNotEqual(keys.first, keys.last, "a new record from here on")
                XCTAssertEqual(storage.sessionRecords.map(\.isAccepted), [true])
            } else {
                XCTAssertNil(keys.last ?? nil)
                XCTAssertEqual(storage.sessionRecords, [])
            }
        }
    }

    func testANoDuringTheLastAttemptReachesWhatIsQueued() async {
        for agreesAgain in [false, true] {
            store = MemoryStore()
            let transport = HookTransport()
            let client = makeClient(transport)
            await client.track("tap", properties: nil)
            await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
            transport.onPost = { [unowned transport, weak client] _ in
                guard transport.recorded.count <= 3 else { return }
                if transport.recorded.count == 3 {
                    await client?.switchAutomaticEvents(on: false)
                    if agreesAgain { await client?.switchAutomaticEvents(on: true) }
                }
                throw HookTransport.Status(code: 503)
            }
            await client.flushEvents()
            await client.flush()
            let both = ["tap", "rh_screenshot_taken"]
            XCTAssertEqual(transport.recorded.map(names), [both, both, both, ["tap"]])
        }
    }

    func testNothingIsLeftOfARequestThatIsWaiting() async {
        let transport = HookTransport()
        let client = makeClient(transport)
        await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
        transport.onPost = { [weak client] _ in
            await client?.switchAutomaticEvents(on: false)
            throw HookTransport.Status(code: 503)
        }
        await client.flushEvents()
        XCTAssertEqual(transport.recorded.map(names), [["rh_screenshot_taken"]])
        XCTAssertEqual(DiskQueue(directory: directory).load(), [])
        XCTAssertEqual(waiting, [])
    }

    /// The server has the totals that went out, and not the ones since.
    func testTotalsFromAfterANoAreNotTakenForSent() async {
        let transport = HookTransport()
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.cameToForeground(at: clock.value)
        await client.track("tap", properties: nil)
        transport.onPost = { [weak client] _ in
            await client?.switchAutomaticEvents(on: false)
            await client?.switchAutomaticEvents(on: true)
        }
        await client.flushEvents()
        XCTAssertEqual(storage.sessionRecords.map(\.isAccepted), [false])
    }

    /// The same for a batch from the queue, which waits for a new token here.
    func testANoReachesABatchFromTheQueueThatIsWaiting() async {
        for agreesAgain in [false, true] {
            store = MemoryStore()
            let transport = HookTransport()
            let client = makeClient(transport)
            transport.onPost = { _ in throw URLError(.notConnectedToInternet) }
            await client.track("tap", properties: nil)
            await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
            await client.flushEvents()
            XCTAssertEqual(DiskQueue(directory: directory).load().count, 1)

            let before = transport.recorded.count
            transport.onPost = { [unowned transport, weak client] _ in
                guard transport.recorded.count == before + 1 else { return }
                await client?.switchAutomaticEvents(on: false)
                if agreesAgain { await client?.switchAutomaticEvents(on: true) }
                throw HookTransport.Status(code: 401)
            }
            await client.flush()
            let sent = transport.recorded.dropFirst(before).filter { $0.url.path == HogClient.eventsPath }
            XCTAssertEqual(sent.map(names), [["tap", "rh_screenshot_taken"], ["tap"]])
            XCTAssertEqual(DiskQueue(directory: directory).load(), [])
        }
    }

    // MARK: - The server's switch

    func testTheServerSwitchesOneEventOff() async {
        let transport = MockTransport(script: [
            .json(200, #"{"ok":true,"stored":1,"automaticOff":["rh_shared","rh_not_known_here"]}"#),
        ])
        let client = makeClient(transport)
        await client.startAutomaticEvents().value
        await client.track("tap", properties: nil)
        await client.flushEvents()

        XCTAssertEqual(capture.names?.contains("rh_shared"), false)
        XCTAssertEqual(capture.names?.contains("rh_screenshot_taken"), true)
        await client.recordAutomatic("rh_shared", at: clock.value)
        await client.recordAutomatic("rh_screenshot_taken", at: clock.value)
        XCTAssertEqual(waiting, ["rh_screenshot_taken"])

        // The next launch knows it before it has asked the server.
        let next = makeClient(MockTransport())
        await next.startAutomaticEvents().value
        XCTAssertEqual(capture.names?.contains("rh_shared"), false)
    }

    func testAnAnswerWithoutAListChangesNothingAndAnEmptyOneSwitchesOn() async {
        let client = makeClient(MockTransport())
        await client.startAutomaticEvents().value
        await client.noteAutomaticOff(in: Data(#"{"automaticOff":["*"]}"#.utf8))
        XCTAssertNil(capture.names)
        for answer in ["", "{}", #"{"ok":true}"#, #"{"automaticOff":null}"#, #"{"automaticOff":"rh_shared"}"#, "[]"] {
            await client.noteAutomaticOff(in: Data(answer.utf8))
            XCTAssertEqual(storage.automaticOff, ["*"], answer)
        }
        // Something in the list that is no name spoils nothing.
        await client.noteAutomaticOff(in: Data(#"{"automaticOff":["rh_shared",7]}"#.utf8))
        XCTAssertEqual(storage.automaticOff, ["rh_shared"])
        await client.noteAutomaticOff(in: Data(#"{"automaticOff":[]}"#.utf8))
        XCTAssertEqual(storage.automaticOff, [])
        XCTAssertEqual(capture.names?.contains("rh_shared"), true)
    }

    func testTheOpenPingCarriesTheListToo() async {
        let transport = MockTransport(script: [.json(200, #"{"ok":true,"automaticOff":["rh_screenshot_taken"]}"#)])
        let client = makeClient(transport)
        await client.sendDailyOpen()
        XCTAssertEqual(storage.automaticOff, ["rh_screenshot_taken"])
    }

    func testABatchFromTheQueueCarriesTheListToo() async {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net, .json(200, #"{"automaticOff":["rh_shared"]}"#)])
        let client = makeClient(transport)
        await client.track("tap", properties: nil)
        await client.flushEvents()
        await client.flush()
        XCTAssertEqual(storage.automaticOff, ["rh_shared"])
        XCTAssertEqual(DiskQueue(directory: directory).load().count, 0)
    }

    /// No other endpoint has a say, and neither has an error.
    func testOnlyTheTwoAnswersCount() async {
        let list = #"{"automaticOff":["*"]}"#
        let transport = MockTransport(script: [.json(200, list), .json(400, list)])
        let client = makeClient(transport)
        await client.setAttributes(["a": "b"])
        await client.track("tap", properties: nil)
        await client.flushEvents()
        XCTAssertEqual(storage.automaticOff, [])
    }

    /// An app update can leave a group out that the last version recorded.
    func testTheOptionsOfThisLaunchDecideWhatStillGoesOut() async {
        storage.eventBuffer = ["tap", "rh_shared", "rh_screenshot_taken"].map {
            BufferedEvent(name: $0, properties: nil, at: 1, appUserId: "u")
        }
        let transport = MockTransport()
        let client = makeClient(transport, options: Options(
            baseURL: URL(string: "https://example.test")!, logLevel: .silent, automaticEvents: [.sharing]
        ))
        await client.start()
        XCTAssertEqual(events(transport).map { $0["name"] as? String }, ["tap", "rh_shared"])
    }
}
