import Foundation

/// Ends a client for good. From then on nothing of it goes out and nothing is
/// written down, also by work that was in the middle of something.
final class StopSwitch: @unchecked Sendable {
    /// Recursive, because changing the queue looks into the settings.
    private let lock = NSRecursiveLock()
    private var stopped = false

    var isStopped: Bool { lock.withLock { stopped } }

    /// Waits for a write under way, so whoever erases afterwards gets it too.
    func stop() { lock.withLock { stopped = true } }

    /// Nil once it was stopped.
    func unlessStopped<T>(_ work: () -> T) -> T? {
        lock.withLock { stopped ? nil : work() }
    }
}

/// Sends until the switch is used.
struct StoppableTransport: Transport {
    let inner: Transport
    let stopSwitch: StopSwitch

    func post(url: URL, body: Data, headers: [String: String]) async throws -> TransportResponse {
        guard !stopSwitch.isStopped else { throw URLError(.cancelled) }
        return try await inner.post(url: url, body: body, headers: headers)
    }

    func get(url: URL, headers: [String: String]) async throws -> TransportResponse {
        guard !stopSwitch.isStopped else { throw URLError(.cancelled) }
        return try await inner.get(url: url, headers: headers)
    }
}

/// Keeps things until the switch is used, and is empty after that.
struct StoppableStore: KeyValueStore {
    let inner: KeyValueStore
    let stopSwitch: StopSwitch

    func get(_ key: String) -> String? { stopSwitch.unlessStopped { inner.get(key) } ?? nil }

    func set(_ value: String?, forKey key: String) { stopSwitch.unlessStopped { inner.set(value, forKey: key) } }

    func find(_ key: String, orKeep fresh: String) -> Found {
        stopSwitch.unlessStopped { inner.find(key, orKeep: fresh) } ?? .unreadable
    }

    func keep(_ value: String, forKey key: String) -> Bool {
        stopSwitch.unlessStopped { inner.keep(value, forKey: key) } ?? false
    }

    func isSure(of key: String) -> Bool { stopSwitch.unlessStopped { inner.isSure(of: key) } ?? true }
}

/// An install that is not tracked: what an earlier client left on the device
/// goes, and the server hears once that there is such an install. It hears
/// nothing about it, and not why.
struct UntrackedInstall: Sendable {
    static let path = "/api/sdk/v1/untracked"

    private struct Payload: Encodable {
        let bundleId: String
        let platform: String
    }

    let baseURL: URL
    let bundleId: String
    let platform: String
    let log: Logger
    var transport: Transport = URLSessionTransport(session: Self.session)
    var store: KeyValueStore = DefaultsStore()
    var secureStore: KeyValueStore = KeychainStore()
    var queueDirectory = DiskQueue.standardDirectory
    /// Injectable, because tests share the Keychain and the files of the Mac.
    var forgetCapture: @Sendable () -> Void = { AutomaticCapture.forgetEverything() }

    init(options: Options, device: DeviceInfo = .current()) {
        baseURL = options.baseURL
        bundleId = device.bundleId
        platform = device.platform
        log = Logger(level: options.logLevel)
    }

    /// Takes everything off the device that the SDK keeps, except that the app
    /// switched automatic events off, and that the server knows of this install.
    func erase() {
        Storage.erase(store: store, secure: secureStore)
        DiskQueue(directory: queueDirectory).clear()
        Outbox(directory: queueDirectory).clear()
        forgetCapture()
    }

    /// One attempt. After a failure the next launch tries again.
    func report() async {
        // Before the first unlock nobody can say whether it was sent already.
        guard store.get(Self.sentKey) == nil, store.isSure(of: Self.sentKey) else { return }
        guard let body = try? Payloads.encoder.encode(Payload(bundleId: bundleId, platform: platform)) else { return }
        do {
            let response = try await transport.post(
                url: baseURL.appendingPathComponent(Self.path), body: body, headers: Self.headers
            )
            guard (200..<300).contains(response.status) else {
                log.debug("the count of untracked installs answered \(response.status), the next launch tries again")
                return
            }
            store.set("1", forKey: Self.sentKey)
        } catch {
            log.debug("the count of untracked installs was not reached, the next launch tries again")
        }
    }

    /// Apps for the Mac that are not in a sandbox have these settings in common.
    static let sentKey = DefaultsStore.ownName("rh_untracked_sent")

    /// The system would put in the name and version of the app and of the system,
    /// and the languages of the person. Saying something else is the only way to
    /// leave them out.
    static let headers = [
        "Content-Type": "application/json",
        "User-Agent": "RevenueHog",
        "Accept-Language": "*",
        SDKHeaderTransport.headerName: SDKHeaderTransport.headerValue,
    ]

    /// Takes no cookies along that the app has for the same server.
    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        return URLSession(configuration: configuration)
    }()
}
