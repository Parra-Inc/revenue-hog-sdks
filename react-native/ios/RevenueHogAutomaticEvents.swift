import Foundation
import UIKit

/// Connects `AutomaticCapture`, a copy of the Swift SDK's (see Capture/), with
/// JavaScript, for the `RevenueHogAttest` module. What it sees goes out as
/// device events, and so do the permission statuses, which JavaScript stores
/// next to everything else. The other end is src/capture.ts, which reads links
/// and notifications by itself: an app may have no scene to see them in.
///
/// One object belongs to one JavaScript. What outlives a reload is static.
@objc(RevenueHogAutomaticEvents)
public final class RevenueHogAutomaticEvents: NSObject {
    /// Whether this app and device are ones automatic events are recorded on.
    @objc public static var isSupported: Bool { AutomaticCapture.isSupported }

    /// Whether the app opens every web address, like a browser.
    @objc public static var isBrowser: Bool { !OwnSchemes.ofThisApp.isDisjoint(with: ["https", "http"]) }

    /// JavaScript says `configured` once the switches are read, a moment after
    /// `configure()`. After more than this nobody can tell any more whether
    /// somebody opened the app or it was started in the background.
    private static let patience: TimeInterval = 5

    /// Behind this are the static ones below and what JavaScript has asked for.
    private static let lock = NSLock()

    /// The capture is one per process, but a reload of JavaScript makes a new
    /// module, sometimes before the old one is told to stop.
    private static weak var current: RevenueHogAutomaticEvents?

    /// The `token` of the first JavaScript that was `configured`.
    private static var first: NSObject?

    private let token = NSObject()
    private let emit: (_ event: String, _ payload: Any) -> Void
    private var ownPages: [String] = []
    private var wantsLaunchTime = false

    /// `emit` sends a device event. It is called from any thread.
    @objc public init(emit: @escaping (_ event: String, _ payload: Any) -> Void) {
        self.emit = emit
    }

    /// An earlier JavaScript of this process was `configured`.
    @objc public var isReload: Bool {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        return Self.first != nil && Self.first !== token
    }

    /// Before `start`, which hands them on.
    @objc public func setOwnPages(_ pages: [String]) {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        ownPages = pages
    }

    /// `statuses` is what JavaScript was sent last, or `""`.
    @objc public func start(names: [String], methodWrapping: Bool, statuses: String) {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        Self.current = self
        wantsLaunchTime = names.contains(Self.launchTime)
        let emit = self.emit
        AutomaticCapture.shared.start(
            // The launch ends with `configure()` here, and not when the app is active.
            names: Set(names).subtracting([Self.launchTime]),
            methodWrapping: methodWrapping,
            ownPages: ownPages,
            statuses: (try? JSONDecoder().decode([String: String].self, from: Data(statuses.utf8))) ?? [:],
            saveStatuses: { statuses in
                guard let json = try? JSONEncoder().encode(statuses) else { return }
                emit("RevenueHogPermissionStatuses", String(decoding: json, as: UTF8.self))
            },
            note: { fact, at in
                // The others were not asked for.
                if case .widgets(let count) = fact { Self.tell("rh_widgets", ["count": count], at: at, by: emit) }
            },
            report: { name, properties, at in Self.tell(name, properties, at: at, by: emit) }
        )
    }

    /// JavaScript called `configure()` at `at`, in milliseconds, and has said
    /// what to watch for. The first one of a process learns how long the launch
    /// took, if somebody opened the app.
    @objc public func configured(at: Double) {
        Self.lock.lock()
        let isFirst = Self.first == nil
        if isFirst { Self.first = token }
        let isWanted = isFirst && wantsLaunchTime
        Self.lock.unlock()
        guard isWanted else { return }
        let end = Date(timeIntervalSince1970: at / 1000)
        let emit = self.emit
        DispatchQueue.main.async {
            guard UIApplication.shared.applicationState != .background,
                  abs(end.timeIntervalSinceNow) < Self.patience, let time = LaunchTime.once(at: end)
            else { return }
            Self.tell(Self.launchTime, ["ms": time], at: end, by: emit)
        }
    }

    /// Forgets nothing: another `configure()` or another JavaScript carries on
    /// from here.
    @objc public func stop() {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard Self.current === self else { return }
        Self.current = nil
        AutomaticCapture.shared.stop(forget: false)
    }

    private static let launchTime = "rh_launch_time"

    private static func tell(
        _ name: String, _ properties: [String: Any], at: Date, by emit: (_ event: String, _ payload: Any) -> Void
    ) {
        emit("RevenueHogAutomaticEvent", [
            "name": name,
            "properties": properties,
            "at": (at.timeIntervalSince1970 * 1000).rounded(),
        ] as [String: Any])
    }
}
