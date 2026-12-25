import XCTest
@testable import RevenueHog

/// The hash that an app's server signs a user ID with, for an app that has
/// identity verification switched on.
final class IdentityVerificationTests: XCTestCase {
    private var directory: URL!
    private var store = MemoryStore()
    private let first = String(repeating: "a1", count: 32)
    private let second = String(repeating: "B2", count: 32)

    override func setUp() {
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func makeClient(_ transport: Transport, log: Logger? = nil) -> HogClient {
        TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory, log: log)
    }

    /// What each request says, in order: the endpoint, the ID and the hash.
    private func said(_ transport: MockTransport) -> [String] {
        transport.recorded.map {
            "\($0.url.lastPathComponent) \($0.json["appUserId"] ?? "") \($0.json["userHash"] ?? "no hash")"
        }
    }

    private func hashes(_ transport: MockTransport) -> [String?] {
        transport.recorded.map { $0.json["userHash"] as? String }
    }

    func testEverythingThatWritesTheProfileCarriesTheHashAtTheNextLaunchToo() async {
        let transport = MockTransport()
        var client = makeClient(transport)
        await client.identify(userId: "user_42", userHash: first)
        await client.setUserProperties(["plan": .string("pro")])
        await client.setAttributes(["team": "red"])
        client = makeClient(transport)
        await client.identify(userId: "user_42")
        await client.setUserProperties(["plan": .string("free")])
        XCTAssertEqual(
            said(transport),
            ["identify", "properties", "identify", "identify", "properties"].map { "\($0) user_42 \(first)" }
        )
    }

    func testNothingElseCarriesIt() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "user_42", userHash: first)
        await client.sendDailyOpen()
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        await client.track("tap", properties: nil)
        await client.flushAll()
        let others = transport.recorded.filter { $0.url.path != HogClient.identifyPath }
        XCTAssertEqual(others.map(\.url.lastPathComponent), ["open", "attribute", "events"])
        XCTAssertFalse(others.contains { String(decoding: $0.body, as: UTF8.self).contains(first) })
    }

    func testANewHashForTheSameUserReplacesTheOldOne() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "user_42", userHash: first)
        await client.identify(userId: "user_42", userHash: " \(second)\n")
        await client.setUserProperties(["plan": .string("pro")])
        XCTAssertEqual(hashes(transport), [first, second, second])
    }

    func testNobodyGetsTheHashOfSomebodyElse() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "guest_1", guest: .yes, userHash: first)
        await client.identify(userId: "user_42")
        await client.setUserProperties(["plan": .string("pro")])
        // An ID this person had before says nothing about the one they have now.
        await client.identify(userId: "guest_1", guest: .yes, userHash: first)
        await client.identify(userId: "user_42", userHash: second)
        await client.reset()
        await client.setUserProperties(["plan": .string("free")])
        XCTAssertEqual(hashes(transport), [first, nil, nil, nil, second, nil])
    }

    func testALoginThatWaitedBringsItsHashAlong() async {
        let client = makeClient(MockTransport())
        _ = await client.logIn("user_42", guest: nil, userHash: first, at: Date())
        // The app ends before the server hears of it.
        let transport = MockTransport()
        let next = makeClient(transport)
        await next.start()
        await next.setUserProperties(["plan": .string("pro")])
        let profile = said(transport).filter { !$0.hasPrefix("open") }
        XCTAssertEqual(profile, ["identify", "properties"].map { "\($0) user_42 \(first)" })
    }

    func testWhatCannotBeAHashIsLeftOutWithAWarning() async {
        let transport = MockTransport()
        for wrong in ["", "abc", String(first.dropLast()), first.dropLast() + "g", first + first] {
            let lines = Lines()
            await makeClient(transport, log: Logger(level: .debug, write: { lines.add($0) }))
                .identify(userId: "user_42", userHash: wrong)
            XCTAssertTrue(lines.all.contains { $0.contains("userHash ignored") }, wrong)
            XCTAssertFalse(!wrong.isEmpty && lines.all.contains { $0.contains(wrong) }, wrong)
        }
        XCTAssertTrue(hashes(transport).allSatisfy { $0 == nil })
    }

    func testThePublicCallsCompile() {
        let calls: [() -> Void] = [
            { RevenueHog.identify(userId: "user_42") },
            { RevenueHog.identify(userId: "guest_1", isGuest: true) },
            { RevenueHog.identify(userId: "user_42", userHash: self.first) },
            { RevenueHog.identify(userId: "guest_1", isGuest: true, userHash: nil) },
        ]
        XCTAssertEqual(calls.count, 4)
        let asBefore: (String) -> Void = RevenueHog.identify(userId:)
        _ = asBefore
    }
}

private final class Lines: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []

    var all: [String] { lock.withLock { lines } }
    func add(_ line: String) { lock.withLock { lines.append(line) } }
}
