import XCTest
@testable import RevenueHog

/// The system can start an app before anybody has unlocked the device, and then
/// nothing the SDK wrote down can be read.
final class FirstUnlockTests: XCTestCase {
    private var directory: URL!

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    /// The settings and the Keychain of somebody who has used the app before.
    private let settings = LockedStore({
        let store = MemoryStore()
        store.set("$anon_known", forKey: "rh_anonymous_id")
        store.set("u1", forKey: "rh_user_id")
        store.set(#"{"100":"u1"}"#, forKey: "rh_sent_txns")
        return store
    }())
    private let keychain = LockedStore({
        let store = TestSupport.enrolledSecureStore()
        store.set("KNOWN-INSTALL", forKey: "rh_install_id")
        return store
    }())

    private func purchase(_ id: UInt64) -> StorePurchase {
        StorePurchase(id: id, originalId: "\(id)", productId: "pro", jws: "jws\(id)")
    }

    private func makeClient(
        _ transport: MockTransport, keychain: KeyValueStore? = nil,
        service: FakeAttestService = FakeAttestService(), purchases: [StorePurchase] = []
    ) -> HogClient {
        TestSupport.makeClient(
            transport: transport, store: settings, secureStore: keychain ?? self.keychain, attestService: service,
            queueDirectory: directory, adServicesToken: { "tok" }, storePurchases: { purchases }
        )
    }

    private func bodies(_ transport: MockTransport, _ path: String) -> [[String: Any]] {
        transport.recorded.filter { $0.url.path == path }.map(\.json)
    }

    private func isWaiting(_ client: HogClient, for count: Int) async {
        while await client.unlockWaiters.count < count { await Task.yield() }
    }

    func testNothingGoesOutBeforeTheUnlockAndEverythingAfterIt() async {
        let transport = MockTransport()
        let service = FakeAttestService()
        let client = makeClient(transport, service: service, purchases: [purchase(100), purchase(200)])
        await client.mailbox.post { await client.startAutomaticEvents() }
        await client.mailbox.post { await client.setAttributes(["plan": "pro"]) }
        let start = Task { await client.start() }
        let look = Task { await client.lookForPurchases() }
        await isWaiting(client, for: 3)

        let early = Task { await client.lookForUnlock() }
        for _ in 0..<100 { await Task.yield() }
        let id = await client.installId
        XCTAssertNil(id)
        XCTAssertEqual(transport.recorded.count, 0)
        XCTAssertEqual(service.generateKeyCalls, 0)

        settings.unlock()
        keychain.unlock()
        await early.value
        await start.value
        await look.value
        await client.mailbox.settle()
        await client.flush()

        XCTAssertEqual(service.generateKeyCalls, 0)
        XCTAssertEqual(
            Set(transport.recorded.map { $0.headers["Authorization"] }), ["Bearer dt_test_123"]
        )
        // 100 was reported before the restart.
        XCTAssertEqual(bodies(transport, HogClient.attributePath).map { $0["originalTransactionId"] as? String }, ["200"])
        for path in [HogClient.attributePath, HogClient.identifyPath, HogClient.openPath, HogClient.adServicesPath] {
            XCTAssertEqual(bodies(transport, path).map { $0["installId"] as? String }, ["KNOWN-INSTALL"], path)
        }
        XCTAssertEqual(Set(transport.recorded.compactMap { $0.json["appUserId"] as? String }), ["u1"])
        XCTAssertEqual(settings.store.get("rh_anonymous_id"), "$anon_known")
        XCTAssertEqual(keychain.store.get("rh_install_id"), "KNOWN-INSTALL")
    }

    /// The Keychain and the settings need not come back at the same moment.
    func testTheSettingsMayFollowLater() async {
        let client = makeClient(MockTransport())
        let wait = Task { await client.waitForFirstUnlock() }
        await isWaiting(client, for: 1)
        keychain.unlock()
        let look = Task { await client.lookForUnlock() }
        while await client.storage.installId == nil { await Task.yield() }
        let isUnlocked = await client.isUnlocked()
        XCTAssertFalse(isUnlocked)

        settings.unlock()
        await look.value
        await wait.value
        let user = await client.appUserId
        XCTAssertEqual(user, "u1")
    }

    /// Nobody uses an app on a locked phone. What the Keychain says is wrong
    /// then, and only what needs it is left out.
    func testAnActiveAppGoesOnWithoutAKeychain() async {
        let transport = MockTransport()
        let service = FakeAttestService()
        let client = makeClient(transport, service: service)
        let start = Task { await client.start() }
        await isWaiting(client, for: 1)
        settings.unlock()
        await client.lookForUnlock(isActive: true)
        await start.value
        await client.attribute(originalTransactionId: "200", productId: nil)

        XCTAssertEqual(bodies(transport, HogClient.openPath).count, 1)
        XCTAssertEqual(bodies(transport, HogClient.attributePath).count, 1)
        XCTAssertEqual(bodies(transport, HogClient.adServicesPath).count, 0)
        XCTAssertTrue(transport.recorded.allSatisfy { $0.json["installId"] == nil })
        XCTAssertEqual(Set(transport.recorded.map { $0.headers["X-RevenueHog-Unattested"] }), ["pending"])
        XCTAssertEqual(service.generateKeyCalls, 0)

        // It answers again, and the next request carries everything.
        keychain.unlock()
        await client.attribute(originalTransactionId: "300", productId: nil)
        XCTAssertEqual(transport.recorded.last?.json["installId"] as? String, "KNOWN-INSTALL")
        XCTAssertEqual(transport.recorded.last?.headers["Authorization"], "Bearer dt_test_123")
    }

    /// A Keychain that fails for another reason, for example on a Mac, keeps
    /// nobody waiting.
    func testOtherKeychainErrorsDoNotWait() async {
        settings.unlock()
        let transport = MockTransport()
        let client = makeClient(transport, keychain: LockedStore(MemoryStore(), answer: .unreadable))
        await client.start()
        await client.setAttributes(["plan": "pro"])
        XCTAssertEqual(bodies(transport, HogClient.identifyPath).count, 1)
        XCTAssertTrue(transport.recorded.allSatisfy { $0.json["installId"] == nil })

        let paywall = await client.paywall(entitlement: "pro", fallback: ["pro.monthly"], forceVariant: nil)
        XCTAssertTrue(paywall.isFallback)
        XCTAssertFalse(transport.recorded.contains { $0.url.path.contains("paywall") })
    }

    func testAStoreThatKeepsNothingHasNoInstallId() {
        let storage = Storage(store: MemoryStore(), secure: StuckStore(MemoryStore()))
        XCTAssertNil(storage.installId)
        XCTAssertTrue(storage.isReadable)
    }

    /// The switch looked untouched, because it could not be read.
    func testANoToAutomaticEventsCounts() async {
        settings.store.set("0", forKey: "rh_automatic_enabled")
        let client = makeClient(MockTransport())
        let wait = Task { await client.waitForFirstUnlock() }
        await isWaiting(client, for: 1)
        settings.unlock()
        keychain.unlock()
        await client.lookForUnlock()
        await wait.value
        let isOn = await client.gate.switchedOn
        XCTAssertFalse(isOn)
    }

    func testANoSaidBeforeTheUnlockIsWrittenDownAfterIt() async {
        let client = makeClient(MockTransport())
        await client.mailbox.post { await client.startAutomaticEvents() }
        let storage = await client.storage
        storage.automaticEventsEnabled = false
        await client.mailbox.post { await client.switchAutomaticEvents(on: false) }
        await isWaiting(client, for: 1)
        settings.unlock()
        keychain.unlock()
        await client.lookForUnlock()
        await client.mailbox.settle()
        XCTAssertFalse(storage.automaticEventsEnabled)
        let isOn = await client.gate.switchedOn
        XCTAssertFalse(isOn)
    }

    /// The system tells only the second client of the unlock.
    func testASecondConfigureBeforeTheUnlock() async {
        let transport = MockTransport()
        let first = makeClient(transport)
        await first.mailbox.post { await first.startAutomaticEvents() }
        await first.mailbox.post { await first.setAttributes(["plan": "pro"]) }
        await isWaiting(first, for: 1)
        let second = makeClient(transport)
        await second.mailbox.post { await second.startAutomaticEvents(replacing: first) }
        await second.mailbox.post { await second.setAttributes(["plan": "team"]) }
        await isWaiting(second, for: 1)

        settings.unlock()
        keychain.unlock()
        await second.lookForUnlock()
        await second.mailbox.settle()

        let plans = bodies(transport, HogClient.identifyPath).map { ($0["attributes"] as? [String: String])?["plan"] }
        XCTAssertEqual(plans, ["pro", "team"])
    }

    // MARK: - What the settings' file says

    func testSettingsAreSureWhenTheirFileSaysSo() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("settings.plist")
        let store = DefaultsStore(suiteName: "dev.revenuehog.tests.\(UUID().uuidString)", file: file)
        XCTAssertTrue(store.isSure(of: "rh_anonymous_id"), "a new install has no file")

        try PropertyListSerialization.data(fromPropertyList: ["other": "x"], format: .binary, options: 0).write(to: file)
        XCTAssertTrue(store.isSure(of: "rh_anonymous_id"))

        try PropertyListSerialization.data(fromPropertyList: ["rh_anonymous_id": "$anon_x"], format: .binary, options: 0)
            .write(to: file)
        XCTAssertFalse(store.isSure(of: "rh_anonymous_id"), "it is there, and the settings do not know it yet")

        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)
        XCTAssertFalse(store.isSure(of: "rh_anonymous_id"))
    }

    #if os(macOS)
    /// A Mac's Keychain can be locked at any time, and its settings never are.
    func testAMacDoesNotWaitForItsKeychain() {
        XCTAssertEqual(KeychainStore.found(nothingBecauseOf: errSecInteractionNotAllowed), .unreadable)
        XCTAssertEqual(KeychainStore.found(nothingBecauseOf: errSecAuthFailed), .unreadable)
    }

    /// The login Keychain asks for a password when another app made the item.
    func testAMacKeepsTheInstallIDOutOfTheLoginKeychain() {
        // Always the same, because the system keeps an empty file under it.
        let service = "dev.revenuehog.tests"
        let store = KeychainStore(service: service)
        defer {
            store.set(nil, forKey: "rh_install_id")
            UserDefaults.standard.removePersistentDomain(forName: service)
        }
        XCTAssertEqual(store.find("rh_install_id", orKeep: "FIRST"), .value("FIRST"))
        XCTAssertEqual(store.find("rh_install_id", orKeep: "SECOND"), .value("FIRST"))
        let login: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
        ]
        XCTAssertEqual(SecItemCopyMatching(login as CFDictionary, nil), errSecItemNotFound)
    }

    /// These tests have no Keychain, like an app for the Mac that is not signed.
    func testWhatIsKeptIsFoundAgain() {
        let service = "dev.revenuehog.tests"
        let store = KeychainStore(service: service)
        defer {
            store.set(nil, forKey: "rh_message_keys")
            UserDefaults.standard.removePersistentDomain(forName: service)
        }
        XCTAssertTrue(store.keep("first", forKey: "rh_message_keys"))
        XCTAssertTrue(store.keep("second", forKey: "rh_message_keys"))
        XCTAssertEqual(store.find("rh_message_keys", orKeep: "fresh"), .value("second"))
        store.set(nil, forKey: "rh_message_keys")
        XCTAssertEqual(store.find("rh_message_keys", orKeep: "fresh"), .value("fresh"))
    }
    #endif
}
