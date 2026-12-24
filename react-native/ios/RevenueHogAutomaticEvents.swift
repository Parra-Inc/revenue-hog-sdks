import Foundation

/// Connects `AutomaticCapture`, a copy of the Swift SDK's (see Capture/), with
/// JavaScript, for the `RevenueHogAttest` module. What it sees goes out as
/// device events, and so do the permission statuses, which JavaScript stores
/// next to everything else. The other end is src/capture.ts.
@objc(RevenueHogAutomaticEvents)
public final class RevenueHogAutomaticEvents: NSObject {
    /// Whether this app and device are ones automatic events are recorded on.
    @objc public static var isSupported: Bool { AutomaticCapture.isSupported }

    /// The capture is one per process, but a reload of JavaScript makes a new
    /// module, sometimes before the old one is told to stop.
    private static let lock = NSLock()
    private static weak var current: RevenueHogAutomaticEvents?

    private let emit: (_ event: String, _ payload: Any) -> Void

    /// `emit` sends a device event. It is called from any thread.
    @objc public init(emit: @escaping (_ event: String, _ payload: Any) -> Void) {
        self.emit = emit
    }

    /// `statuses` is what JavaScript was sent last, or `""`.
    @objc public func start(names: [String], methodWrapping: Bool, statuses: String) {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        Self.current = self
        let emit = self.emit
        AutomaticCapture.shared.start(
            names: Set(names),
            methodWrapping: methodWrapping,
            statuses: (try? JSONDecoder().decode([String: String].self, from: Data(statuses.utf8))) ?? [:],
            saveStatuses: { statuses in
                guard let json = try? JSONEncoder().encode(statuses) else { return }
                emit("RevenueHogPermissionStatuses", String(decoding: json, as: UTF8.self))
            },
            report: { name, properties, at in
                emit("RevenueHogAutomaticEvent", [
                    "name": name,
                    "properties": properties,
                    "at": (at.timeIntervalSince1970 * 1000).rounded(),
                ] as [String: Any])
            }
        )
    }

    @objc public func stop() {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard Self.current === self else { return }
        Self.current = nil
        AutomaticCapture.shared.stop()
    }
}
