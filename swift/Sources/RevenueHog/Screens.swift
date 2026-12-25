import Foundation
#if canImport(SwiftUI)
import SwiftUI
#endif

/// The screens that are up, and which one is in front. Pure, like the ledger
/// it belongs to: it says what to count and counts nothing itself.
struct ScreenStack: Equatable {
    // The name an app gives a screen beats the name of its class, when both
    // are told within this many seconds. The class is only known when the
    // screen is all there. An app can name it when it begins to come, and the
    // animation in between takes half a second.
    static let classAfterName: TimeInterval = 1
    static let nameAfterClass: TimeInterval = 0.5
    static let longestName = 60
    /// Far more than anybody opens on top of each other.
    private static let most = 50

    private struct Screen: Equatable {
        var name: String
        /// Tells which one closed. Nil for a call that has no such moment.
        var id: String?
        /// The view controller it was matched with, which can be only one.
        var controller: String?
        var isAutomatic: Bool
        var at: Date
        /// The name before this one, and whether this one was a new view.
        var before: String?
        var isView: Bool
    }

    /// The one in front is the last.
    private var up: [Screen] = []
    /// The last name there was. The same one again is no new view.
    private var last: String?

    /// The screen that is showing. Nil when none is known.
    var front: String? { up.last?.name }

    /// A screen appeared. `viewed` is the name that got a view, if it is one,
    /// and `undone` a name whose view was one of the same screen.
    mutating func appeared(
        _ name: String, id: String?, isAutomatic: Bool, at: Date
    ) -> (viewed: String?, undone: String?) {
        var id = id
        var undone: String?
        var controller = isAutomatic ? id : nil
        if let front = up.last, front.isAutomatic != isAutomatic,
           !isAutomatic || front.controller == nil || front.controller == id,
           abs(at.timeIntervalSince(front.at)) <= (isAutomatic ? Self.classAfterName : Self.nameAfterClass) {
            if isAutomatic {
                // It has its name already. Now its end is known too.
                if front.id == nil { up[up.count - 1].id = id }
                up[up.count - 1].controller = id
                return (nil, nil)
            }
            up.removeLast()
            undone = front.isView ? front.name : nil
            last = front.before
            id = id ?? front.id
            controller = front.controller
        }
        up.removeAll { $0.id == id }
        if up.count == Self.most { up.removeFirst() }
        let isView = name != last
        up.append(Screen(name: name, id: id, controller: controller, isAutomatic: isAutomatic, at: at, before: last, isView: isView))
        last = name
        return (isView ? name : nil, undone)
    }

    /// A screen is gone, and the one below it is showing again. That is no new
    /// view, because a sheet does not hide what is behind it.
    mutating func closed(_ id: String) { up.removeAll { $0.id == id } }

    /// A session begins with a view of what is showing.
    mutating func sessionBegan() { last = front }

    /// As the server takes it: no spaces around it and at most 60 UTF-16
    /// units. Nil when nothing is left.
    static func cleaned(_ name: String) -> String? {
        var name = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(longestName))
        while name.utf16.count > longestName { name.removeLast() }
        return name.isEmpty ? nil : name
    }
}

extension HogClient {
    // MARK: - Screens

    /// `isAutomatic` when nobody but the capture named it.
    func screenAppeared(_ name: String, id: String?, isAutomatic: Bool, at: Date) {
        guard gate.allows(AutomaticEvent.screenViews), let name = ScreenStack.cleaned(name) else { return }
        updateSessions { $0.screenAppeared(name, id: id, isAutomatic: isAutomatic, at: at) }
    }

    func screenClosed(_ id: String) {
        guard gate.allows(AutomaticEvent.screenViews) else { return }
        updateSessions { $0.screenClosed(id) }
    }
}

extension RevenueHog {
    // MARK: - Screens

    /// Says which screen is showing, so that the dashboard can tell what
    /// people look at and which screen they leave the app from. Recorded only
    /// with `screens` in `Options.automaticEvents`. In SwiftUI `hogScreen(_:)`
    /// on the view does the same and also notices when the screen closes.
    ///
    /// Use fixed words of your own, like "Paywall": never a title a person
    /// typed, a name or an ID. The first 30 names of a day are counted, each
    /// up to 60 characters.
    public static func screen(_ name: String) {
        let at = Date()
        inOrder { await $0.screenAppeared(name, id: nil, isAutomatic: false, at: at) }
    }

    fileprivate static func screen(_ name: String, id: String) {
        let at = Date()
        inOrder { await $0.screenAppeared(name, id: id, isAutomatic: false, at: at) }
    }

    fileprivate static func screenClosed(_ id: String) {
        inOrder { await $0.screenClosed(id) }
    }
}

#if canImport(SwiftUI)
extension View {
    /// Counts this view as a screen while it is showing, like
    /// `RevenueHog.screen(_:)` with the same name:
    ///
    /// ```swift
    /// PaywallView().hogScreen("Paywall")
    /// ```
    public func hogScreen(_ name: String) -> some View { modifier(ScreenModifier(name: name)) }
}

private struct ScreenModifier: ViewModifier {
    let name: String
    @State private var id = UUID().uuidString

    func body(content: Content) -> some View {
        content
            // Runs when the view appears, and when it gets another name.
            .task(id: name) { RevenueHog.screen(name, id: id) }
            .onDisappear { RevenueHog.screenClosed(id) }
    }
}
#endif
