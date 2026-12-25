import Foundation

/// Something that went wrong, in the few words that are sent. Where in the
/// code it happened is not looked at.
struct Trouble: Equatable {
    static let names = ["rh_app_crashed", "rh_app_hung", "rh_app_out_of_memory"]

    var name: String
    var version: String?
    var seconds: Double?

    static func crash(version: String?) -> Trouble { Trouble(name: names[0], version: cleaned(version)) }

    /// How long the app stood still, in seconds and tenths.
    static func hang(version: String?, seconds: Double) -> Trouble {
        let isKnown = seconds.isFinite && seconds >= 0
        return Trouble(
            name: names[1], version: cleaned(version),
            seconds: isKnown ? (min(seconds, 600) * 10).rounded() / 10 : nil
        )
    }

    static func outOfMemory(version: String?) -> Trouble { Trouble(name: names[2], version: cleaned(version)) }

    private static func cleaned(_ version: String?) -> String? {
        guard let version, (1...40).contains(version.count), version.allSatisfy({ (" "..."~").contains($0) })
        else { return nil }
        return version
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import MetricKit

/// Reads the system's own reports. It hands each one to everybody who asked,
/// so nobody else goes without. A crash or a hang comes with the next launch,
/// and what happened to the memory once a day.
final class StabilityWatch: NSObject, MXMetricManagerSubscriber {
    static let shared = StabilityWatch()

    private let lock = NSLock()
    private var isOn = false

    /// Adding the same one twice would bring everything twice.
    func turn(on: Bool) {
        lock.lock()
        defer { lock.unlock() }
        guard on != isOn else { return }
        isOn = on
        if on { MXMetricManager.shared.add(self) } else { MXMetricManager.shared.remove(self) }
    }

    func didReceive(_ payloads: [MXMetricPayload]) {
        guard #available(iOS 14.0, *) else { return }
        for payload in payloads { AutomaticCapture.shared.found(Self.troubles(in: payload), at: payload.timeStampEnd) }
    }

    @available(iOS 14.0, *)
    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        for payload in payloads { AutomaticCapture.shared.found(Self.troubles(in: payload), at: payload.timeStampEnd) }
    }

    @available(iOS 14.0, *)
    static func troubles(in payload: MXDiagnosticPayload) -> [Trouble] {
        let crashes = payload.crashDiagnostics ?? []
        let hangs = payload.hangDiagnostics ?? []
        return crashes.map { .crash(version: $0.applicationVersion) } + hangs.map {
            .hang(version: $0.applicationVersion, seconds: $0.hangDuration.converted(to: .seconds).value)
        }
    }

    /// Only while somebody was looking at the app. In the background the system
    /// ends apps for the memory all the time.
    @available(iOS 14.0, *)
    static func troubles(in payload: MXMetricPayload) -> [Trouble] {
        let ends = payload.applicationExitMetrics?.foregroundExitData.cumulativeMemoryResourceLimitExitCount ?? 0
        let version = payload.includesMultipleApplicationVersions ? nil : payload.latestApplicationVersion
        return Array(repeating: .outOfMemory(version: version), count: min(ends, 50))
    }
}

extension AutomaticCapture {
    // MARK: - Stability

    func found(_ troubles: [Trouble], at: Date) {
        for trouble in troubles {
            var properties: [String: any Sendable] = [:]
            properties["version"] = trouble.version
            properties["seconds"] = trouble.seconds
            tell(trouble.name, properties, at: at)
        }
    }
}
#endif
