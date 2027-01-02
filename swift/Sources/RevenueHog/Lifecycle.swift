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

/// The app lifecycle signals the SDK listens for.
enum Lifecycle {
    /// Registers for the signals and passes them on to `client`. The caller
    /// keeps what is returned and unregisters it.
    static func observe(for client: HogClient) -> [NSObjectProtocol] {
        var observers: [NSObjectProtocol] = []
        // No queue: a signal arrives where the system posts it, on the main
        // thread, and before the app can be suspended.
        func on(_ name: Notification.Name?, _ work: @escaping @Sendable () -> Void) {
            guard let name else { return }
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { _ in work() })
        }
        on(didBecomeActive) {
            let at = Date()
            Task { await client.lookForUnlock(isActive: true) }
            client.mailbox.post { await client.cameToForeground(at: at) }
            // The purchase sheet is one of the things the app comes back from.
            Task { await client.lookForPurchasesSoon() }
            // An app left in the background overnight never relaunches, so the
            // launch ping alone would miss the next day. The once-per-UTC-day
            // guard makes every other activation a no-op.
            Task { await client.sendDailyOpen() }
            Task { await client.lookForMessages() }
        }
        #if canImport(UIKit) && !os(watchOS)
        on(UIApplication.willEnterForegroundNotification) {
            let at = Date()
            client.mailbox.post { await client.cameToForeground(at: at) }
        }
        on(UIApplication.didEnterBackgroundNotification) {
            let at = Date()
            let time = BackgroundTime()
            client.mailbox.post {
                await client.wentToBackground(at: at)
                // Not in the mailbox, which must not wait for the network.
                Task {
                    // The last chance for what was bought a moment ago. It
                    // must not hold up the rest.
                    await firstResult(within: 2) { await client.lookForPurchases() }
                    await client.flushAll()
                    time.end()
                }
            }
        }
        on(UIApplication.protectedDataDidBecomeAvailableNotification) {
            Task { await client.lookForUnlock() }
        }
        #elseif canImport(AppKit)
        // A purchase sheet can belong to a window, and the app stays active.
        on(NSWindow.didEndSheetNotification) { Task { await client.lookForPurchasesSoon() } }
        on(NSApplication.didResignActiveNotification) { Task { await client.lookForPurchases() } }
        #elseif canImport(WatchKit)
        on(WKExtension.applicationWillResignActiveNotification) { Task { await client.lookForPurchases() } }
        #endif
        return observers
    }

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

    /// Posted when the app stops being the one in front.
    static var willResignActive: Notification.Name? {
        #if canImport(UIKit) && !os(watchOS)
        return UIApplication.willResignActiveNotification
        #elseif canImport(AppKit)
        return NSApplication.didResignActiveNotification
        #elseif canImport(WatchKit)
        return WKExtension.applicationWillResignActiveNotification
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

#if canImport(UIKit) && !os(watchOS)
/// Time from the system to finish sending after the app went to the
/// background. Without it the app is suspended within moments, and what was
/// recorded last waits for the next launch.
final class BackgroundTime: @unchecked Sendable {
    private let application: UIApplication
    private let lock = NSLock()
    private var task = UIBackgroundTaskIdentifier.invalid

    /// Asks for it. On the main thread, before the signal that the app is in
    /// the background has been answered.
    init() {
        application = UIApplication.shared
        let task = application.beginBackgroundTask(withName: "RevenueHog") { [weak self] in self?.end() }
        lock.lock()
        self.task = task
        lock.unlock()
    }

    /// Gives the time back, from any thread. The system kills an app that
    /// keeps it too long.
    func end() {
        lock.lock()
        let task = self.task
        self.task = .invalid
        lock.unlock()
        if task != .invalid { application.endBackgroundTask(task) }
    }
}
#endif
