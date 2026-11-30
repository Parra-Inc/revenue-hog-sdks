import XCTest
@testable import RevenueHog

final class EventsFeedbackAdServicesTests: XCTestCase {
    private var directory: URL!

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    private func requests(_ t: MockTransport, _ path: String) -> [RecordedRequest] {
        t.recorded.filter { $0.url.path == path }
    }

    // MARK: - Events

    func testTrackBuffersUntilFlushThenSendsOneBatch() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        await client.track("onboarding_step", properties: ["step": "welcome", "index": 0, "skipped": false])
        await client.track("paywall_viewed", properties: nil)
        XCTAssertTrue(requests(transport, "/api/sdk/v1/events").isEmpty)

        await client.flushAll()

        let sent = requests(transport, "/api/sdk/v1/events")
        XCTAssertEqual(sent.count, 1)
        let body = sent[0].json
        XCTAssertEqual(body["bundleId"] as? String, "com.example.app")
        XCTAssertEqual(body["platform"] as? String, "ios")
        XCTAssertEqual(sent[0].headers["Authorization"], "Bearer dt_test_123")
        let events = body["events"] as? [[String: Any]] ?? []
        XCTAssertEqual(events.map { $0["name"] as? String }, ["onboarding_step", "paywall_viewed"])
        let props = events[0]["properties"] as? [String: Any]
        XCTAssertEqual(props?["step"] as? String, "welcome")
        XCTAssertEqual(props?["index"] as? Int, 0)
        XCTAssertEqual(props?["skipped"] as? Bool, false)
        XCTAssertTrue((events[0]["appUserId"] as? String)?.hasPrefix("$anon_") == true)
        XCTAssertNotNil(events[0]["at"] as? Int)
    }

    func testTrackDropsInvalidNames() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        for bad in ["", "Signup", "1st", "rh_internal", "has-dash", String(repeating: "a", count: 49)] {
            await client.track(bad, properties: nil)
        }
        await client.flushAll()

        XCTAssertTrue(requests(transport, "/api/sdk/v1/events").isEmpty)
    }

    func testTwentyEventsSendAutomaticallyAndBatchesCapAtFifty() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        for _ in 0..<20 { await client.track("tap", properties: nil) }
        XCTAssertEqual(requests(transport, "/api/sdk/v1/events").count, 1)

        let store = MemoryStore()
        let t2 = MockTransport()
        let c2 = TestSupport.makeClient(transport: t2, store: store, queueDirectory: TestSupport.tempDirectory())
        // Pre-fill 120 buffered events (e.g. from a previous offline session).
        let storage = Storage(store: store, secure: MemoryStore())
        storage.eventBuffer = (0..<120).map {
            BufferedEvent(name: "tap", properties: nil, at: Int64($0), appUserId: "u")
        }
        await c2.flushAll()
        let sizes = requests(t2, "/api/sdk/v1/events").map { ($0.json["events"] as? [Any])?.count }
        XCTAssertEqual(sizes, [50, 50, 20])
    }

    /// The server merges the anonymous user at identify; events that land
    /// after it would make a new anonymous user nothing merges.
    func testIdentifySendsPreLoginEventsFirst() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        await client.track("onboarding_step", properties: ["step": "welcome"])
        await client.identify(userId: "user_42")

        let paths = transport.recorded.map(\.url.path)
        XCTAssertEqual(paths.firstIndex(of: "/api/sdk/v1/events"), 0)
        XCTAssertEqual(paths.firstIndex(of: "/api/sdk/v1/identify"), 1)
        let events = transport.recorded[0].json["events"] as? [[String: Any]] ?? []
        XCTAssertTrue((events.first?["appUserId"] as? String)?.hasPrefix("$anon_") == true)
    }

    func testIdentifyWaitsBehindAQueueThatWillNotDrain() async {
        let transport = MockTransport(script: [
            .networkError, .networkError, .networkError, // events: queued
            .networkError, // identify's flush: the queue stays
            .networkError, // the flush after re-attribution
        ])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        await client.track("tap", properties: nil)
        await client.identify(userId: "user_42")

        XCTAssertEqual(
            DiskQueue(directory: directory).load().map(\.path),
            ["/api/sdk/v1/events", "/api/sdk/v1/identify"]
        )
        XCTAssertTrue(requests(transport, "/api/sdk/v1/identify").isEmpty)
    }

    func testOfflineEventBatchIsQueuedAndReplayed() async {
        let transport = MockTransport(script: [.networkError, .networkError, .networkError])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        await client.track("tap", properties: nil)
        await client.flushEvents()
        XCTAssertEqual(DiskQueue(directory: directory).load().map(\.path), ["/api/sdk/v1/events"])

        await client.flushAll()
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
        XCTAssertEqual(requests(transport, "/api/sdk/v1/events").count, 4)
    }

    /// Offline long enough to fill the queue: a new batch is what gets
    /// dropped, and a purchase that needs room takes it from the batches.
    func testAnEventBacklogNeverCostsAPurchaseItsPlace() async throws {
        let queue = DiskQueue(directory: directory)
        let stale = try Payloads.encoder.encode(AttributePayload(
            appUserId: "u", bundleId: "com.example.app", originalTransactionId: "txn_0"
        ))
        queue.append(PendingRequest(path: "/api/sdk/v1/attribute", body: stale))
        for i in 1..<queue.maxCount {
            queue.append(PendingRequest(path: HogClient.eventsPath, body: Data("\(i)".utf8)))
        }
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net, net, net, net])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        await client.track("tap", properties: nil)
        await client.flushEvents()
        XCTAssertEqual(queue.load().count, queue.maxCount)
        XCTAssertEqual(queue.load().last?.body, Data("\(queue.maxCount - 1)".utf8))

        await client.attribute(originalTransactionId: "txn_1", productId: nil)
        let paths = queue.load().map(\.path)
        XCTAssertEqual(paths.count, queue.maxCount)
        XCTAssertEqual(paths.filter { $0 == "/api/sdk/v1/attribute" }.count, 2)
        XCTAssertEqual(paths.first, "/api/sdk/v1/attribute")
        XCTAssertEqual(paths.last, "/api/sdk/v1/attribute")
        XCTAssertEqual(queue.load()[1].body, Data("2".utf8))
    }

    func testEventTimerFlushes() async throws {
        let transport = MockTransport()
        let client = TestSupport.makeClient(
            transport: transport, queueDirectory: directory, eventFlushDelay: 0.05
        )
        await client.track("tap", properties: nil)
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(requests(transport, "/api/sdk/v1/events").count, 1)
    }

    // MARK: - Feedback

    func testFeedbackSendsFullPayloadAndReturnsId() async {
        let transport = MockTransport(script: [.json(200, #"{"ok":true,"id":"fb_1"}"#)])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)
        await client.identify(userId: "user_42")

        let result = await client.sendFeedback(
            kind: .bug, message: "  It crashed  ", rating: 2,
            data: ["screen": "settings"], metadata: ["build": 42]
        )

        // identify consumed the scripted answer, feedback got a plain 200.
        XCTAssertEqual(result, .sent(id: nil))
        let req = requests(transport, "/api/sdk/v1/feedback").first
        XCTAssertEqual(req?.headers["Authorization"], "Bearer dt_test_123")
        let body = req?.json ?? [:]
        XCTAssertEqual(body["kind"] as? String, "bug")
        XCTAssertEqual(body["message"] as? String, "It crashed")
        XCTAssertEqual(body["rating"] as? Int, 2)
        XCTAssertEqual(body["appUserId"] as? String, "user_42")
        XCTAssertEqual(body["bundleId"] as? String, "com.example.app")
        XCTAssertEqual(body["platform"] as? String, "ios")
        XCTAssertEqual((body["data"] as? [String: Any])?["screen"] as? String, "settings")
        let meta = body["metadata"] as? [String: Any]
        XCTAssertEqual(meta?["osVersion"] as? String, "17.0.0")
        XCTAssertEqual(meta?["appVersion"] as? String, "2.1.0")
        XCTAssertEqual(meta?["build"] as? Int, 42)
    }

    func testFeedbackParsesServerId() async {
        let transport = MockTransport(script: [.json(200, #"{"ok":true,"id":"fb_9"}"#)])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)
        let result = await client.sendFeedback(kind: .idea, message: "Dark mode", rating: nil, data: nil, metadata: nil)
        XCTAssertEqual(result, .sent(id: "fb_9"))
    }

    func testFeedbackValidationRejectsLocally() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        let empty = await client.sendFeedback(kind: .bug, message: "   ", rating: nil, data: nil, metadata: nil)
        let rating = await client.sendFeedback(kind: .bug, message: "x", rating: 6, data: nil, metadata: nil)
        let long = await client.sendFeedback(
            kind: .bug, message: String(repeating: "a", count: 5_001), rating: nil, data: nil, metadata: nil
        )

        XCTAssertEqual(empty, .rejected(reason: "message is required"))
        XCTAssertEqual(rating, .rejected(reason: "rating must be an integer from 1 to 5"))
        if case .rejected = long {} else { XCTFail("expected rejected") }
        XCTAssertTrue(transport.recorded.isEmpty)
    }

    func testOfflineFeedbackIsQueuedThenDelivered() async {
        let transport = MockTransport(script: [.networkError, .status(503), .networkError])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        let result = await client.sendFeedback(kind: .question, message: "How?", rating: nil, data: nil, metadata: nil)
        XCTAssertEqual(result, .queued)
        XCTAssertEqual(DiskQueue(directory: directory).load().map(\.path), ["/api/sdk/v1/feedback"])

        await client.flushAll()
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
        XCTAssertEqual(requests(transport, "/api/sdk/v1/feedback").count, 4)
    }

    func testFeedbackThatCannotBeSavedForLaterIsRejected() async throws {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)
        // The client has made its directory; the disk now refuses the write.
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: directory.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path) }
        try XCTSkipIf(FileManager.default.isWritableFile(atPath: directory.path), "root writes anyway")

        let result = await client.sendFeedback(kind: .bug, message: "broken", rating: nil, data: nil, metadata: nil)

        guard case .rejected = result else { return XCTFail("expected .rejected, got \(result)") }
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
    }

    func testFeedbackServerRejectionIsNotQueued() async {
        let transport = MockTransport(script: [.status(400)])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)
        let result = await client.sendFeedback(kind: .praise, message: "Love it", rating: 5, data: nil, metadata: nil)
        XCTAssertEqual(result, .rejected(reason: "HTTP 400"))
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
    }

    // MARK: - AdServices

    func testAdServicesTokenSentOncePerInstall() async {
        let store = MemoryStore()
        let secure = TestSupport.enrolledSecureStore()
        let transport = MockTransport()
        let client = TestSupport.makeClient(
            transport: transport, store: store, secureStore: secure, queueDirectory: directory,
            adServicesToken: { "tok_abc" }, storefront: { "USA" }
        )

        await client.start()
        await client.start()
        let again = TestSupport.makeClient(
            transport: transport, store: store, secureStore: secure, queueDirectory: directory,
            adServicesToken: { "tok_abc" }
        )
        await again.start()

        let sent = requests(transport, "/api/sdk/v1/adservices")
        XCTAssertEqual(sent.count, 1)
        let body = sent.first?.json ?? [:]
        XCTAssertEqual(body["token"] as? String, "tok_abc")
        XCTAssertEqual(body["bundleId"] as? String, "com.example.app")
        XCTAssertEqual(body["installId"] as? String, secure.get("rh_install_id"))
        XCTAssertEqual(body["environment"] as? String, "debug")
        XCTAssertEqual(body["appVersion"] as? String, "2.1.0")
        XCTAssertEqual(body["storefront"] as? String, "USA")
        XCTAssertEqual(sent.first?.headers["Authorization"], "Bearer dt_test_123")
    }

    func testAdServicesRetriesNextLaunchWhenNoToken() async {
        let store = MemoryStore()
        let transport = MockTransport()
        let first = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        await first.start()
        XCTAssertTrue(requests(transport, "/api/sdk/v1/adservices").isEmpty)

        let second = TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, adServicesToken: { "tok" }
        )
        await second.start()
        XCTAssertEqual(requests(transport, "/api/sdk/v1/adservices").count, 1)
    }

    func testAdServicesDisabledByOption() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(
            transport: transport, queueDirectory: directory,
            options: Options(
                baseURL: URL(string: "https://example.test")!, logLevel: .silent,
                enableAdServicesAttribution: false
            ),
            adServicesToken: { "tok" }
        )
        await client.start()
        XCTAssertTrue(requests(transport, "/api/sdk/v1/adservices").isEmpty)
    }

    func testOfflineAdServicesIsQueuedAndFlagSetOnlyAfterDelivery() async {
        let store = MemoryStore()
        let transport = MockTransport(script: [
            .status(200), // open
            .networkError, .networkError, .networkError,
        ])
        let client = TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, adServicesToken: { "tok" }
        )
        await client.start()
        XCTAssertEqual(DiskQueue(directory: directory).load().map(\.path), ["/api/sdk/v1/adservices"])
        XCTAssertNil(store.get("rh_adservices_sent"))

        // A second launch while it is still queued does not enqueue a duplicate.
        await client.sendAdServicesTokenIfNeeded()
        XCTAssertEqual(DiskQueue(directory: directory).load().count, 1)

        await client.flushAll()
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
        XCTAssertEqual(store.get("rh_adservices_sent"), "1")
    }

    func testAdServicesDroppedFromQueueIsCapturedAgain() async {
        let store = MemoryStore()
        let transport = MockTransport(script: [.networkError, .networkError, .networkError])
        let client = TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, adServicesToken: { "tok" }
        )
        await client.sendAdServicesTokenIfNeeded()
        // The queue loses it (eviction, storage wipe): the flag was never set.
        DiskQueue(directory: directory).clear()
        XCTAssertNil(store.get("rh_adservices_sent"))

        await client.sendAdServicesTokenIfNeeded()
        XCTAssertEqual(store.get("rh_adservices_sent"), "1")
        XCTAssertEqual(requests(transport, "/api/sdk/v1/adservices").count, 4)
    }

    /// Queued while the option was on, then the app turned it off: the token
    /// is not sent, and nothing records it as sent.
    func testAQueuedTokenIsDroppedOnceAdServicesIsOff() async {
        let store = MemoryStore()
        let net = MockTransport.Response.networkError
        let offline = MockTransport(script: [net, net, net])
        let before = TestSupport.makeClient(
            transport: offline, store: store, queueDirectory: directory, adServicesToken: { "tok" }
        )
        await before.sendAdServicesTokenIfNeeded()
        XCTAssertEqual(DiskQueue(directory: directory).load().map(\.path), [HogClient.adServicesPath])

        let transport = MockTransport()
        let after = TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory,
            options: Options(
                baseURL: URL(string: "https://example.test")!, logLevel: .silent,
                enableAdServicesAttribution: false
            ),
            adServicesToken: { "tok" }
        )
        await after.flushAll()

        XCTAssertTrue(requests(transport, HogClient.adServicesPath).isEmpty)
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
        XCTAssertNil(store.get("rh_adservices_sent"))
    }

    func testAdServicesPermanentRejectionSetsFlag() async {
        let store = MemoryStore()
        let transport = MockTransport(script: [.status(400)])
        let client = TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, adServicesToken: { "tok" }
        )
        await client.sendAdServicesTokenIfNeeded()
        XCTAssertEqual(store.get("rh_adservices_sent"), "1")
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
    }

    // MARK: - reset keeps pending work

    func testResetKeepsQueuedRequestsAndBufferedEventsUnderTheirOriginalUser() async {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [
            .status(200), // identify
            net, net, net, // feedback
            net, net, net, // adservices
        ])
        let client = TestSupport.makeClient(
            transport: transport, queueDirectory: directory, adServicesToken: { "tok" }
        )
        await client.identify(userId: "user_old")
        _ = await client.sendFeedback(kind: .bug, message: "broken", rating: nil, data: nil, metadata: nil)
        await client.sendAdServicesTokenIfNeeded()
        await client.track("tap", properties: nil)

        await client.reset()
        XCTAssertEqual(
            DiskQueue(directory: directory).load().map(\.path),
            ["/api/sdk/v1/feedback", "/api/sdk/v1/adservices"]
        )

        await client.flushAll()
        XCTAssertEqual(requests(transport, "/api/sdk/v1/feedback").last?.json["appUserId"] as? String, "user_old")
        XCTAssertEqual(requests(transport, "/api/sdk/v1/adservices").count, 4)
        let events = requests(transport, "/api/sdk/v1/events").first?.json["events"] as? [[String: Any]]
        XCTAssertEqual(events?.first?["appUserId"] as? String, "user_old")
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
        let newId = await client.appUserId
        XCTAssertTrue(newId.hasPrefix("$anon_"))
    }

    func testPropertyValueRoundTrips() throws {
        let values: [String: PropertyValue] = ["s": "a", "i": 3, "d": 1.5, "b": true]
        let data = try JSONEncoder().encode(values)
        XCTAssertEqual(try JSONDecoder().decode([String: PropertyValue].self, from: data), values)
    }
}
