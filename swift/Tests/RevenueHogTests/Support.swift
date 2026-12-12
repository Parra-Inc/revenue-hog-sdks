import Foundation
@testable import RevenueHog

/// In-memory KeyValueStore so tests never touch UserDefaults or Keychain.
final class MemoryStore: KeyValueStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String] = [:]

    func get(_ key: String) -> String? {
        lock.lock(); defer { lock.unlock() }
        return values[key]
    }

    func set(_ value: String?, forKey key: String) {
        lock.lock(); defer { lock.unlock() }
        values[key] = value
    }
}

struct RecordedRequest {
    let url: URL
    let body: Data
    let headers: [String: String]
    var method = "POST"

    var json: [String: Any] {
        (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
    }
}

/// Scriptable transport. Responses are consumed in order; once the script
/// runs dry every request succeeds with 200 and an empty body.
final class MockTransport: Transport, @unchecked Sendable {
    enum Response {
        case status(Int)
        case json(Int, String)
        case networkError
        /// Never answers (until task cancellation): the slow-network case
        /// the paywall timeout races against.
        case hang
    }

    private let lock = NSLock()
    private var script: [Response]
    private(set) var requests: [RecordedRequest] = []

    init(script: [Response] = []) {
        self.script = script
    }

    var recorded: [RecordedRequest] {
        lock.lock(); defer { lock.unlock() }
        return requests
    }

    func post(url: URL, body: Data, headers: [String: String]) async throws -> TransportResponse {
        switch record(RecordedRequest(url: url, body: body, headers: headers)) {
        case .status(let code): return TransportResponse(status: code, body: Data())
        case .json(let code, let json): return TransportResponse(status: code, body: Data(json.utf8))
        case .networkError: throw URLError(.notConnectedToInternet)
        case .hang:
            try await Task.sleep(nanoseconds: 30_000_000_000)
            throw URLError(.timedOut)
        }
    }

    func get(url: URL, headers: [String: String]) async throws -> TransportResponse {
        try await post(url: url, body: Data(), headers: headers, method: "GET")
    }

    private func post(url: URL, body: Data, headers: [String: String], method: String) async throws -> TransportResponse {
        switch record(RecordedRequest(url: url, body: body, headers: headers, method: method)) {
        case .status(let code): return TransportResponse(status: code, body: Data())
        case .json(let code, let json): return TransportResponse(status: code, body: Data(json.utf8))
        case .networkError: throw URLError(.notConnectedToInternet)
        case .hang:
            try await Task.sleep(nanoseconds: 30_000_000_000)
            throw URLError(.timedOut)
        }
    }

    private func record(_ request: RecordedRequest) -> Response {
        lock.lock(); defer { lock.unlock() }
        requests.append(request)
        return script.isEmpty ? .status(200) : script.removeFirst()
    }
}

/// A transport that answers 200 after running `onPost`, while the caller is
/// still waiting on the response: the window in which the actor's other work
/// interleaves with a delivery.
final class HookTransport: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var requests: [RecordedRequest] = []
    var onPost: @Sendable (RecordedRequest) async -> Void = { _ in }

    var recorded: [RecordedRequest] {
        lock.lock(); defer { lock.unlock() }
        return requests
    }

    func post(url: URL, body: Data, headers: [String: String]) async throws -> TransportResponse {
        let request = RecordedRequest(url: url, body: body, headers: headers)
        record(request)
        await onPost(request)
        return TransportResponse(status: 200, body: Data())
    }

    func get(url: URL, headers: [String: String]) async throws -> TransportResponse {
        record(RecordedRequest(url: url, body: Data(), headers: headers, method: "GET"))
        return TransportResponse(status: 200, body: Data())
    }

    private func record(_ request: RecordedRequest) {
        lock.lock(); defer { lock.unlock() }
        requests.append(request)
    }
}

/// Holds whoever waits on it until it is opened: a delivery kept in flight
/// while a test does something else.
final class Gate: @unchecked Sendable {
    private let lock = NSLock()
    private var isOpen = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            lock.lock()
            if isOpen {
                lock.unlock()
                continuation.resume()
            } else {
                waiters.append(continuation)
                lock.unlock()
            }
        }
    }

    func open() {
        lock.lock()
        isOpen = true
        let waiting = waiters
        waiters = []
        lock.unlock()
        waiting.forEach { $0.resume() }
    }
}

/// A task started from inside a transport hook, kept so the test can wait for it.
final class TaskBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Task<Void, Never>?

    var task: Task<Void, Never>? {
        get { lock.lock(); defer { lock.unlock() }; return stored }
        set { lock.lock(); stored = newValue; lock.unlock() }
    }
}

/// Scriptable AttestService. Results are consumed in order; once a script
/// runs dry, calls succeed with generated defaults.
final class FakeAttestService: AttestService, @unchecked Sendable {
    private let lock = NSLock()
    var supported = true
    /// When true, `attestKey` never returns (simulates slow enrollment).
    var hangs = false
    var generateKeyResults: [Result<String, Error>] = []
    var attestKeyResults: [Result<Data, Error>] = []
    private(set) var generateKeyCalls = 0
    private(set) var attestKeyCalls: [(keyId: String, clientDataHash: Data)] = []

    var isSupported: Bool { supported }

    func generateKey() async throws -> String {
        try nextKeyResult().get()
    }

    func attestKey(_ keyId: String, clientDataHash: Data) async throws -> Data {
        if hangs {
            try? await Task.sleep(nanoseconds: 10_000_000_000)
        }
        return try nextAttestResult(keyId: keyId, clientDataHash: clientDataHash).get()
    }

    private func nextKeyResult() -> Result<String, Error> {
        lock.lock(); defer { lock.unlock() }
        generateKeyCalls += 1
        return generateKeyResults.isEmpty
            ? .success("key_\(generateKeyCalls)")
            : generateKeyResults.removeFirst()
    }

    private func nextAttestResult(keyId: String, clientDataHash: Data) -> Result<Data, Error> {
        lock.lock(); defer { lock.unlock() }
        attestKeyCalls.append((keyId, clientDataHash))
        return attestKeyResults.isEmpty
            ? .success(Data("fake-attestation".utf8))
            : attestKeyResults.removeFirst()
    }
}

enum TestSupport {
    static func tempDirectory() -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("rh-tests-\(UUID().uuidString)", isDirectory: true)
    }

    /// A secure store that already holds a device token, so tests not
    /// about enrollment skip it entirely.
    static func enrolledSecureStore(token: String = "dt_test_123") -> MemoryStore {
        let store = MemoryStore()
        store.set(token, forKey: "rh_device_token")
        return store
    }

    static func makeClient(
        transport: Transport,
        store: KeyValueStore = MemoryStore(),
        secureStore: KeyValueStore = enrolledSecureStore(),
        attestService: AttestService = FakeAttestService(),
        queueDirectory: URL = tempDirectory(),
        isSimulator: Bool = false,
        enrollmentWait: TimeInterval = 5,
        paywallTimeout: TimeInterval = 5,
        now: @escaping @Sendable () -> Date = { Date() },
        options: Options = Options(baseURL: URL(string: "https://example.test")!, logLevel: .silent),
        adServicesToken: @escaping @Sendable () async -> String? = { nil },
        storefront: @escaping @Sendable () async -> String? = { nil },
        legacyAdServicesFlag: @escaping @Sendable (String) -> Bool = { _ in false },
        eventFlushDelay: TimeInterval = 3_600,
        storeEnvironmentSource: @escaping @Sendable () async -> String? = { nil },
        openContext: @escaping @Sendable () async -> OpenContext = { OpenContext() },
        device: DeviceInfo = DeviceInfo(
            bundleId: "com.example.app",
            platform: "ios",
            osVersion: "17.0.0",
            deviceModel: "iPhone15,2",
            locale: "en_US",
            appVersion: "2.1.0"
        ),
        isForeground: @escaping @Sendable () async -> Bool = { true }
    ) -> HogClient {
        HogClient(
            options: options,
            transport: transport,
            store: store,
            secureStore: secureStore,
            attestService: attestService,
            queueDirectory: queueDirectory,
            device: device,
            isSimulator: isSimulator,
            enrollmentWait: enrollmentWait,
            paywallTimeout: paywallTimeout,
            now: now,
            backoff: { _ in 0 },
            adServicesToken: adServicesToken,
            storefront: storefront,
            legacyAdServicesFlag: legacyAdServicesFlag,
            eventFlushDelay: eventFlushDelay,
            storeEnvironmentSource: storeEnvironmentSource,
            openContext: openContext,
            isForeground: isForeground
        )
    }
}
