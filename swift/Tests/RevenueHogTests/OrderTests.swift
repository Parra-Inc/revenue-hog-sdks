import XCTest
@testable import RevenueHog

/// Requests are written down before they go out, and go out in the order of the
/// calls. So nothing gets lost with an app that ends, and nothing old replaces
/// anything new.
final class OrderTests: XCTestCase {
    private var directory: URL!
    private var store = MemoryStore()

    override func setUp() {
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func makeClient(_ transport: Transport) -> HogClient {
        TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)
    }

    private var queued: [String] { DiskQueue(directory: directory).load().map { plan(json($0.body)) ?? $0.path } }

    private func json(_ body: Data) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
    }

    /// The property that most tests here set.
    private func plan(_ body: [String: Any]) -> String? { (body["properties"] as? [String: Any])?["plan"] as? String }

    /// What the next launch reports after the app ended in this very moment.
    private func nextLaunch() async throws -> [RecordedRequest] {
        let elsewhere = TestSupport.tempDirectory()
        defer { try? FileManager.default.removeItem(at: elsewhere) }
        try FileManager.default.copyItem(at: directory, to: elsewhere)
        let transport = MockTransport()
        await TestSupport.makeClient(transport: transport, store: store.copy(), queueDirectory: elsewhere).start()
        return transport.recorded.filter { $0.url.path != HogClient.openPath }
    }

    // MARK: - An app that ends

    func testAPurchaseSurvivesTheEndOfTheAppWhileItIsReported() async throws {
        let transport = HookTransport()
        let gate = Gate()
        transport.onPost = { _ in await gate.wait() }
        let client = makeClient(transport)
        let purchase = Task { await client.attribute(originalTransactionId: "1000", productId: "pro", jws: "signed") }
        while transport.recorded.isEmpty { await Task.yield() }

        let sent = try await nextLaunch()
        XCTAssertEqual(sent.map(\.url.path), [HogClient.attributePath])
        XCTAssertEqual(sent.first?.json["originalTransactionId"] as? String, "1000")
        XCTAssertEqual(sent.first?.json["jws"] as? String, "signed")
        gate.open()
        await purchase.value
        XCTAssertEqual(transport.recorded.count, 1)
        XCTAssertTrue(queued.isEmpty)
    }

    func testAPurchaseSurvivesTheEndOfTheAppWhileALoginIsUnderWay() async throws {
        let transport = HookTransport()
        let gate = Gate()
        transport.onPost = { _ in await gate.wait() }
        let client = makeClient(transport)
        let login = Task { await client.identify(userId: "user_42") }
        while transport.recorded.isEmpty { await Task.yield() }
        await client.post(HogClient.attributePath) { $0.attributionPayload("1000", productId: "pro", jws: "signed") }

        let sent = try await nextLaunch()
        XCTAssertEqual(sent.map(\.url.path), [HogClient.identifyPath, HogClient.attributePath])
        XCTAssertEqual(sent.map { $0.json["appUserId"] as? String }, ["user_42", "user_42"])
        XCTAssertEqual(sent.last?.json["jws"] as? String, "signed")
        gate.open()
        await login.value
    }

    /// Whatever is written before the end, the purchase gets there, and for the right user.
    func testAPurchaseSurvivesWhereverTheAppEnds() async {
        await makeClient(MockTransport()).identify(userId: "guest_1", guest: .yes)
        let transport = MockTransport()
        let watched = EndingStore(store, directory) { transport.recorded.count }
        defer { watched.moments.forEach { try? FileManager.default.removeItem(at: $0.directory) } }
        let client = TestSupport.makeClient(transport: transport, store: watched, queueDirectory: directory)
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        await client.identify(userId: "user_42")

        XCTAssertGreaterThan(watched.moments.count, 5)
        for moment in watched.moments {
            let next = MockTransport()
            await TestSupport.makeClient(transport: next, store: moment.store, queueDirectory: moment.directory).start()
            // What the server does with them.
            var buyer: String?
            for request in transport.recorded.prefix(moment.answered) + next.recorded {
                let user = request.json["appUserId"] as? String
                if request.url.path == HogClient.attributePath { buyer = user }
                if let previous = request.json["previousAppUserId"] as? String, previous == buyer { buyer = user }
            }
            XCTAssertEqual(buyer, moment.store.get("rh_user_id"))
        }
    }

    /// The second account on a device gets what was bought on it, and the server does not know why.
    func testALoginHandsOnEveryPurchaseAlthoughTheAppEndsMeanwhile() async throws {
        let first = makeClient(MockTransport())
        await first.identify(userId: "user_1")
        await first.attribute(originalTransactionId: "1", productId: nil)
        await first.attribute(originalTransactionId: "2", productId: nil)
        let transport = MockTransport()
        let watched = EndingStore(store, directory) { transport.recorded.count }
        defer { watched.moments.forEach { try? FileManager.default.removeItem(at: $0.directory) } }
        await TestSupport.makeClient(transport: transport, store: watched, queueDirectory: directory)
            .identify(userId: "user_2")

        for moment in watched.moments where moment.store.get("rh_user_id") == "user_2" {
            let next = MockTransport()
            await TestSupport.makeClient(transport: next, store: moment.store, queueDirectory: moment.directory).start()
            var owners: [String: String] = [:]
            for request in transport.recorded.prefix(moment.answered) + next.recorded
            where request.url.path == HogClient.attributePath {
                let id = try XCTUnwrap(request.json["originalTransactionId"] as? String)
                owners[id] = request.json["appUserId"] as? String
            }
            XCTAssertEqual(owners, ["1": "user_2", "2": "user_2"])
        }
    }

    /// Neither the server nor storage took it, so nothing may say that it is reported.
    func testAPurchaseThatNobodyTookIsReportedAgain() async throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: directory.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path) }
        try XCTSkipIf(FileManager.default.isWritableFile(atPath: directory.path), "root writes anyway")

        let transport = MockTransport(script: Array(repeating: .networkError, count: 3))
        let client = makeClient(transport)
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        XCTAssertEqual(transport.recorded.count, 3)
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        XCTAssertEqual(transport.recorded.count, 4)
        // Now the server has it.
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        XCTAssertEqual(transport.recorded.count, 4)
    }

    // MARK: - The order

    func testAnOlderPropertyNeverReplacesANewerOne() async {
        let transport = MockTransport(script: Array(repeating: .networkError, count: 3))
        let client = makeClient(transport)
        await client.setUserProperties(["plan": .string("free")])
        XCTAssertEqual(queued, ["free"])
        await client.setUserProperties(["plan": .string("pro")])
        XCTAssertEqual(transport.recorded.compactMap { plan($0.json) }, ["free", "free", "free", "free", "pro"])
        XCTAssertTrue(queued.isEmpty)
    }

    func testPropertiesArriveInTheOrderOfTheCalls() async {
        let transport = HookTransport()
        let landed = LandedPlans()
        transport.onPost = { request in
            // The first ones are the slowest.
            let plan = (request.json["properties"] as? [String: Any])?["plan"] as? Int
            try? await Task.sleep(nanoseconds: plan.map { UInt64(max(0, 4 - $0)) * 10_000_000 } ?? 30_000_000)
            if let plan { landed.add(plan) }
        }
        let client = makeClient(transport)
        RevenueHog.use(client)
        defer { RevenueHog.configure() }
        for number in 1...10 { RevenueHog.setUserProperties(["plan": .int(number)]) }
        // They wait for it, and keep their order all the same.
        RevenueHog.identify(userId: "user_42")
        for number in 11...20 { RevenueHog.setUserProperties(["plan": .int(number)]) }
        await RevenueHog.flush()
        XCTAssertEqual(landed.all, Array(1...20))
        XCTAssertTrue(queued.isEmpty)
    }

    /// The server fails on one request again and again. What is new gets there
    /// all the same, and once more after the older one, which may set the same
    /// property.
    func testARequestTheServerFailsOnHoldsUpNothingNew() async {
        let transport = HookTransport()
        let isRepaired = Flag()
        transport.onPost = { request in
            let plan = (request.json["properties"] as? [String: Any])?["plan"] as? String
            if plan == "broken", !isRepaired.isSet { throw HookTransport.Status(code: 500) }
        }
        let client = makeClient(transport)
        await client.setUserProperties(["plan": .string("broken")])
        let before = transport.recorded.count
        await client.setUserProperties(["plan": .string("pro")])
        XCTAssertEqual(transport.recorded.dropFirst(before).compactMap { plan($0.json) }.last, "pro")
        XCTAssertEqual(queued, ["broken", "pro"])

        isRepaired.isSet = true
        let after = transport.recorded.count
        await client.flush()
        XCTAssertEqual(transport.recorded.dropFirst(after).compactMap { plan($0.json) }, ["broken", "pro"])
        XCTAssertTrue(queued.isEmpty)
    }

    func testRequestsMadeInOneGoShareTheirTries() async {
        let transport = MockTransport(script: Array(repeating: .networkError, count: 100))
        let client = makeClient(transport)
        await withTaskGroup(of: Void.self) { group in
            for number in 1...10 { group.addTask { await client.setUserProperties(["plan": .int(number)]) } }
        }
        // Two times three for the oldest one, and one for each of the others.
        XCTAssertLessThanOrEqual(transport.recorded.count, 15)
        XCTAssertEqual(DiskQueue(directory: directory).load().count, 10)
    }
}

/// Remembers what the next launch would find, before and after each write.
private final class EndingStore: KeyValueStore, @unchecked Sendable {
    private let store: MemoryStore
    private let queue: URL
    private let answered: () -> Int
    private(set) var moments: [(store: MemoryStore, directory: URL, answered: Int)] = []

    init(_ store: MemoryStore, _ queue: URL, answered: @escaping () -> Int) {
        self.store = store
        self.queue = queue
        self.answered = answered
    }

    func get(_ key: String) -> String? { store.get(key) }

    func set(_ value: String?, forKey key: String) {
        remember()
        store.set(value, forKey: key)
        remember()
    }

    private func remember() {
        let directory = TestSupport.tempDirectory()
        try? FileManager.default.copyItem(at: queue, to: directory)
        moments.append((store.copy(), directory, answered()))
    }
}

private final class LandedPlans: @unchecked Sendable {
    private let lock = NSLock()
    private var plans: [Int] = []

    var all: [Int] { lock.withLock { plans } }
    func add(_ plan: Int) { lock.withLock { plans.append(plan) } }
}

private final class Flag: @unchecked Sendable {
    var isSet = false
}
