import XCTest
@testable import RevenueHog

/// `startWithoutTracking()`: the server may hear that there is an install, and
/// nothing else, whatever the SDK did before.
final class UntrackedTests: XCTestCase {
    private var directory: URL!
    private let store = MemoryStore()
    private let secure = MemoryStore()
    private let transport = MockTransport()
    /// An ordinary launch, as an app has it.
    private let live = AutomatedRun.Signals(environment: [:], xctestLoaded: false, uiAutomationActive: false)

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() async throws {
        // Leave the shared state the way the other tests expect it.
        RevenueHog.configure()
        try? FileManager.default.removeItem(at: directory)
    }

    private func install(_ transport: Transport? = nil, store: KeyValueStore? = nil) -> UntrackedInstall {
        var install = UntrackedInstall(
            options: Options(baseURL: URL(string: "https://example.test")!, logLevel: .silent),
            device: DeviceInfo(
                bundleId: "com.example.app", platform: "ios", osVersion: "17.0.0", deviceModel: "iPhone15,2", locale: "de_DE"
            )
        )
        install.transport = transport ?? self.transport
        install.store = store ?? self.store
        install.secureStore = secure
        install.queueDirectory = directory
        install.forgetCapture = {}
        return install
    }

    private func start(_ install: UntrackedInstall? = nil, signals: AutomatedRun.Signals? = nil) async {
        RevenueHog.startWithoutTracking(
            options: Options(logLevel: .silent), signals: signals ?? live, install: install ?? self.install()
        )
        await RevenueHog.untrackedReport?.value
    }

    func testSendsTheBundleIdAndThePlatformAndNothingElse() async throws {
        await start()

        XCTAssertEqual(transport.recorded.count, 1)
        let request = try XCTUnwrap(transport.recorded.first)
        XCTAssertEqual(request.url.absoluteString, "https://example.test/api/sdk/v1/untracked")
        XCTAssertEqual(request.json as? [String: String], ["bundleId": "com.example.app", "platform": "ios"])
        XCTAssertEqual(request.headers, [
            "Content-Type": "application/json",
            "User-Agent": "RevenueHog",
            "Accept-Language": "*",
            "X-RevenueHog-SDK": "swift/\(RevenueHog.sdkVersion)",
        ])
        XCTAssertNil(secure.get("rh_install_id"))
        XCTAssertNil(store.get("rh_anonymous_id"))
    }

    func testSendsItOncePerInstall() async {
        RevenueHog.startWithoutTracking(options: Options(logLevel: .silent), signals: live, install: install())
        await start()
        await start()
        XCTAssertEqual(transport.recorded.count, 1)
    }

    func testTriesAgainAtTheNextLaunchUntilTheServerHasIt() async {
        let transport = MockTransport(script: [.networkError, .status(503), .status(429), .status(200)])
        for sent in 1...4 {
            await start(install(transport))
            XCTAssertEqual(transport.recorded.count, sent)
        }
        await start(install(transport))
        XCTAssertEqual(transport.recorded.count, 4)
    }

    /// The settings look empty then, also when it was sent long ago.
    func testSendsNothingBeforeTheFirstUnlock() async {
        let locked = LockedStore(store)
        await start(install(store: locked))
        XCTAssertEqual(transport.recorded.count, 0)
        locked.unlock()
        await start(install(store: locked))
        XCTAssertEqual(transport.recorded.count, 1)
    }

    func testSendsNothingInATestOrAPreview() async {
        var test = live, preview = live
        test.xctestLoaded = true
        preview.environment = ["XCODE_RUNNING_FOR_PREVIEWS": "1"]
        for signals in [test, preview] { await start(signals: signals) }
        XCTAssertEqual(transport.recorded.count, 0)
        // The real entry point, in this test run.
        RevenueHog.startWithoutTracking()
        XCTAssertEqual(RevenueHog.currentOffReason, .unitTest)
    }

    func testErasesWhatARunningClientLeftAndStopsIt() async {
        secure.set("dt_test", forKey: "rh_device_token")
        let capture = FakeCapture()
        let process = SessionProcess()
        let client = TestSupport.makeClient(
            transport: transport, store: store, secureStore: secure, queueDirectory: directory,
            capture: capture, recordsAutomaticEvents: true, sessionProcess: process
        )
        RevenueHog.use(client)
        await client.startAutomaticEvents().value
        await client.start()
        await client.identify(userId: "u1")
        await client.attribute(originalTransactionId: "txn_1", productId: nil)
        await client.track("not_sent_yet", properties: nil)
        DiskQueue(directory: directory).append(PendingRequest(path: "/api/sdk/v1/identify", body: Data("{}".utf8)))
        XCTAssertNotNil(secure.get("rh_install_id"))
        XCTAssertNotNil(secure.get("rh_device_token"))
        XCTAssertNotNil(process.value.running)
        let before = transport.recorded.count

        await start()
        // What still runs, and what the app goes on calling.
        await client.track("late", properties: nil)
        await client.identify(userId: "u2")
        await client.attribute(originalTransactionId: "txn_2", productId: nil)
        await client.sendDailyOpen()
        await client.flushAll()
        _ = await client.installId
        await client.leave()

        XCTAssertEqual(transport.recorded.dropFirst(before).map(\.url.path), [UntrackedInstall.path])
        for key in Storage.keys { XCTAssertNil(store.get(key), key) }
        for key in Storage.secureKeys { XCTAssertNil(secure.get(key), key) }
        XCTAssertEqual(DiskQueue(directory: directory).load(), [])
        XCTAssertNil(capture.names)
        XCTAssertNil(process.value.running)
    }

    /// A delivery that waits for its answer or its next try comes back to a
    /// device that was erased meanwhile.
    func testARequestUnderWayLeavesNothingBehind() async {
        let wire = HookTransport()
        let arrived = Gate(), answer = Gate()
        wire.onPost = { _ in
            arrived.open()
            await answer.wait()
            throw URLError(.networkConnectionLost)
        }
        let client = TestSupport.makeClient(
            transport: wire, store: store, secureStore: TestSupport.enrolledSecureStore(), queueDirectory: directory
        )
        RevenueHog.use(client)
        let work = Task { await client.identify(userId: "u1") }
        await arrived.wait()
        // Another configure() meanwhile. The first client still waits for its answer.
        RevenueHog.use(TestSupport.makeClient(transport: wire, store: store, queueDirectory: directory))

        await start()
        answer.open()
        await work.value

        XCTAssertEqual(wire.recorded.count, 1)
        for key in Storage.keys { XCTAssertNil(store.get(key), key) }
        XCTAssertEqual(DiskQueue(directory: directory).load(), [])
    }

    /// An earlier launch tracked, and this one starts without it.
    func testErasesWhatAnEarlierLaunchLeft() async {
        for key in Storage.keys + Storage.keptKeys { store.set("0", forKey: key) }
        for key in Storage.secureKeys { secure.set("x", forKey: key) }
        await start()
        for key in Storage.keys { XCTAssertNil(store.get(key), key) }
        for key in Storage.secureKeys { XCTAssertNil(secure.get(key), key) }
        // A no to automatic events is still a no.
        XCTAssertEqual(store.get("rh_automatic_enabled"), "0")
    }

    func testEveryKeyOfTheStorageIsErasedOrKeptOnPurpose() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../Sources/RevenueHog/Storage.swift")
        let source = try String(contentsOf: file, encoding: .utf8)
        let pattern = try NSRegularExpression(pattern: "\"(rh_[a-z_]+)\"")
        let found = pattern.matches(in: source, range: NSRange(source.startIndex..., in: source))
            .compactMap { Range($0.range(at: 1), in: source).map { String(source[$0]) } }
        XCTAssertEqual(Set(found), Set(Storage.keys + Storage.secureKeys + Storage.keptKeys))
        // Each of them is used somewhere, next to its place in the lists.
        for key in Set(found) { XCTAssertGreaterThan(found.filter { $0 == key }.count, 1, key) }
    }

    func testEveryOtherCallIsAQuietNoOp() async throws {
        await start()
        RevenueHog.identify(userId: "u1")
        RevenueHog.track("milestone")
        RevenueHog.reset()
        await RevenueHog.flush()
        let installId = await RevenueHog.installId
        XCTAssertNil(installId)
        let feedback = await RevenueHog.sendFeedback(kind: .bug, message: "It broke.")
        XCTAssertEqual(feedback, .rejected(reason: "started without tracking"))
        let paywall = await RevenueHog.paywall(for: "pro", fallback: ["pro.monthly"])
        XCTAssertEqual(paywall.productIds, ["pro.monthly"])
        XCTAssertNil(RevenueHog.clientOrWarning())
        // The store is still asked.
        var asked = false
        try await PurchaseHelper.restore(client: RevenueHog.clientOrWarning()) { asked = true }
        XCTAssertTrue(asked)
        XCTAssertEqual(transport.recorded.count, 1)
    }

    func testTrackingStartsOverAsANewInstall() async throws {
        let first = TestSupport.makeClient(
            transport: transport, store: store, secureStore: secure, queueDirectory: directory
        )
        RevenueHog.use(first)
        await first.identify(userId: "u1")
        let old = try XCTUnwrap(secure.get("rh_install_id"))
        await start()

        let second = TestSupport.makeClient(
            transport: transport, store: store, secureStore: secure, queueDirectory: directory
        )
        RevenueHog.use(second)
        await second.sendDailyOpen()

        let open = try XCTUnwrap(transport.recorded.last)
        XCTAssertEqual(open.url.path, HogClient.openPath)
        XCTAssertNotEqual(open.json["installId"] as? String, old)
        XCTAssertNotNil(open.json["installId"])
        XCTAssertTrue((open.json["appUserId"] as? String)?.hasPrefix("$anon_") == true)
        // It was counted already.
        await start()
        XCTAssertEqual(transport.recorded.filter { $0.url.path == UntrackedInstall.path }.count, 1)
    }
}
