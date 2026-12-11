import Foundation

#if canImport(UIKit) && !os(watchOS)
import UIKit
#elseif canImport(AppKit)
import AppKit
#elseif canImport(WatchKit)
import WatchKit
#endif

/// When the open ping for a new UTC day goes out to an app that is still in
/// the foreground. A session that runs across UTC midnight never becomes
/// active again, so without it the person would count on the first day only
/// (UTC midnight is late afternoon in the Americas).
enum DayRollover {
    /// At least a minute past midnight, so a device clock running slightly
    /// fast still lands on the server's new day.
    static let minimumDelay: TimeInterval = 60
    /// Spread over four more minutes so every open app does not ping at once.
    static let spread: TimeInterval = 240

    /// Seconds from `now` until the next UTC day begins.
    static func secondsUntilNextUTCDay(from now: Date) -> TimeInterval {
        let day: TimeInterval = 86_400
        let into = now.timeIntervalSince1970.truncatingRemainder(dividingBy: day)
        return day - (into < 0 ? into + day : into)
    }

    /// Seconds to wait before the next rollover ping. `jitter` is 0..<1.
    static func delay(from now: Date, jitter: Double = Double.random(in: 0..<1)) -> TimeInterval {
        secondsUntilNextUTCDay(from: now) + minimumDelay + jitter * spread
    }
}

/// The one app lifecycle signal the SDK listens for.
enum Lifecycle {
    /// Posted each time the app becomes active: at launch and on every
    /// return from the background. Nil on platforms without one.
    static var didBecomeActive: Notification.Name? {
        #if canImport(UIKit) && !os(watchOS)
        return UIApplication.didBecomeActiveNotification
        #elseif canImport(AppKit)
        return NSApplication.didBecomeActiveNotification
        #elseif canImport(WatchKit)
        return WKExtension.applicationDidBecomeActiveNotification
        #else
        return nil
        #endif
    }

    /// Whether the person has the app in the foreground right now. False
    /// during a background launch (background refresh, a silent push, a
    /// notification action handled in the background) and in app
    /// extensions. True on platforms with no lifecycle signal, where every
    /// launch is a foreground one.
    @MainActor
    static func isActive() -> Bool {
        #if canImport(UIKit) && !os(watchOS)
        // UIApplication.shared does not exist in an app extension.
        guard !Bundle.main.bundlePath.hasSuffix(".appex") else { return false }
        return UIApplication.shared.applicationState == .active
        #elseif canImport(AppKit)
        return NSApplication.shared.isActive
        #elseif canImport(WatchKit)
        return WKExtension.shared().applicationState == .active
        #else
        return true
        #endif
    }
}
