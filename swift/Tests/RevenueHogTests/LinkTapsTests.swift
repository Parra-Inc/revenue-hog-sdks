import XCTest
@testable import RevenueHog

/// Knows the app's link domains and takes taps, or is out of reach.
private final class LinkServer: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var requests: [RecordedRequest] = []
    private var named = ["go.example.com"]
    private var reachable = true

    var domains: [String] {
        get { lock.lock(); defer { lock.unlock() }; return named }
        set { lock.lock(); named = newValue; lock.unlock() }
    }

    var isReachable: Bool {
        get { lock.lock(); defer { lock.unlock() }; return reachable }
        set { lock.lock(); reachable = newValue; lock.unlock() }
    }

    var recorded: [RecordedRequest] { lock.lock(); defer { lock.unlock() }; return requests }
    var questions: [RecordedRequest] { recorded.filter { $0.url.path == HogClient.linkDomainsPath } }
    var taps: [[String: Any]] { recorded.filter { $0.url.path == HogClient.linkTapPath }.map(\.json) }

    func post(url: URL, body: Data, headers: [String: String]) async throws -> TransportResponse {
        try answer(RecordedRequest(url: url, body: body, headers: headers), "{\"ok\":true}")
    }

    func get(url: URL, headers: [String: String]) async throws -> TransportResponse {
        let json = String(decoding: try JSONEncoder().encode(["domains": domains]), as: UTF8.self)
        return try answer(RecordedRequest(url: url, body: Data(), headers: headers, method: "GET"), json)
    }

    private func answer(_ request: RecordedRequest, _ json: String) throws -> TransportResponse {
        lock.lock()
        defer { lock.unlock() }
        precondition(requests.count < TestSupport.farTooMany, "requests without an end")
        requests.append(request)
        guard reachable else { throw URLError(.notConnectedToInternet) }
        return TransportResponse(status: 200, body: Data(json.utf8))
    }
}

final class LinkTapsTests: XCTestCase {
    private var server: LinkServer!
    private var store: MemoryStore!
    private var directory: URL!
    private var capture: FakeCapture!
    private let clock = Clock(TestSupport.date("2026-12-25T10:00:00Z"))

    override func setUp() {
        server = LinkServer()
        store = MemoryStore()
        directory = TestSupport.tempDirectory()
        capture = FakeCapture()
    }

    override func tearDown() { try? FileManager.default.removeItem(at: directory) }

    private func makeClient() -> HogClient {
        let clock = clock
        return TestSupport.makeClient(
            transport: server, store: store, queueDirectory: directory, now: { clock.value },
            storeEnvironmentSource: { "Production" }, isForeground: { false },
            capture: capture, recordsAutomaticEvents: true
        )
    }

    private func link(_ address: String) -> [String: PropertyValue] {
        guard let link = OpenedLink(.page(URL(string: address)!), ownSchemes: []) else { return [:] }
        var seen: [String: PropertyValue] = ["cold": .bool(true), "kind": .string(link.kind.rawValue)]
        seen["host"] = link.host.map(PropertyValue.string)
        seen[OpenedLink.keyName] = link.key.map(PropertyValue.string)
        seen[OpenedLink.clickName] = link.clickId.map(PropertyValue.string)
        return seen
    }

    private func open(_ address: String, in client: HogClient) async {
        await client.openedFromLink(link(address), at: clock.value)?.value
    }

    private var waiting: [PendingRequest] { DiskQueue(directory: directory).load() }

    // MARK: - What is sent

    func testATapOnAnOwnShortLinkReachesTheServerWithoutTheUser() async throws {
        let client = makeClient()
        await client.startAutomaticEvents().value
        await client.identify(userId: "user_42")
        await open("https://GO.example.com/spring?rh_cid=01JFZ0000000000000000000AB&utm_source=mail", in: client)
        await client.flushEvents()

        XCTAssertEqual(server.taps.count, 1)
        let tap = try XCTUnwrap(server.taps.first)
        XCTAssertEqual(tap["host"] as? String, "go.example.com")
        XCTAssertEqual(tap["key"] as? String, "spring")
        XCTAssertEqual(tap["clickId"] as? String, "01JFZ0000000000000000000AB")
        XCTAssertEqual(tap["openedAt"] as? String, "2026-12-25T10:00:00Z")
        XCTAssertEqual(tap["environment"] as? String, "Production")
        XCTAssertNotNil(UUID(uuidString: tap["id"] as? String ?? ""))
        XCTAssertEqual(Set(tap.keys), [
            "bundleId", "platform", "host", "key", "id", "openedAt", "clickId", "environment", "installSource", "deviceModel",
        ])
        XCTAssertEqual(server.questions.first?.url.query, "bundleId=com.example.app&platform=ios")

        // The event is what it was before.
        let events = server.recorded.filter { $0.url.path == HogClient.eventsPath }
        let sent = events.flatMap { $0.json["events"] as? [[String: Any]] ?? [] }.first
        XCTAssertEqual(Set((sent?["properties"] as? [String: Any] ?? [:]).keys), ["cold", "kind", "host"])
        XCTAssertFalse(events.contains { String(decoding: $0.body, as: UTF8.self).contains("spring") })
    }

    func testTheSystemsWordGoesTheSameWay() async {
        let client = makeClient()
        await client.startAutomaticEvents().value
        capture.happens("rh_opened_from_link", [
            "cold": true, "kind": "web", "host": "go.example.com", OpenedLink.keyName: "spring",
        ], at: clock.value)
        await client.mailbox.settle()
        for _ in 0..<200 where server.taps.isEmpty { try? await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(server.taps.map { $0["key"] as? String }, ["spring"])
    }

    func testTheKeyOfAnyOtherLinkStaysOnThePhone() async {
        let client = makeClient()
        for address in ["https://www.example.com/invite", "https://example.com/spring", "https://go.example.com/a/secret"] {
            await open(address, in: client)
            clock.value += 60
        }
        await client.flushEvents()
        XCTAssertTrue(server.taps.isEmpty)
        for word in ["invite", "spring", "secret"] {
            XCTAssertFalse(server.recorded.contains { "\($0.url)\(String(decoding: $0.body, as: UTF8.self))".contains(word) }, word)
        }
    }

    func testOneTapThatIsToldTwiceIsOne() async {
        let client = makeClient()
        await open("https://go.example.com/spring", in: client)
        clock.value += 1
        await open("https://go.example.com/spring", in: client)
        XCTAssertEqual(server.taps.count, 1)
        clock.value += 60
        await open("https://go.example.com/spring", in: client)
        XCTAssertEqual(Set(server.taps.map { $0["id"] as? String }).count, 2)
    }

    // MARK: - The list of domains

    func testTheListIsAskedForOnceADayAndOnlyForWhatCanBeAShortLink() async {
        var client = makeClient()
        await open("https://www.example.com/recipes/42", in: client)
        await open("myapp://spring", in: client)
        XCTAssertEqual(server.questions.count, 0)
        clock.value += 60
        await open("https://www.example.com/spring", in: client)
        XCTAssertEqual(server.questions.count, 1)
        server.domains = ["go.example.com", "www.example.com"]
        client = makeClient()
        clock.value += 86_300
        await open("https://www.example.com/spring", in: client)
        XCTAssertEqual(server.questions.count, 1)
        XCTAssertEqual(server.taps.count, 0)
        clock.value += 100
        await open("https://www.example.com/spring", in: client)
        XCTAssertEqual(server.questions.count, 2)
        XCTAssertEqual(server.taps.count, 1)
    }

    func testWithoutAnAnswerTheLastListCounts() async {
        let client = makeClient()
        server.isReachable = false
        await open("https://go.example.com/first", in: client)
        XCTAssertEqual(waiting, [])
        server.isReachable = true
        clock.value += 60
        await open("https://go.example.com/second", in: client)
        server.isReachable = false
        clock.value += 172_800
        await open("https://go.example.com/third", in: client)
        server.isReachable = true
        await client.flushAll()
        XCTAssertEqual(server.taps.compactMap { $0["key"] as? String }.last, "third")
        XCTAssertFalse(server.taps.contains { $0["key"] as? String == "first" })
    }

    // MARK: - Offline and switched off

    func testATapWaitsForTheNetworkAndKeepsItsID() async {
        var client = makeClient()
        await open("https://go.example.com/spring", in: client)
        server.isReachable = false
        clock.value += 60
        await open("https://go.example.com/summer", in: client)
        let id = server.taps.last?["id"] as? String
        XCTAssertEqual(waiting.map(\.path), [HogClient.linkTapPath])

        server.isReachable = true
        clock.value += 3_600
        client = makeClient()
        await client.flushAll()
        XCTAssertEqual(server.taps.last?["id"] as? String, id)
        XCTAssertEqual(server.taps.last?["openedAt"] as? String, "2026-12-25T10:01:00Z")
        XCTAssertEqual(waiting, [])
    }

    func testSwitchedOffNothingIsAskedOrSentAndWhatWaitsIsForgotten() async {
        let client = makeClient()
        await open("https://go.example.com/spring", in: client)
        server.isReachable = false
        clock.value += 60
        await open("https://go.example.com/summer", in: client)
        await client.attribute(originalTransactionId: "1000", productId: nil)
        XCTAssertEqual(waiting.map(\.path), [HogClient.linkTapPath, HogClient.attributePath])

        await client.switchAutomaticEvents(on: false)
        XCTAssertEqual(waiting.map(\.path), [HogClient.attributePath])
        server.isReachable = true
        let before = server.recorded.count
        clock.value += 172_800
        await open("https://go.example.com/autumn", in: client)
        XCTAssertEqual(server.recorded.count, before)
    }

    func testAnAppThatLeavesLinksOutNeverAsks() async {
        let clock = clock
        var options = Options(baseURL: URL(string: "https://example.test")!, logLevel: .silent)
        options.automaticEvents = AutomaticEvent.standard.subtracting([.links])
        let client = TestSupport.makeClient(
            transport: server, store: store, queueDirectory: directory, now: { clock.value }, options: options,
            isForeground: { false }, capture: capture, recordsAutomaticEvents: true
        )
        await open("https://go.example.com/spring", in: client)
        XCTAssertEqual(server.recorded.count, 0)
    }

    func testTapsGiveWayInAFullQueue() {
        let queue = DiskQueue(directory: directory, maxCount: 2)
        let tap = PendingRequest(path: HogClient.linkTapPath, body: Data("1".utf8))
        let purchase = PendingRequest(path: HogClient.attributePath, body: Data("2".utf8))
        let feedback = PendingRequest(path: "/api/sdk/v1/feedback", body: Data("3".utf8))
        XCTAssertTrue(queue.append(tap))
        XCTAssertTrue(queue.append(purchase))
        XCTAssertTrue(queue.append(feedback))
        XCTAssertEqual(queue.load(), [purchase, feedback])
        XCTAssertFalse(queue.append(tap))
        XCTAssertEqual(queue.load(), [purchase, feedback])
    }

    // MARK: - What looks like a short link

    func testOnlyADomainWithOnePartBehindItHasAKey() {
        let own: Set<String> = ["myapp"]
        func key(_ text: String) -> String? { OpenedLink(.page(URL(string: text)!), ownSchemes: own)?.key }
        XCTAssertEqual(key("https://go.example.com/Spring_24-a?utm_source=x#top"), "Spring_24-a")
        for text in [
            "https://go.example.com", "https://go.example.com/", "https://go.example.com/a/b", "https://go.example.com/a/",
            "https://go.example.com//a", "https://go.example.com/a%20b", "https://go.example.com/a.html", "https://go.example.com/é",
            "https://go.example.com/\(String(repeating: "a", count: 65))",
        ] { XCTAssertNil(URL(string: text) == nil ? nil : key(text), text) }
        XCTAssertNil(OpenedLink(.address(URL(string: "myapp://go.example.com/spring")!), ownSchemes: own)?.key)
        // A browser gets every address there is.
        XCTAssertNil(OpenedLink(.page(URL(string: "https://go.example.com/spring")!), ownSchemes: ["https"])?.key)
        let clicked = OpenedLink(.page(URL(string: "https://go.example.com/a?rh_cid=secret")!), ownSchemes: own)
        XCTAssertNil(clicked?.clickId)
    }
}
