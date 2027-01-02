#if canImport(SwiftUI) && !os(tvOS) && !os(watchOS)
import SwiftUI

extension RevenueHog {
    /// Shows the messages between the person and your team over whatever is on the
    /// screen: a sheet, and a window on the Mac. For your own navigation there is
    /// `MessagesView`.
    public static func presentMessages(options: MessagesOptions = MessagesOptions()) {
        guard clientOrWarning() != nil else { return }
        Task { @MainActor in MessagesPresenter.present(options) }
    }
}

/// `MessagesView` with a navigation of its own.
private struct MessagesSheet: View {
    let options: MessagesOptions
    /// Nil where the window has its own button.
    var close: (() -> Void)?

    var body: some View {
        if #available(iOS 16.0, macOS 13.0, *) {
            NavigationStack { screen }
        } else {
            #if os(macOS)
            NavigationView { screen }
            #else
            NavigationView { screen }.navigationViewStyle(.stack)
            #endif
        }
    }

    private var screen: some View {
        MessagesView(options: options).toolbar {
            ToolbarItem(placement: .cancellationAction) {
                if let close { Button(MessageStrings.close, action: close) }
            }
        }
    }
}

#if canImport(UIKit)
import UIKit

enum MessagesPresenter {
    @MainActor private static weak var shown: UIViewController?

    @MainActor
    static func present(_ options: MessagesOptions) {
        guard shown == nil else { return }
        guard let top = ChurnSurveyPresenter.topViewController() else {
            return Logger(level: .warn).warn("presentMessages: there is no window to show the messages in")
        }
        // A sheet of its own does not get the tint of the app's window. There is not
        // always one, whatever its type says.
        let tint = options.tint ?? (top.view.window?.tintColor as UIColor?).map { Color($0) }
        let controller = UIHostingController(
            rootView: MessagesSheet(options: options) { shown?.dismiss(animated: true) }.tint(tint)
        )
        shown = controller
        top.present(controller, animated: true)
    }
}

enum Announcement {
    @MainActor static func post(_ text: String) { UIAccessibility.post(notification: .announcement, argument: text) }
}
#elseif canImport(AppKit)
import AppKit

enum MessagesPresenter {
    @MainActor private static var window: NSWindow?

    @MainActor
    static func present(_ options: MessagesOptions) {
        if let window, window.isVisible { return window.makeKeyAndOrderFront(nil) }
        let new = NSWindow(contentViewController: NSHostingController(rootView: MessagesSheet(options: options)))
        new.title = options.title ?? MessageStrings.title
        new.setContentSize(NSSize(width: 420, height: 560))
        new.contentMinSize = NSSize(width: 320, height: 360)
        new.isReleasedWhenClosed = false
        new.center()
        new.makeKeyAndOrderFront(nil)
        window = new
    }
}

enum Announcement {
    @MainActor static func post(_ text: String) {
        guard let window = NSApplication.shared.mainWindow else { return }
        NSAccessibility.post(
            element: window, notification: .announcementRequested,
            userInfo: [.announcement: text, .priority: NSAccessibilityPriorityLevel.medium.rawValue]
        )
    }
}
#endif
#endif
