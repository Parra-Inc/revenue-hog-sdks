import Foundation

/// Tells a tap that opens the app from a button that does its work in the
/// background. The two look the same until the app comes to the front.
struct NotificationWatch {
    /// How long after a button the app may come to the front because of it.
    static let patience: TimeInterval = 5

    struct Tap: Equatable, Sendable {
        /// Whether it started the app.
        var isCold: Bool
        /// A button on the notification, and not the notification itself.
        var isButton: Bool
        /// A push from a server, and not one the app scheduled.
        var isRemote: Bool
        var at: Date
    }

    private var waiting: [Tap] = []

    /// Returns the tap when it counts already.
    mutating func tapped(_ tap: Tap, isInForeground: Bool) -> Tap? {
        if !tap.isButton || isInForeground { return tap }
        waiting.append(tap)
        return nil
    }

    /// Returns the buttons that brought the app here.
    mutating func cameToForeground(at: Date) -> [Tap] {
        defer { waiting = [] }
        // Either way around, because the clock may have been set back.
        return waiting.filter { abs(at.timeIntervalSince($0.at)) <= Self.patience }
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import UserNotifications

extension AutomaticCapture {
    // MARK: - Notifications

    /// The first one to ask for the notification center waits up to two
    /// milliseconds until it is there. The launch should not.
    func getReadyForNotifications() {
        guard mayWrap("rh_notification_opened") else { return }
        DispatchQueue.global(qos: .userInitiated).async { _ = UNUserNotificationCenter.current() }
    }

    /// Only the app's own delegate hears of a tap, and the app can set another
    /// one whenever it likes.
    func lookAtNotificationDelegate() {
        guard mayWrap("rh_notification_opened"), let delegate = UNUserNotificationCenter.current().delegate
        else { return }
        MethodWraps.notificationDelegate(delegate)
    }

    /// Somebody tapped a notification or one of its buttons. Nothing it says
    /// is read.
    func notificationUsed(_ response: UNNotificationResponse, at: Date) {
        // A class can pass it on to its parent, and then both were wrapped.
        guard wants("rh_notification_opened"), response.actionIdentifier != UNNotificationDismissActionIdentifier,
              isNew(response)
        else { return }
        let isButton = response.actionIdentifier != UNNotificationDefaultActionIdentifier
        let isRemote = response.notification.request.trigger is UNPushNotificationTrigger
        queue.async {
            let tap = NotificationWatch.Tap(
                isCold: self.front.isCold(at: at), isButton: isButton, isRemote: isRemote, at: at
            )
            self.links.notificationOpened(at: at)
            if let tap = self.notifications.tapped(tap, isInForeground: self.front.isInForeground) { self.opened(by: tap) }
        }
    }

    /// On the queue.
    func opened(by tap: NotificationWatch.Tap) {
        tell("rh_notification_opened", ["cold": tap.isCold, "button": tap.isButton, "remote": tap.isRemote], at: tap.at)
    }
}
#endif
