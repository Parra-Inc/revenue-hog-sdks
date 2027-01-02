// The files in this folder use Apple's frameworks and nothing else of the SDK.
// The React Native SDK's iOS module carries identical copies of them, built in
// Swift 5 mode for iOS 13.4, so nothing newer may be needed to compile them.

import Foundation
#if os(iOS) && !targetEnvironment(macCatalyst)
import StoreKit
import UIKit

/// Watches the system for what people do and no app reports: the rating
/// prompt, answers to permission questions, sign-ins, what opens the app and
/// what people leave it for. Names and properties are the ones in
/// docs/automatic-events.md.
///
/// It knows nothing about the SDK around it and only reports what it sees.
/// Daily limits, the switch that is remembered and sending are the caller's
/// work.
///
/// This file has the parts that all of them share, and the first few. The
/// others are in files of their own, with the rules they go by.
final class AutomaticCapture: @unchecked Sendable {
    typealias Report = @Sendable (_ name: String, _ properties: [String: any Sendable], _ at: Date) -> Void
    /// For what is no event but goes into the daily totals.
    typealias Note = @Sendable (_ fact: DailyFact, _ at: Date) -> Void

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

    /// The capture's own thread. Everything after a short look at an object of
    /// the system happens here.
    let queue = DispatchQueue(label: "dev.revenuehog.capture", qos: .utility)

    /// Who hears of what was seen.
    private struct Listener {
        var note: Note
        var report: Report
    }

    // Behind the lock, because the app's threads read them.
    private let lock = NSLock()
    private var names: Set<String> = []
    private var methodWrapping = false
    private var observers: [Notification.Name: NSObjectProtocol] = [:]
    private var listener: Listener?
    /// What was seen between `prepare` and `start`.
    private var early: [(Listener) -> Void] = []

    // Only used on `queue`.
    var front = AppFront()
    var links = LinkWatch()
    var notifications = NotificationWatch()
    var leaving = LeavingWatch()
    var ownPages = OwnPages([])
    private var copies = CopyWatch()
    private var screenshots = ScreenshotWatch()
    private var prompt = ReviewPromptWatch()
    private var permissions = PermissionWatch()
    private var saveStatuses: (([String: String]) -> Void)?
    /// Whether the process was started to show the app. Nil when nobody looked
    /// before it was active.
    private var wasStartedToShow: Bool?
    private var hasLookedForReinstall = false

    /// Only used on the main thread.
    let screens = ScreenWatch()

    private init() {}

    /// Starts to look before anybody can listen, and keeps the first things it
    /// sees for them. An app that is opened by a link hears of it before
    /// anything that was started in the background gets a turn.
    ///
    /// For the main thread, before the app has a scene. It is not needed when
    /// none of notifications, links and the launch time are wanted.
    func prepare(names: Set<String>, methodWrapping: Bool) {
        guard Self.isSupported else { return }
        lock.lock()
        self.names = names
        self.methodWrapping = methodWrapping
        observe()
        lock.unlock()
        if Thread.isMainThread, mayWrap("rh_opened_from_link") { MethodWraps.madeScene }
        getReadyForNotifications()
        // Later in this turn of the run loop: a SwiftUI app configures the SDK
        // before its UIApplication exists.
        DispatchQueue.main.async {
            self.wrapMethods()
            self.lookAtApp()
        }
    }

    /// Starts, or carries on with other settings when it already runs.
    ///
    /// - Parameters:
    ///   - names: the events to report, and `rh_widgets`, `rh_screens` and
    ///     `rh_launch_time` for the facts. No method is wrapped for a name
    ///     that is missing, so leaving one out really stops a hook that
    ///     misbehaves. Names this class does not know are ignored.
    ///   - methodWrapping: `false` leaves out what needs a wrapped method:
    ///     `rh_review_prompt_not_shown`, `rh_shared`, `rh_sign_in_finished`,
    ///     `rh_notification_opened`, `rh_opened_from_link`, `rh_screens` and
    ///     every way out of the app.
    ///   - ownPages: `Options.ownPages`.
    ///   - statuses: what `saveStatuses` was given last, empty on the first
    ///     run. The first run stores what it finds and reports nothing.
    ///   - saveStatuses: keeps the permission statuses for the next launch.
    ///   - note: gets the facts for the daily totals. The ones about screens
    ///     come on the main thread, in the order they happened.
    ///   - report: gets what was seen. This one and `saveStatuses` are called
    ///     on the capture's own queue, never on the main thread.
    func start(
        names: Set<String>,
        methodWrapping: Bool,
        ownPages: [String],
        statuses: [String: String],
        saveStatuses: @escaping @Sendable ([String: String]) -> Void,
        note: @escaping Note,
        report: @escaping Report
    ) {
        guard Self.isSupported else { return }
        prepare(names: names, methodWrapping: methodWrapping)
        queue.async {
            self.ownPages = OwnPages(ownPages)
            self.saveStatuses = saveStatuses
            if !names.contains("rh_permission_answered") {
                // An answer from a time without permission to look is not news
                // later on.
                self.permissions = PermissionWatch()
            } else if self.permissions.known.isEmpty {
                // Else what was found since the first start is newer.
                self.permissions.known = statuses
            }
            // The same goes for a number from then.
            if !names.contains("rh_widgets") { CaptureMemory.widgets = WidgetWatch() }
            StabilityWatch.shared.turn(on: self.wants(Trouble.names))
        }
        listen(Listener(note: note, report: report))
        // The first run has to see what was answered before the app asks again.
        if statuses.isEmpty { lookAtPermissions() }
        DispatchQueue.main.async {
            if UIApplication.shared.applicationState == .active { self.lookAtPermissions() }
        }
    }

    /// Stops reporting and forgets what it was in the middle of. The wrapped
    /// methods stay in place, because another SDK may have wrapped them after
    /// this one, and only pass the call on.
    func stop() { stop(forget: true) }

    /// Without `forget` the last number of widgets stays, for somebody who
    /// starts again right away.
    func stop(forget: Bool) {
        lock.lock()
        names = []
        observe()
        listener = nil
        early = []
        lock.unlock()
        queue.async {
            // Nobody tells what the app does from now on.
            self.front.wentToBackground()
            self.links = LinkWatch()
            self.notifications = NotificationWatch()
            self.leaving = LeavingWatch()
            self.prompt = ReviewPromptWatch()
            self.permissions = PermissionWatch()
            self.saveStatuses = nil
            if forget { CaptureMemory.widgets = WidgetWatch() }
            StabilityWatch.shared.turn(on: false)
        }
    }

    // MARK: - What the system tells

    /// Listens to what the names need and to nothing else. With the lock held.
    private func observe() {
        // No queue: they arrive where the system posts them, on the main thread.
        func on(
            _ notification: Notification.Name, for wanted: [String]? = nil,
            _ work: @escaping @Sendable (Notification) -> Void
        ) {
            let isNeeded = wanted?.contains(where: names.contains) ?? !names.isEmpty
            if !isNeeded {
                observers.removeValue(forKey: notification).map(NotificationCenter.default.removeObserver)
            } else if observers[notification] == nil {
                observers[notification] = NotificationCenter.default.addObserver(
                    forName: notification, object: nil, queue: nil, using: work
                )
            }
        }
        on(UIApplication.didBecomeActiveNotification) { _ in self.becameActive() }
        on(UIApplication.willResignActiveNotification) { _ in self.turnedInactive() }
        on(UIApplication.didEnterBackgroundNotification) { _ in
            self.watchPrompt { $0.wentToBackground(at: $1) }
            self.queue.async { self.front.wentToBackground() }
        }
        on(UIApplication.willEnterForegroundNotification) { _ in
            self.watchPrompt { $0.cameToForeground(at: $1) }
            let at = Date()
            self.queue.async { self.cameToForeground(at: at) }
        }
        on(UIWindow.didBecomeVisibleNotification, for: Self.promptNames) { note in
            if let window = note.object as? UIWindow { self.windowAppeared(window) }
        }
        on(UIApplication.userDidTakeScreenshotNotification, for: ["rh_screenshot_taken"]) { _ in
            let at = Date()
            self.queue.async {
                if self.screenshots.taken(at: at) { self.tell("rh_screenshot_taken", at: at) }
            }
        }
        on(UIPasteboard.changedNotification, for: ["rh_content_copied"]) { note in
            // The other ones are the app's own, to move things around in it.
            guard (note.object as? UIPasteboard)?.name == .general else { return }
            let at = Date()
            self.queue.async {
                if self.copies.changed(at: at, activeSince: self.front.activeSince) {
                    self.tell("rh_content_copied", at: at)
                }
            }
        }
        // Early enough for the tap that starts the app, which arrives after
        // both of these.
        on(UIApplication.didFinishLaunchingNotification, for: ["rh_notification_opened"]) { _ in
            self.lookAtNotificationDelegate()
        }
        on(UIScene.willConnectNotification, for: ["rh_opened_from_link"]) { note in
            if let scene = note.object as? UIScene { self.lookAtDelegate(of: scene) }
        }
    }

    private func becameActive() {
        let at = Date()
        watchPrompt { $0.becameActive(at: $1) }
        // An answer can land a moment after the app is active again.
        lookAtPermissions()
        queue.asyncAfter(deadline: .now() + 0.5) { self.lookAtPermissions() }
        // The app may have set a delegate or loaded a framework since.
        lookAtNotificationDelegate()
        if mayWrap("rh_sign_in_finished") { MethodWraps.signIns() }
        let isUnlocked = UIApplication.shared.isProtectedDataAvailable
        queue.async { self.becameActive(at: at, isUnlocked: isUnlocked) }
    }

    /// On the queue.
    private func becameActive(at: Date, isUnlocked: Bool) {
        if front.firstActive == nil, wasStartedToShow == true, wants("rh_launch_time"),
           let time = LaunchTime.once(at: at) {
            note(.launch(milliseconds: time), for: "rh_launch_time", at: at)
        }
        cameToForeground(at: at)
        if front.becameActive(at: at) { followWidgets() }
        if isUnlocked, !hasLookedForReinstall {
            hasLookedForReinstall = true
            lookForReinstall()
        }
    }

    /// On the queue.
    private func cameToForeground(at: Date) {
        front.cameToForeground()
        notifications.cameToForeground(at: at).forEach(opened)
    }

    private func turnedInactive() {
        let at = Date()
        watchPrompt { $0.turnedInactive(at: $1) }
        lookAtScreens()
        // The next tap arrives before the app is active again.
        lookAtNotificationDelegate()
        queue.async {
            self.front.turnedInactive()
            self.leftByLink(at: at)
        }
    }

    /// What the app was doing before anybody watched. On the main thread.
    private func lookAtApp() {
        let state = UIApplication.shared.applicationState
        let isUnlocked = UIApplication.shared.isProtectedDataAvailable
        queue.async {
            guard self.front.activeSince == nil else { return }
            self.wasStartedToShow = self.wasStartedToShow ?? (state != .background)
            if state != .background { self.cameToForeground(at: Date()) }
            // Since when is not known, and what comes now did not open it.
            if state == .active { self.becameActive(at: .distantPast, isUnlocked: isUnlocked) }
        }
    }

    // MARK: - What the parts share

    func wants(_ wanted: String...) -> Bool { wants(wanted) }

    func wants(_ wanted: [String]) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return wanted.contains(where: names.contains)
    }

    /// Whether a method may be wrapped for one of these names.
    func mayWrap(_ wanted: String...) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return methodWrapping && wanted.contains(where: names.contains)
    }

    func tell(_ name: String, _ properties: [String: any Sendable] = [:], at: Date = Date()) {
        guard wants(name) else { return }
        queue.async { self.pass { $0.report(name, properties, at) } }
    }

    /// Not by way of the queue: a screen that comes up right before the app is
    /// left has to be known by then.
    func note(_ fact: DailyFact, for name: String, at: Date) {
        guard wants(name) else { return }
        pass { $0.note(fact, at) }
    }

    /// The first things somebody can do with an app, and no endless list.
    private static let mostEarly = 20

    private func pass(_ news: @escaping (Listener) -> Void) {
        lock.lock()
        let listener = self.listener
        // Without names it was stopped, and what is still on its way is not
        // wanted any more.
        if listener == nil, !names.isEmpty, early.count < Self.mostEarly { early.append(news) }
        lock.unlock()
        if let listener { news(listener) }
    }

    /// What was kept goes first, and what comes meanwhile after it.
    private func listen(_ new: Listener) {
        while true {
            lock.lock()
            let kept = early
            early = []
            if kept.isEmpty { listener = new }
            lock.unlock()
            if kept.isEmpty { return }
            kept.forEach { $0(new) }
        }
    }

    /// Marks an object of the system. False when it has the mark already.
    func isNew(_ object: AnyObject) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard objc_getAssociatedObject(object, associationKey) == nil else { return false }
        objc_setAssociatedObject(object, associationKey, true, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return true
    }

    /// The address of an object that lives forever is used by nobody else.
    var associationKey: UnsafeRawPointer {
        UnsafeRawPointer(Unmanaged.passUnretained(self).toOpaque())
    }

    // MARK: - The rating prompt

    private static let promptNames = [
        "rh_review_prompt_shown", "rh_review_prompt_closed", "rh_review_prompt_not_shown",
    ]

    /// The system draws the prompt in a window of its own. The class of that
    /// window is private and is not named here: it is enough that it ships in
    /// the same framework as the public class for the prompt.
    private func windowAppeared(_ window: UIWindow) {
        guard type(of: window) != UIWindow.self, wants(Self.promptNames),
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
        guard saveStatuses != nil else { return }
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
        lock.lock()
        let names = methodWrapping ? self.names : []
        lock.unlock()
        guard !names.isEmpty else { return }
        if names.contains("rh_review_prompt_not_shown") { MethodWraps.reviewRequest }
        if names.contains("rh_shared") { MethodWraps.shareSheet }
        if names.contains("rh_app_store_page_opened") { MethodWraps.storeSheet }
        if names.contains("rh_screens") { MethodWraps.screen }
        if names.contains("rh_sign_in_finished") { MethodWraps.signIns() }
        if !names.isDisjoint(with: Self.linkNames) { MethodWraps.openedLink }
        if names.contains("rh_opened_from_link") {
            MethodWraps.madeScene
            UIApplication.shared.connectedScenes.forEach(lookAtDelegate)
        }
        lookAtNotificationDelegate()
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

    /// Apple's own store sheet is on screen, inside the app.
    func storeSheetAppeared(at: Date) { tell("rh_app_store_page_opened", at: at) }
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
    typealias Note = @Sendable (_ fact: DailyFact, _ at: Date) -> Void

    static let shared = AutomaticCapture()
    static let isSupported = false

    private init() {}

    func prepare(names: Set<String>, methodWrapping: Bool) {}

    func start(
        names: Set<String>,
        methodWrapping: Bool,
        ownPages: [String],
        statuses: [String: String],
        saveStatuses: @escaping @Sendable ([String: String]) -> Void,
        note: @escaping Note,
        report: @escaping Report
    ) {}

    func stop() {}

    func stop(forget: Bool) {}

    static func forgetEverything() {}
}
#endif
