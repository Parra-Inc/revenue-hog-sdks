import XCTest
@testable import RevenueHog

/// How events get from the buffer to the server: with an id, in one piece,
/// and never lost on the way.
final class EventBatchTests: XCTestCase {
    private var directory: URL!
    private var store = MemoryStore()

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
        store = MemoryStore()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    private var storage: Storage { Storage(store: store, secure: MemoryStore()) }

    private func events(_ request: RecordedRequest?) -> [[String: Any]] {
        request?.json["events"] as? [[String: Any]] ?? []
    }

    func testEveryEventHasAnIdOfItsOwn() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        for _ in 0..<10 { await client.track("tap", properties: nil) }
        await client.flushEvents()
        let ids = events(transport.recorded.first).compactMap { $0["id"] as? String }
        XCTAssertEqual(Set(ids).count, 10)
        XCTAssertTrue(ids.allSatisfy { $0.range(of: "^[A-Za-z0-9-]{1,64}$", options: .regularExpression) != nil })
    }

    /// The id is what lets the server ignore the second copy.
    func testAReplayedBatchKeepsItsIds() async {
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net])
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        await client.track("tap", properties: nil)
        await client.flushEvents()
        await client.flush()
        let ids = transport.recorded.map { events($0).first?["id"] as? String }
        XCTAssertEqual(ids.count, 4)
        XCTAssertNotNil(ids[0])
        XCTAssertEqual(Set(ids).count, 1)
    }

    func testEventsFromAnOlderVersionGetAnId() async {
        store.set(#"[{"name":"tap","at":5,"appUserId":"u"},{"name":"tap","at":6,"appUserId":"u"}]"#, forKey: "rh_event_buffer")
        let transport = HookTransport()
        let seen = MemoryStore()
        let storage = storage
        transport.onPost = { _ in
            // On disk too, before the batch leaves.
            seen.set(storage.eventBuffer.compactMap(\.id).joined(separator: " "), forKey: "ids")
        }
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        await client.flushEvents()
        let ids = events(transport.recorded.first).compactMap { $0["id"] as? String }
        XCTAssertEqual(Set(ids).count, 2)
        XCTAssertEqual(seen.get("ids"), ids.joined(separator: " "))
    }

    func testABatchSaysWhichStoreTheAppCameFrom() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, storeEnvironmentSource: { "Sandbox" }
        )
        await client.start()
        await client.track("tap", properties: nil)
        await client.flushEvents()
        let batch = transport.recorded.last { $0.url.path == HogClient.eventsPath }
        XCTAssertEqual(batch?.json["environment"] as? String, "Sandbox")
    }

    func testAnUnknownStoreIsLeftOut() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        await client.track("tap", properties: nil)
        await client.flushEvents()
        XCTAssertEqual(Set(transport.recorded[0].json.keys), ["bundleId", "platform", "events"])
    }

    /// The app can be killed while a batch is on its way.
    func testAnEventStaysOnDiskUntilItHasArrived() async {
        let transport = HookTransport()
        let seen = MemoryStore()
        let storage = storage
        transport.onPost = { _ in seen.set("\(storage.eventBuffer.count)", forKey: "count") }
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        await client.track("tap", properties: nil)
        await client.flushEvents()
        XCTAssertEqual(seen.get("count"), "1")
        XCTAssertEqual(storage.eventBuffer, [])
    }

    /// Two reasons to send at the same moment, like the timer and leaving the
    /// app. The second waits, and takes along what came in since.
    func testTwoFlushesNeverSendTheSameEvent() async {
        let transport = HookTransport()
        let gate = Gate()
        let arrived = Gate()
        transport.onPost = { _ in
            arrived.open()
            await gate.wait()
        }
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        await client.track("first", properties: nil)
        async let one: Void = client.flushEvents()
        await arrived.wait()
        async let two: Void = client.flushEvents()
        await client.track("second", properties: nil)
        gate.open()
        _ = await (one, two)
        XCTAssertEqual(
            transport.recorded.map { events($0).map { $0["name"] as? String } },
            [["first"], ["second"]]
        )
        XCTAssertEqual(storage.eventBuffer, [])
    }

    /// An app that calls `configure()` again has two clients for a moment, and
    /// both work on the same buffer.
    func testTwoClientsDoNotUndoEachOther() async {
        let first = TestSupport.makeClient(transport: MockTransport(), store: store, queueDirectory: directory)
        let second = TestSupport.makeClient(transport: MockTransport(), store: store, queueDirectory: directory)
        await withTaskGroup(of: Void.self) { group in
            for client in [first, second] {
                group.addTask {
                    for index in 0..<9 { await client.track("tap_\(index)", properties: nil) }
                }
            }
        }
        XCTAssertEqual(storage.eventBuffer.count, 18)
    }

    /// Whatever is wrong with the storage, one flush sends what it found once
    /// and comes to an end.
    func testABufferThatDoesNotGetShorterIsNotSentOverAndOver() async {
        for hasIds in [true, false] {
            let events = (0..<120).map {
                #"{"name":"tap","at":\#($0),"appUserId":"u"\#(hasIds ? #","id":"id-\#($0)""# : "")}"#
            }
            store.set("[\(events.joined(separator: ","))]", forKey: "rh_event_buffer")
            let stuck = StuckStore(store)
            let transport = HookTransport()
            transport.onPost = { [unowned transport] _ in
                if transport.recorded.count > 1_000 { stuck.letGo() }
            }
            let client = TestSupport.makeClient(transport: transport, store: stuck, queueDirectory: directory)
            await client.flushEvents()
            XCTAssertEqual(transport.recorded.count, 3, "ids: \(hasIds)")
        }
    }

    /// What comes in while a batch is on its way brings a flush of its own.
    func testEventsRecordedDuringAFlushAreSentToo() async {
        let transport = HookTransport()
        let client = TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory, eventFlushDelay: 0.01
        )
        transport.onPost = { [unowned transport] _ in
            if transport.recorded.count < 4 { await client.track("next", properties: nil) }
        }
        await client.track("first", properties: nil)
        let deadline = Date().addingTimeInterval(5)
        while transport.recorded.count < 4 || !storage.eventBuffer.isEmpty, Date() < deadline {
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(transport.recorded.flatMap { events($0).map { $0["name"] as? String } }, ["first", "next", "next", "next"])
        XCTAssertEqual(storage.eventBuffer, [])
    }

    /// The queue on disk is read again after every request.
    func testAQueueThatFillsUpAgainIsGoneThroughOnce() async {
        let queue = DiskQueue(directory: directory)
        let item = PendingRequest(path: "/api/sdk/v1/feedback", body: Data("{}".utf8))
        queue.append(item)
        let transport = HookTransport()
        transport.onPost = { [unowned transport] _ in
            if transport.recorded.count < 1_000 { queue.append(item) }
        }
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        await client.flush()
        XCTAssertEqual(transport.recorded.count, queue.maxCount)
    }

    /// A full queue takes no batch. The events wait in the buffer until one
    /// arrives.
    func testEventsWaitInTheBufferWhileTheQueueIsFull() async {
        let queue = DiskQueue(directory: directory)
        for index in 0..<queue.maxCount {
            queue.append(PendingRequest(path: "/api/sdk/v1/feedback", body: Data("\(index)".utf8)))
        }
        let net = MockTransport.Response.networkError
        let transport = MockTransport(script: [net, net, net])
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        await client.track("tap", properties: nil)
        await client.flushEvents()
        XCTAssertEqual(storage.eventBuffer.map(\.name), ["tap"])
        XCTAssertEqual(queue.load().count, queue.maxCount)

        await client.flushEvents()
        XCTAssertEqual(events(transport.recorded.last).map { $0["name"] as? String }, ["tap"])
        XCTAssertEqual(storage.eventBuffer, [])
    }

    /// Nobody takes them for a long time. That must not mean a request with
    /// every event, and the newest are the ones to keep.
    func testALongBacklogDoesNotCallForABatchWithEveryEvent() async {
        func event(_ at: Int) -> BufferedEvent {
            BufferedEvent(name: "tap", properties: nil, at: Int64(at), appUserId: "u")
        }
        storage.eventBuffer = (0..<EventRules.maxBuffered - 30).map(event)
        let client = TestSupport.makeClient(transport: MockTransport(), store: store, queueDirectory: directory)
        var calls: [Int] = []
        for index in 0..<60 where await client.buffer(event(EventRules.maxBuffered - 30 + index)) { calls.append(index) }
        XCTAssertEqual(calls, [9, 29])
        XCTAssertEqual(storage.eventBuffer.count, EventRules.maxBuffered)
        XCTAssertEqual(storage.eventBuffer.last?.at, Int64(EventRules.maxBuffered + 29))
    }

    /// Events that are already on their way do not call for another batch.
    func testTheThresholdCountsOnlyWhatIsStillWaiting() async {
        let transport = HookTransport()
        let gate = Gate()
        let arrived = Gate()
        transport.onPost = { _ in
            arrived.open()
            await gate.wait()
        }
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
        for _ in 0..<19 { await client.track("tap", properties: nil) }
        async let flush: Void = client.flushEvents()
        await arrived.wait()
        let isFull = await client.buffer(BufferedEvent(name: "tap", properties: nil, at: 1, appUserId: "u"))
        XCTAssertFalse(isFull)
        gate.open()
        await flush
    }
}
