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
}
