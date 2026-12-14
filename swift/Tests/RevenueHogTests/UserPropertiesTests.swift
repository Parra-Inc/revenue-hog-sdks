import XCTest
@testable import RevenueHog

final class UserPropertiesTests: XCTestCase {
    private var directory: URL!

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    func testStringListEncodesAsJSONArrayAndRoundTrips() throws {
        let value: PropertyValue = ["a", "b"]
        XCTAssertEqual(value, .strings(["a", "b"]))
        let data = try JSONEncoder().encode(["answer": value])
        XCTAssertEqual(String(data: data, encoding: .utf8), #"{"answer":["a","b"]}"#)
        let decoded = try JSONDecoder().decode([String: PropertyValue].self, from: data)
        XCTAssertEqual(decoded["answer"], .strings(["a", "b"]))
    }

    func testTrackCarriesAListAnswer() async throws {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)
        await client.track("onboarding_step", properties: ["step": "goals", "index": 1, "answer": .strings(["x", "y"])])
        await client.flushEvents()
        let events = try XCTUnwrap(transport.recorded.last?.json["events"] as? [[String: Any]])
        let props = try XCTUnwrap(events.first?["properties"] as? [String: Any])
        XCTAssertEqual(props["answer"] as? [String], ["x", "y"])
    }

    func testSetUserPropertiesPostsTypedValuesAndNullClears() async throws {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)
        await client.setUserProperties([
            "cook_frequency": "daily",
            "sells_on": .strings(["app_store", "stripe"]),
            "level": 3,
            "pro": true,
            "old_key": nil,
            "Bad Key": "dropped",
        ])
        let request = try XCTUnwrap(transport.recorded.last)
        XCTAssertEqual(request.url.absoluteString, "https://example.test/api/sdk/v1/properties")
        XCTAssertEqual(request.headers["Authorization"], "Bearer dt_test_123")
        XCTAssertEqual(request.json["bundleId"] as? String, "com.example.app")
        XCTAssertEqual(request.json["platform"] as? String, "ios")
        XCTAssertNotNil(request.json["appUserId"] as? String)
        let props = try XCTUnwrap(request.json["properties"] as? [String: Any])
        XCTAssertEqual(props["cook_frequency"] as? String, "daily")
        XCTAssertEqual(props["sells_on"] as? [String], ["app_store", "stripe"])
        XCTAssertEqual(props["level"] as? Int, 3)
        XCTAssertEqual(props["pro"] as? Bool, true)
        XCTAssertTrue(props["old_key"] is NSNull)
        XCTAssertNil(props["Bad Key"])
        XCTAssertEqual(props.count, 5)
    }

    func testSetUserPropertiesWithOnlyInvalidKeysSendsNothing() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)
        await client.setUserProperties(["rh_reserved": "x"])
        XCTAssertTrue(transport.recorded.filter { $0.url.path.hasSuffix("/properties") }.isEmpty)
    }

    func testSetUserPropertiesIsQueuedWhenRateLimitedThenFlushed() async {
        let transport = MockTransport(script: [.status(429), .status(429), .status(429)])
        let client = TestSupport.makeClient(transport: transport, queueDirectory: directory)
        await client.setUserProperties(["plan": "pro"])
        XCTAssertEqual(DiskQueue(directory: directory).load().count, 1)
        await client.flush()
        XCTAssertEqual(DiskQueue(directory: directory).load().count, 0)
        XCTAssertEqual(transport.recorded.last?.url.path, "/api/sdk/v1/properties")
    }
}
