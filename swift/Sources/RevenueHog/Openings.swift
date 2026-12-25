import Foundation
#if canImport(UserNotifications)
import UserNotifications
#endif

extension RevenueHog {
    // MARK: - What opened the app

    /// Records that a link opened the app. Only for an app that sets
    /// `Options.enableMethodWrapping` to `false`, or has no scenes: call it
    /// where the link arrives, like in `onOpenURL`. Otherwise the SDK sees it
    /// by itself.
    ///
    /// The domain of a web link and its `utm_source` and `utm_campaign` are
    /// kept, and nothing else of it. Only a short link on one of the app's own
    /// link domains in RevenueHog is also counted as such. A link that arrives
    /// while people use the app is not recorded, and neither is the way back
    /// from a sign-in.
    public static func openedFromLink(_ url: URL) {
        let at = Date()
        guard clientOrWarning() != nil else { return }
        #if os(iOS) && !targetEnvironment(macCatalyst)
        AutomaticCapture.shared.cameByLink(url, at: at)
        #endif
    }

    #if canImport(UserNotifications) && !os(tvOS)
    /// Records that a notification opened the app. Only for an app that sets
    /// `Options.enableMethodWrapping` to `false`: call it in
    /// `userNotificationCenter(_:didReceive:)`. Otherwise the SDK sees it by
    /// itself.
    ///
    /// Kept are whether it started the app, whether a button was used and
    /// whether it was a push. Nothing of what it says is read. On iPhone and
    /// iPad only.
    public static func notificationOpened(_ response: UNNotificationResponse) {
        let at = Date()
        guard clientOrWarning() != nil else { return }
        #if os(iOS) && !targetEnvironment(macCatalyst)
        AutomaticCapture.shared.notificationUsed(response, at: at)
        #endif
    }
    #endif
}
