import XCTest
@testable import RevenueHog

/// The install ID leads from a purchase to the Apple Ads install it came from,
/// so every report about a user or a purchase has to name the same one as the
/// Apple Ads token.
final class InstallIdTests: XCTestCase {
    private var directory: URL!

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    private func bodies(_ transport: MockTransport, _ path: String) -> [[String: Any]] {
        transport.recorded.filter { $0.url.path == path }.map(\.json)
    }

    func testReportsNameTheInstallOfTheAppleAdsToken() async throws {
        let secure = TestSupport.enrolledSecureStore()
        let transport = MockTransport()
        let client = TestSupport.makeClient(
            transport: transport, secureStore: secure, queueDirectory: directory, adServicesToken: { "tok" }
        )

        await client.start()
        await client.identify(userId: "u1")
        await client.setAttributes(["plan": "pro"])
        await client.attribute(originalTransactionId: "txn_1", productId: "pro.monthly")

        let id = try XCTUnwrap(bodies(transport, HogClient.adServicesPath).first?["installId"] as? String)
        XCTAssertEqual(id, secure.get("rh_install_id"))
        XCTAssertEqual(bodies(transport, HogClient.openPath).map { $0["installId"] as? String }, [id])
        XCTAssertEqual(bodies(transport, HogClient.identifyPath).map { $0["installId"] as? String }, [id, id])
        XCTAssertEqual(bodies(transport, HogClient.attributePath).map { $0["installId"] as? String }, [id])
    }

    func testLoginsAndResetKeepTheInstall() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)

        await client.attribute(originalTransactionId: "txn_1", productId: nil)
        await client.identify(userId: "u1")
        await client.reset()
        await client.identify(userId: "u2")
        await client.attribute(originalTransactionId: "txn_2", productId: nil)

        let sent = bodies(transport, HogClient.identifyPath) + bodies(transport, HogClient.attributePath)
        XCTAssertEqual(sent.count, 5) // txn_1 went to u1 with the login
        let id = await client.installId
        XCTAssertEqual(Set(sent.map { $0["installId"] as? String }), [id])
    }

    /// 0.13.0 wrote its requests down without an install ID. They go out as they
    /// are: whoever sends them later need not be the install that made them.
    func testRequestsOfAnOlderVersionStillGoOut() async {
        let store = MemoryStore()
        store.set("$anon_x", forKey: "rh_anonymous_id")
        store.set("u1", forKey: "rh_user_id")
        store.set(
            #"""
            [{"request":{"appUserId":"u1","bundleId":"com.example.app","platform":"ios",\#
            "anonymousAppUserId":"$anon_x"},"guest":"no"}]
            """#,
            forKey: "rh_logins"
        )
        let purchase = Data(
            #"{"appUserId":"$anon_x","bundleId":"com.example.app","originalTransactionId":"txn_1"}"#.utf8
        )
        DiskQueue(directory: directory).append(PendingRequest(path: HogClient.attributePath, body: purchase))
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)

        await client.sendLogins()

        XCTAssertEqual(transport.recorded.first?.body, purchase)
        let login = bodies(transport, HogClient.identifyPath)
        XCTAssertEqual(login.map { $0["appUserId"] as? String }, ["u1"])
        XCTAssertEqual(login.map { $0["anonymousAppUserId"] as? String }, ["$anon_x"])
        XCTAssertNil(login.first?["installId"])
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
    }

    /// A purchase that goes out under its new owner is written anew, and must
    /// not lose the install that made it.
    func testAQueuedPurchaseKeepsItsInstallUnderANewOwner() async throws {
        let store = MemoryStore()
        store.set("u1", forKey: "rh_user_id")
        store.set(#"{"txn_1":"u1"}"#, forKey: "rh_sent_txns")
        let stale = try Payloads.encoder.encode(AttributePayload(
            appUserId: "$anon_x", bundleId: "com.example.app", originalTransactionId: "txn_1", installId: "INSTALL"
        ))
        DiskQueue(directory: directory).append(PendingRequest(path: HogClient.attributePath, body: stale))
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, store: store, queueDirectory: directory)

        await client.flush()

        XCTAssertEqual(transport.recorded.first?.json["appUserId"] as? String, "u1")
        XCTAssertEqual(transport.recorded.first?.json["installId"] as? String, "INSTALL")
    }
}
