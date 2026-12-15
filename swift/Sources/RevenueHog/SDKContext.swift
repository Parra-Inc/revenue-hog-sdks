import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(UserNotifications)
import UserNotifications
#endif

extension RevenueHog {
    /// This SDK's version. Every request carries it as
    /// `X-RevenueHog-SDK: swift/<version>`, so the server can tell which SDK
    /// release an app runs. `scripts/check-versions.sh` keeps it in step
    /// with the Android and React Native SDKs.
    public static let sdkVersion = "0.10.0"
}

/// Adds the SDK header to every request, whichever code path sends it, so no
/// endpoint can be reached without it.
struct SDKHeaderTransport: Transport {
    static let headerName = "X-RevenueHog-SDK"
    static let headerValue = "swift/\(RevenueHog.sdkVersion)"

    let inner: Transport

    func post(url: URL, body: Data, headers: [String: String]) async throws -> TransportResponse {
        try await inner.post(url: url, body: body, headers: Self.tagged(headers))
    }

    func get(url: URL, headers: [String: String]) async throws -> TransportResponse {
        try await inner.get(url: url, headers: Self.tagged(headers))
    }

    static func tagged(_ headers: [String: String]) -> [String: String] {
        var out = headers
        out[headerName] = headerValue
        return out
    }
}

/// Open ping context that has to be read asynchronously or on the main
/// actor. Every field is optional: unknown values are omitted from the ping.
struct OpenContext: Sendable, Equatable {
    var storefront: String?
    var pushPermission: String?
    var deviceClass: String?
}

/// Pure mappings from platform values to the strings the server expects.
/// Kept free of UIKit and StoreKit so they are testable on any host.
enum ContextMappers {
    enum Idiom: Sendable {
        case phone, pad, mac, tv, carPlay, vision, watch, unspecified
    }

    /// `phone`, `tablet`, `mac`, `tv`, `vision` or `watch`. An iPhone or iPad
    /// app running on a Mac reports `mac`. Nil when the idiom says nothing
    /// useful (CarPlay, unspecified).
    static func deviceClass(idiom: Idiom, runningOnMac: Bool) -> String? {
        if runningOnMac { return "mac" }
        switch idiom {
        case .phone: return "phone"
        case .pad: return "tablet"
        case .mac: return "mac"
        case .tv: return "tv"
        case .vision: return "vision"
        case .watch: return "watch"
        case .carPlay, .unspecified: return nil
        }
    }

    /// UNAuthorizationStatus raw values: 0 not determined, 1 denied,
    /// 2 authorized, 3 provisional, 4 ephemeral.
    static func pushPermission(rawStatus: Int) -> String? {
        switch rawStatus {
        case 0: return "notDetermined"
        case 1: return "denied"
        case 2: return "authorized"
        case 3: return "provisional"
        case 4: return "ephemeral"
        default: return nil
        }
    }

    /// Where the install came from, read off the StoreKit environment the
    /// SDK already resolves: App Store, TestFlight or an Xcode build.
    static func installSource(environment: String?) -> String? {
        switch environment {
        case "Production": return "app_store"
        case "Sandbox": return "testflight"
        case "Xcode": return "xcode"
        default: return nil
        }
    }

    /// Nil for nil, empty or whitespace-only values: the ping never sends
    /// an empty string.
    static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else { return nil }
        return trimmed
    }
}

/// Default readers for the asynchronous open ping context.
enum OpenContextSource {
    /// Push permission and device class. Storefront comes from the client's
    /// own storefront reader, shared with AdServices.
    @Sendable static func current() async -> OpenContext {
        let deviceClass = await MainActor.run { currentDeviceClass() }
        let push = await pushPermission()
        return OpenContext(storefront: nil, pushPermission: push, deviceClass: deviceClass)
    }

    @MainActor static func currentDeviceClass() -> String? {
        #if os(macOS)
        return "mac"
        #elseif os(watchOS)
        return "watch"
        #elseif os(tvOS)
        return "tv"
        #elseif os(visionOS)
        return "vision"
        #elseif canImport(UIKit)
        let info = ProcessInfo.processInfo
        let onMac = info.isiOSAppOnMac || info.isMacCatalystApp
        let idiom: ContextMappers.Idiom
        switch UIDevice.current.userInterfaceIdiom {
        case .phone: idiom = .phone
        case .pad: idiom = .pad
        case .mac: idiom = .mac
        case .tv: idiom = .tv
        case .carPlay: idiom = .carPlay
        default:
            if #available(iOS 17.0, *), UIDevice.current.userInterfaceIdiom == .vision {
                idiom = .vision
            } else {
                idiom = .unspecified
            }
        }
        return ContextMappers.deviceClass(idiom: idiom, runningOnMac: onMac)
        #else
        return nil
        #endif
    }

    /// Reads the notification authorization without ever prompting.
    static func pushPermission() async -> String? {
        #if canImport(UserNotifications)
        // UNUserNotificationCenter raises outside an app bundle (command line
        // tools, the test runner), so only ask from inside one.
        let ext = Bundle.main.bundleURL.pathExtension
        guard ext == "app" || ext == "appex" else { return nil }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return ContextMappers.pushPermission(rawStatus: settings.authorizationStatus.rawValue)
        #else
        return nil
        #endif
    }
}

/// Runs `work` and returns its result, or nil if it has not finished within
/// `seconds`. The work keeps running in the background when time runs out;
/// the caller just stops waiting for it.
func firstResult<T: Sendable>(
    within seconds: TimeInterval,
    _ work: @escaping @Sendable () async -> T
) async -> T? {
    let once = ResumeOnce<T?>()
    return await withCheckedContinuation { (continuation: CheckedContinuation<T?, Never>) in
        once.set(continuation)
        Task.detached(priority: .utility) { once.resume(await work()) }
        Task.detached {
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            once.resume(nil)
        }
    }
}

/// Resumes a continuation exactly once, whichever caller gets there first.
private final class ResumeOnce<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Never>?
    private var pending: T?
    private var resolved = false

    func set(_ continuation: CheckedContinuation<T, Never>) {
        lock.lock()
        if resolved, let value = pending {
            lock.unlock()
            continuation.resume(returning: value)
            return
        }
        self.continuation = continuation
        lock.unlock()
    }

    func resume(_ value: T) {
        lock.lock()
        guard !resolved else { lock.unlock(); return }
        resolved = true
        if let continuation {
            self.continuation = nil
            lock.unlock()
            continuation.resume(returning: value)
        } else {
            pending = value
            lock.unlock()
        }
    }
}
