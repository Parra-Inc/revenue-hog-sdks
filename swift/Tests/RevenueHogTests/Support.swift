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

    /// What the next launch finds when the app ends now.
    func copy() -> MemoryStore {
        lock.lock(); defer { lock.unlock() }
        let copy = MemoryStore()
        copy.values = values
        return copy
    }
}

/// Remembers what the store held after each write.
final class WatchedStore: KeyValueStore, @unchecked Sendable {
    private let store: MemoryStore
    var moments: [MemoryStore] = []

    init(_ store: MemoryStore) { self.store = store }

    func get(_ key: String) -> String? { store.get(key) }

    func set(_ value: String?, forKey key: String) {
        store.set(value, forKey: key)
        moments.append(store.copy())
    }
}

/// Storage that has stopped taking anything in: every write is lost, and reads
/// go on as if nothing had happened.
final class StuckStore: KeyValueStore, @unchecked Sendable {
    private let store: KeyValueStore
    private let lock = NSLock()
    private var isStuck = true

    init(_ store: KeyValueStore) { self.store = store }

    func letGo() {
        lock.lock(); defer { lock.unlock() }
        isStuck = false
    }

    func get(_ key: String) -> String? { store.get(key) }

    func set(_ value: String?, forKey key: String) {
        lock.lock(); defer { lock.unlock() }
        if !isStuck { store.set(value, forKey: key) }
    }
}

/// Storage of a device that nobody has unlocked since it started: it answers
/// nothing and takes nothing. After `unlock()` everything is there again.
final class LockedStore: KeyValueStore, @unchecked Sendable {
    let store: MemoryStore
    private let lock = NSLock()
    private var isLocked = true
    private let answer: Found

    init(_ store: MemoryStore, answer: Found = .locked) {
        self.store = store
        self.answer = answer
    }

    func unlock() {
        lock.lock(); defer { lock.unlock() }
        isLocked = false
    }

    private var opened: MemoryStore? {
        lock.lock(); defer { lock.unlock() }
        return isLocked ? nil : store
    }

    func get(_ key: String) -> String? { opened?.get(key) }
    func set(_ value: String?, forKey key: String) { opened?.set(value, forKey: key) }
    func find(_ key: String, orKeep fresh: String) -> Found { opened?.find(key, orKeep: fresh) ?? answer }
    func isSure(of key: String) -> Bool { opened != nil }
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
        /// With a `Retry-After` in seconds.
        case wait(Int, TimeInterval)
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
        case .wait(let code, let seconds):
            return TransportResponse(status: code, body: Data(), retryAfter: seconds)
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
        case .wait(let code, let seconds):
            return TransportResponse(status: code, body: Data(), retryAfter: seconds)
        case .networkError: throw URLError(.notConnectedToInternet)
        case .hang:
            try await Task.sleep(nanoseconds: 30_000_000_000)
            throw URLError(.timedOut)
        }
    }

    private func record(_ request: RecordedRequest) -> Response {
        lock.lock(); defer { lock.unlock() }
        precondition(requests.count < TestSupport.farTooMany, "requests without an end")
        requests.append(request)
        return script.isEmpty ? .status(200) : script.removeFirst()
    }
}

/// A transport that answers 200 after running `onPost`, while the caller is
/// still waiting on the response: the window in which the actor's other work
/// interleaves with a delivery. What the hook throws is the answer instead: a
/// `Status`, or an error of the network.
final class HookTransport: Transport, @unchecked Sendable {
    struct Status: Error { let code: Int }

    private let lock = NSLock()
    private var requests: [RecordedRequest] = []
    private var hook: @Sendable (RecordedRequest) async throws -> Void = { _ in }

    /// Can change while requests are under way.
    var onPost: @Sendable (RecordedRequest) async throws -> Void {
        get { lock.lock(); defer { lock.unlock() }; return hook }
        set { lock.lock(); hook = newValue; lock.unlock() }
    }

    var recorded: [RecordedRequest] {
        lock.lock(); defer { lock.unlock() }
        return requests
    }

    func post(url: URL, body: Data, headers: [String: String]) async throws -> TransportResponse {
        let request = RecordedRequest(url: url, body: body, headers: headers)
        record(request)
        do {
            try await onPost(request)
        } catch let answer as Status {
            return TransportResponse(status: answer.code, body: Data())
        }
        return TransportResponse(status: 200, body: Data())
    }

    func get(url: URL, headers: [String: String]) async throws -> TransportResponse {
        record(RecordedRequest(url: url, body: Data(), headers: headers, method: "GET"))
        return TransportResponse(status: 200, body: Data())
    }

    private func record(_ request: RecordedRequest) {
        lock.lock(); defer { lock.unlock() }
        precondition(requests.count < TestSupport.farTooMany, "requests without an end")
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

/// Stands in for the system: remembers what the client wants to hear about,
/// and tells it what the test wants to have happened.
final class FakeCapture: AutomaticCapturing, @unchecked Sendable {
    private let lock = NSLock()
    private var prepared: Set<String>?
    private var watched: Set<String>?
    private var wrapping: Bool?
    private var pages: [String] = []
    private var before: [String: String] = [:]
    private var stopped = 0
    private var saveStatuses: (@Sendable ([String: String]) -> Void)?
    private var note: AutomaticCapture.Note?
    private var report: AutomaticCapture.Report?

    /// The names it was prepared for, before it was started.
    var preparedNames: Set<String>? { lock.lock(); defer { lock.unlock() }; return prepared }
    /// The names it was asked for. Nil while it is stopped.
    var names: Set<String>? { lock.lock(); defer { lock.unlock() }; return watched }
    var methodWrapping: Bool? { lock.lock(); defer { lock.unlock() }; return wrapping }
    var ownPages: [String] { lock.lock(); defer { lock.unlock() }; return pages }
    /// The permission statuses it was started with.
    var statuses: [String: String] { lock.lock(); defer { lock.unlock() }; return before }
    /// How often it was stopped.
    var stops: Int { lock.lock(); defer { lock.unlock() }; return stopped }

    func prepare(names: Set<String>, methodWrapping: Bool) {
        lock.lock()
        defer { lock.unlock() }
        prepared = names
        wrapping = methodWrapping
    }

    func start(
        names: Set<String>, methodWrapping: Bool, ownPages: [String], statuses: [String: String],
        saveStatuses: @escaping @Sendable ([String: String]) -> Void,
        note: @escaping AutomaticCapture.Note, report: @escaping AutomaticCapture.Report
    ) {
        lock.lock()
        defer { lock.unlock() }
        watched = names
        wrapping = methodWrapping
        pages = ownPages
        before = statuses
        self.saveStatuses = saveStatuses
        self.note = note
        self.report = report
    }

    func stop() {
        lock.lock()
        defer { lock.unlock() }
        watched = nil
        stopped += 1
        saveStatuses = nil
        note = nil
        report = nil
    }

    func notes(_ fact: DailyFact, at: Date) {
        lock.lock()
        let note = note
        lock.unlock()
        note?(fact, at)
    }

    func happens(_ name: String, _ properties: [String: any Sendable] = [:], at: Date) {
        lock.lock()
        let report = report
        lock.unlock()
        report?(name, properties, at)
    }

    func finds(_ statuses: [String: String]) {
        lock.lock()
        let save = saveStatuses
        lock.unlock()
        save?(statuses)
    }
}

enum TestSupport {
    /// No test sends this many requests. A loop that never ends stops the test
    /// run here, before it has used up the memory of the machine.
    static let farTooMany = 10_000

    static func date(_ iso: String) -> Date { ISO8601DateFormatter().date(from: iso)! }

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
        storePurchases: @escaping @Sendable () async -> [StorePurchase] = { [] },
        openContext: @escaping @Sendable () async -> OpenContext = { OpenContext() },
        device: DeviceInfo = DeviceInfo(
            bundleId: "com.example.app",
            platform: "ios",
            osVersion: "17.0.0",
            deviceModel: "iPhone15,2",
            locale: "en_US",
            appVersion: "2.1.0"
        ),
        isForeground: @escaping @Sendable () async -> Bool = { true },
        messageHub: MessageHub = MessageHub(),
        capture: AutomaticCapturing = FakeCapture(),
        recordsAutomaticEvents: Bool = false,
        sessionProcess: SessionProcess = SessionProcess(),
        guestAccount: @escaping @Sendable (String) -> Bool? = { _ in nil },
        log: Logger? = nil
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
            storePurchases: storePurchases,
            openContext: openContext,
            isForeground: isForeground,
            guestAccount: guestAccount,
            capture: capture,
            recordsAutomaticEvents: recordsAutomaticEvents,
            sessionProcess: sessionProcess,
            messageHub: messageHub,
            log: log
        )
    }
}
