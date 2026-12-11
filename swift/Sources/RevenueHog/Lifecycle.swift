import Foundation

#if canImport(UIKit) && !os(watchOS)
import UIKit
#elseif canImport(AppKit)
import AppKit
#elseif canImport(WatchKit)
import WatchKit
#endif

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
