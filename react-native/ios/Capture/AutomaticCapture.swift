// The files in this folder use Apple's frameworks and nothing else of the SDK.
// The React Native SDK's iOS module carries identical copies of them, built in
// Swift 5 mode for iOS 13.4, so nothing newer may be needed to compile them.

import Foundation
#if os(iOS) && !targetEnvironment(macCatalyst)
import StoreKit
import UIKit

/// Watches the system for what people do and no app reports: the rating
/// prompt, answers to permission questions, the share sheet, links to the
/// App Store and screenshots. Names and properties are the ones in
/// docs/automatic-events.md.
///
/// It knows nothing about the SDK around it and only reports what it sees.
/// Daily limits, the switch that is remembered and sending are the caller's
/// work.
final class AutomaticCapture: @unchecked Sendable {
    typealias Report = @Sendable (_ name: String, _ properties: [String: any Sendable], _ at: Date) -> Void

    static let shared = AutomaticCapture()

    /// Whether anything is recorded here at all: only in an app on an iPhone
    /// or an iPad, not in an extension and not on a Mac or an Apple Vision Pro.
    static let isSupported: Bool = {
        guard Bundle.main.bundleURL.pathExtension != "appex" else { return false }
        let process = ProcessInfo.processInfo
        if #available(iOS 14.0, *), process.isiOSAppOnMac { return false }
        // From iOS 26.1 on. Asked for by its name, because an older Xcode does
        // not know the property.
        let onVision = "isiOSAppOnVision"
        if process.responds(to: NSSelectorFromString(onVision)), process.value(forKey: onVision) as? Bool == true {
            return false
        }
        return true
    }()

    /// The capture's own thread. Everything after the look at a window or a
    /// share sheet happens here.
    private let queue = DispatchQueue(label: "dev.revenuehog.capture", qos: .utility)

    // Behind the lock, because the app's threads read them.
    private let lock = NSLock()
    private var names: Set<String> = []
    private var observers: [NSObjectProtocol] = []

    // Only used on `queue`.
    private var prompt = ReviewPromptWatch()
    private var permissions = PermissionWatch()
    private var saveStatuses: (([String: String]) -> Void)?
    private var report: Report?

    private init() {}

    /// Starts, or carries on with other settings when it already runs.
    ///
    /// - Parameters:
    ///   - names: the events to report. No method is wrapped for a name that
    ///     is missing, so leaving one out really stops a hook that misbehaves.
    ///     Names this class does not know are ignored.
    ///   - methodWrapping: `false` leaves out what needs a wrapped method:
    ///     `rh_review_prompt_not_shown`, `rh_review_page_opened`,
    ///     `rh_manage_subscription_opened` and `rh_shared`.
    ///   - statuses: what `saveStatuses` was given last, empty on the first
    ///     run. The first run stores what it finds and reports nothing.
    ///   - saveStatuses: keeps the permission statuses for the next launch.
    ///   - report: gets what was seen. Both closures are called on the
    ///     capture's own queue, never on the main thread.
    func start(
        names: Set<String>,
        methodWrapping: Bool,
        statuses: [String: String],
        saveStatuses: @escaping @Sendable ([String: String]) -> Void,
        report: @escaping Report
    ) {
        guard Self.isSupported else { return }
        lock.lock()
        self.names = names
        if observers.isEmpty { observers = observe() }
        lock.unlock()
        queue.async {
            self.saveStatuses = saveStatuses
            self.report = report
            if !names.contains("rh_permission_answered") {
                // An answer from a time without permission to look is not news
                // later on.
                self.permissions = PermissionWatch()
            } else if self.permissions.known.isEmpty {
                // Else what was found since the first start is newer.
                self.permissions.known = statuses
            }
        }
        // The first run has to see what was answered before the app asks again.
        if statuses.isEmpty { lookAtPermissions() }
        // Later in this turn of the run loop: a SwiftUI app configures the SDK
        // before its UIApplication exists.
        DispatchQueue.main.async {
            if methodWrapping { self.wrapMethods() }
            if UIApplication.shared.applicationState == .active { self.lookAtPermissions() }
        }
    }

    /// Stops reporting and forgets what it was in the middle of. The wrapped
    /// methods stay in place, because another SDK may have wrapped them after
    /// this one, and only pass the call on.
    func stop() {
        lock.lock()
        names = []
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        lock.unlock()
        queue.async {
            self.prompt = ReviewPromptWatch()
            self.permissions = PermissionWatch()
            self.saveStatuses = nil
            self.report = nil
        }
    }

    // MARK: - What the system tells

    private func observe() -> [NSObjectProtocol] {
        // No queue: they arrive where the system posts them, on the main thread.
        func on(_ name: Notification.Name, _ work: @escaping @Sendable (Notification) -> Void) -> NSObjectProtocol {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil, using: work)
        }
        return [
            on(UIWindow.didBecomeVisibleNotification) { note in
                if let window = note.object as? UIWindow { self.windowAppeared(window) }
            },
            on(UIApplication.didBecomeActiveNotification) { _ in
                self.watchPrompt { $0.becameActive(at: $1) }
                // An answer can land a moment after the app is active again.
                self.lookAtPermissions()
                self.queue.asyncAfter(deadline: .now() + 0.5) { self.lookAtPermissions() }
            },
            on(UIApplication.willResignActiveNotification) { _ in self.watchPrompt { $0.turnedInactive(at: $1) } },
            on(UIApplication.didEnterBackgroundNotification) { _ in self.watchPrompt { $0.wentToBackground(at: $1) } },
            on(UIApplication.willEnterForegroundNotification) { _ in self.watchPrompt { $0.cameToForeground(at: $1) } },
            on(UIApplication.userDidTakeScreenshotNotification) { _ in self.tell("rh_screenshot_taken") },
        ]
    }

    private func wants(_ wanted: String...) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return wanted.contains(where: names.contains)
    }

    private func tell(_ name: String, _ properties: [String: any Sendable] = [:], at: Date = Date()) {
        guard wants(name) else { return }
        queue.async { self.report?(name, properties, at) }
    }

    // MARK: - The rating prompt

    /// The system draws the prompt in a window of its own. The class of that
    /// window is private and is not named here: it is enough that it ships in
    /// the same framework as the public class for the prompt.
    private func windowAppeared(_ window: UIWindow) {
        guard type(of: window) != UIWindow.self,
              wants("rh_review_prompt_shown", "rh_review_prompt_closed", "rh_review_prompt_not_shown"),
              let review = NSClassFromString("SKStoreReviewController"),
              Bundle(for: type(of: window)) == Bundle(for: review),
              objc_getAssociatedObject(window, associationKey) == nil
        else { return }
        let id = UUID()
        // The window is freed when the prompt closes, and this object with it.
        let farewell = OnDeinit { self.watchPrompt { $0.closed(id, at: $1) } }
        objc_setAssociatedObject(window, associationKey, farewell, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        watchPrompt { $0.appeared(id, at: $1) }
    }

    /// The app asked for a prompt. Called by the wrapped method.
    func reviewRequested(at: Date) {
        guard wants("rh_review_prompt_not_shown") else { return }
        queue.async {
            guard let request = self.prompt.asked(at: at) else { return }
            self.queue.asyncAfter(deadline: .now() + ReviewPromptWatch.patience) {
                self.watchPrompt { watch, _ in watch.timeIsUp(request) }
            }
        }
    }

    private func watchPrompt(
        _ change: @escaping @Sendable (inout ReviewPromptWatch, Date) -> [ReviewPromptWatch.Finding]
    ) {
        let at = Date()
        queue.async {
            for finding in change(&self.prompt, at) {
                switch finding {
                case .shown(let at): self.tell("rh_review_prompt_shown", at: at)
                case .closed(let seconds, let at): self.tell("rh_review_prompt_closed", ["seconds": seconds], at: at)
                case .notShown(let at): self.tell("rh_review_prompt_not_shown", at: at)
                }
            }
        }
    }

    // MARK: - Permissions

    /// Reading all of them can take a tenth of a second, so never on the main
    /// thread.
    private func lookAtPermissions() {
        guard wants("rh_permission_answered") else { return }
        let at = Date()
        queue.async {
            self.found(PermissionReader.read(), at: at)
            PermissionReader.readPush { status in
                self.queue.async { self.found(["push": status], at: at) }
            }
        }
    }

    private func found(_ statuses: [String: String], at: Date) {
        guard report != nil else { return }
        let before = permissions.known
        for answer in permissions.look(statuses) {
            tell("rh_permission_answered", [
                "permission": answer.permission, "answer": answer.answer, "where": answer.place,
            ], at: at)
        }
        if permissions.known != before { saveStatuses?(permissions.known) }
    }

    // MARK: - Wrapped methods

    private func wrapMethods() {
        if wants("rh_review_prompt_not_shown") { MethodWraps.reviewRequest }
        if wants("rh_review_page_opened", "rh_manage_subscription_opened") { MethodWraps.openedLink }
        if wants("rh_shared") { MethodWraps.shareSheet }
    }

    /// The app opened a link. It is compared with the store's own addresses
    /// and forgotten.
    func linkOpened(_ url: URL, at: Date) {
        guard wants("rh_review_page_opened", "rh_manage_subscription_opened") else { return }
        queue.async {
            switch StoreLink(url) {
            case .writeReview: self.tell("rh_review_page_opened", at: at)
            case .manageSubscriptions: self.tell("rh_manage_subscription_opened", at: at)
            case nil: break
            }
        }
    }

    /// A share sheet is on screen. Its public completion handler is the only
    /// one who hears how it ends, so the capture listens in on it.
    func shareSheetAppeared(_ sheet: UIActivityViewController) {
        guard wants("rh_shared") else { return }
        ShareSheetWatch.watch(sheet, key: associationKey) { type, completed in
            var properties: [String: any Sendable] = ["completed": completed]
            properties["to"] = ShareTargets.system.name(for: type)
            self.tell("rh_shared", properties)
        }
    }

    /// Marks the objects of the system the capture hangs something on. The
    /// address of an object that lives forever is used by nobody else.
    private var associationKey: UnsafeRawPointer {
        UnsafeRawPointer(Unmanaged.passUnretained(self).toOpaque())
    }
}

/// Runs a closure when the object it hangs on is freed.
private final class OnDeinit {
    private let work: () -> Void
    init(_ work: @escaping () -> Void) { self.work = work }
    deinit { work() }
}
#else

/// Nothing is recorded on this platform.
final class AutomaticCapture: @unchecked Sendable {
    typealias Report = @Sendable (_ name: String, _ properties: [String: any Sendable], _ at: Date) -> Void

    static let shared = AutomaticCapture()
    static let isSupported = false

    private init() {}

    func start(
        names: Set<String>,
        methodWrapping: Bool,
        statuses: [String: String],
        saveStatuses: @escaping @Sendable ([String: String]) -> Void,
        report: @escaping Report
    ) {}

    func stop() {}
}
#endif
