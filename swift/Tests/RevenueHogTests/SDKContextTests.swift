import XCTest
@testable import RevenueHog

final class SDKHeaderTests: XCTestCase {
    func testEveryRequestCarriesTheSDKHeader() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport)
        await client.start()
        await client.identify(userId: "user_1")
        _ = await client.churnSurvey()
        let recorded = transport.recorded
        XCTAssertFalse(recorded.isEmpty)
        for request in recorded {
            XCTAssertEqual(
                request.headers["X-RevenueHog-SDK"], "swift/\(RevenueHog.sdkVersion)",
                "missing on \(request.method) \(request.url.path)"
            )
        }
        XCTAssertTrue(recorded.contains { $0.method == "GET" })
    }

    func testAttestationRequestsCarryTheSDKHeader() async {
        let transport = MockTransport(script: [
            .json(200, #"{"challenge":"aGVsbG8"}"#),
            .json(200, #"{"deviceToken":"dt_new"}"#),
        ])
        let client = TestSupport.makeClient(transport: transport, secureStore: MemoryStore())
        await client.identify(userId: "user_1")
        let attest = transport.recorded.filter { $0.url.path.contains("/attest") }
        XCTAssertEqual(attest.count, 2)
        XCTAssertTrue(attest.allSatisfy { $0.headers["X-RevenueHog-SDK"] == SDKHeaderTransport.headerValue })
    }

    func testHeaderValueNamesTheSwiftSDK() {
        XCTAssertEqual(SDKHeaderTransport.headerValue, "swift/0.10.0")
        XCTAssertEqual(
            SDKHeaderTransport.tagged(["Content-Type": "application/json"]),
            ["Content-Type": "application/json", "X-RevenueHog-SDK": "swift/0.10.0"]
        )
    }
}

final class OpenContextTests: XCTestCase {
    private let fullDevice = DeviceInfo(
        bundleId: "com.example.app",
        platform: "ios",
        osVersion: "17.0.0",
        deviceModel: "iPhone15,2",
        locale: "en_US",
        appVersion: "2.1.0",
        buildNumber: "79",
        timeZone: "America/New_York",
        appLanguage: "pt-BR"
    )

    func testOpenCarriesTheNewFields() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(
            transport: transport,
            storefront: { "USA" },
            storeEnvironmentSource: { "Sandbox" },
            openContext: { OpenContext(pushPermission: "provisional", deviceClass: "tablet") },
            device: fullDevice
        )
        await client.start()
        let body = transport.recorded.first { $0.url.path == "/api/sdk/v1/open" }?.json
        XCTAssertEqual(body?["buildNumber"] as? String, "79")
        XCTAssertEqual(body?["storefront"] as? String, "USA")
        XCTAssertEqual(body?["timeZone"] as? String, "America/New_York")
        XCTAssertEqual(body?["appLanguage"] as? String, "pt-BR")
        XCTAssertEqual(body?["pushPermission"] as? String, "provisional")
        XCTAssertEqual(body?["deviceClass"] as? String, "tablet")
        XCTAssertEqual(body?["installSource"] as? String, "testflight")
        XCTAssertNil(body?["framework"])
    }

    func testOpenOmitsUnknownFields() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(
            transport: transport,
            storefront: { "" },
            openContext: { OpenContext(pushPermission: " ", deviceClass: nil) }
        )
        await client.start()
        let body = transport.recorded.first { $0.url.path == "/api/sdk/v1/open" }?.json ?? [:]
        for key in ["buildNumber", "storefront", "timeZone", "appLanguage", "pushPermission", "deviceClass", "installSource", "framework"] {
            XCTAssertNil(body[key], key)
        }
        XCTAssertEqual(body["appVersion"] as? String, "2.1.0")
    }

    /// A context read that never answers drops its fields, not the ping.
    func testASlowContextReadDoesNotHoldThePing() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(
            transport: transport,
            openContext: {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                return OpenContext(pushPermission: "authorized")
            },
            device: fullDevice
        )
        let started = Date()
        await client.start()
        XCTAssertLessThan(Date().timeIntervalSince(started), 5)
        let body = transport.recorded.first { $0.url.path == "/api/sdk/v1/open" }?.json
        XCTAssertNotNil(body)
        XCTAssertNil(body?["pushPermission"])
        XCTAssertEqual(body?["buildNumber"] as? String, "79")
    }

    func testOpenPayloadOmitsNilFields() throws {
        let payload = OpenPayload(appUserId: "u", bundleId: "b", platform: "ios")
        let data = try Payloads.encoder.encode(payload)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(Set(json.keys), ["appUserId", "bundleId", "platform"])
    }
}

final class ContextMapperTests: XCTestCase {
    func testDeviceClass() {
        XCTAssertEqual(ContextMappers.deviceClass(idiom: .phone, runningOnMac: false), "phone")
        XCTAssertEqual(ContextMappers.deviceClass(idiom: .pad, runningOnMac: false), "tablet")
        XCTAssertEqual(ContextMappers.deviceClass(idiom: .pad, runningOnMac: true), "mac")
        XCTAssertEqual(ContextMappers.deviceClass(idiom: .phone, runningOnMac: true), "mac")
        XCTAssertEqual(ContextMappers.deviceClass(idiom: .mac, runningOnMac: false), "mac")
        XCTAssertEqual(ContextMappers.deviceClass(idiom: .tv, runningOnMac: false), "tv")
        XCTAssertEqual(ContextMappers.deviceClass(idiom: .vision, runningOnMac: false), "vision")
        XCTAssertEqual(ContextMappers.deviceClass(idiom: .watch, runningOnMac: false), "watch")
        XCTAssertNil(ContextMappers.deviceClass(idiom: .carPlay, runningOnMac: false))
        XCTAssertNil(ContextMappers.deviceClass(idiom: .unspecified, runningOnMac: false))
    }

    func testPushPermission() {
        XCTAssertEqual(ContextMappers.pushPermission(rawStatus: 0), "notDetermined")
        XCTAssertEqual(ContextMappers.pushPermission(rawStatus: 1), "denied")
        XCTAssertEqual(ContextMappers.pushPermission(rawStatus: 2), "authorized")
        XCTAssertEqual(ContextMappers.pushPermission(rawStatus: 3), "provisional")
        XCTAssertEqual(ContextMappers.pushPermission(rawStatus: 4), "ephemeral")
        XCTAssertNil(ContextMappers.pushPermission(rawStatus: 99))
    }

    func testInstallSource() {
        XCTAssertEqual(ContextMappers.installSource(environment: "Production"), "app_store")
        XCTAssertEqual(ContextMappers.installSource(environment: "Sandbox"), "testflight")
        XCTAssertEqual(ContextMappers.installSource(environment: "Xcode"), "xcode")
        XCTAssertNil(ContextMappers.installSource(environment: nil))
        XCTAssertNil(ContextMappers.installSource(environment: "LocalTesting"))
    }

    func testNonEmpty() {
        XCTAssertNil(ContextMappers.nonEmpty(nil))
        XCTAssertNil(ContextMappers.nonEmpty(""))
        XCTAssertNil(ContextMappers.nonEmpty("  "))
        XCTAssertEqual(ContextMappers.nonEmpty(" en "), "en")
    }
}
