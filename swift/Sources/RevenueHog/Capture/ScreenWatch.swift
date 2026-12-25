#if os(iOS) && !targetEnvironment(macCatalyst)
import ObjectiveC
import UIKit

/// Names the whole screens an app makes with UIKit after their classes. Only
/// used on the main thread.
final class ScreenWatch {
    private struct Screen {
        var id: String
        weak var controller: UIViewController?
    }

    /// Far more than anybody opens on top of each other.
    private static let most = 50

    /// The ones that appeared, as long as nobody looked whether they closed.
    private var up: [Screen] = []
    /// The name of each class that was seen, and nil for one that is not the
    /// app's own.
    private var names: [ObjectIdentifier: String?] = [:]

    /// Nil when it is no screen of the app's own.
    func appeared(_ controller: UIViewController) -> DailyFact? {
        guard let name = name(of: controller), Self.isWholeScreen(controller) else { return nil }
        let id = String(UInt(bitPattern: ObjectIdentifier(controller)))
        // Another one can have been in the same place of the memory.
        up.removeAll { $0.id == id }
        if up.count == Self.most { up.removeFirst() }
        up.append(Screen(id: id, controller: controller))
        return .screen(name, id: id)
    }

    /// The ones that are not on screen any more.
    func closed() -> [DailyFact] {
        let gone = up.filter { $0.controller?.viewIfLoaded?.window == nil }
        up.removeAll { screen in gone.contains { $0.id == screen.id } }
        return gone.map { .screenClosed(id: $0.id) }
    }

    /// On its own, or shown by one of the containers that are there for whole
    /// screens. Many apps put such a container into a controller of their own,
    /// for a menu at the side or a player at the bottom. That one is only a
    /// frame, and no screen.
    private static func isWholeScreen(_ controller: UIViewController) -> Bool {
        guard !isPager(controller), !showsScreens(controller), !controller.children.contains(where: showsScreens)
        else { return false }
        var parent = controller.parent
        while let container = parent, !showsScreens(container) {
            // Pages can also be a small part of a screen, like its pictures.
            guard isPager(container) else { return false }
            parent = container.parent
        }
        return true
    }

    private static func showsScreens(_ controller: UIViewController) -> Bool {
        controller is UINavigationController || controller is UITabBarController || controller is UISplitViewController
    }

    private static func isPager(_ controller: UIViewController) -> Bool { controller is UIPageViewController }

    private func name(of controller: UIViewController) -> String? {
        let type: AnyClass = object_getClass(controller) ?? Swift.type(of: controller)
        if let known = names[ObjectIdentifier(type)] { return known }
        let name = Self.ownClass(type).map { String(describing: $0) }
        names[ObjectIdentifier(type)] = .some(name)
        return name
    }

    /// The class itself, or the one the system derived it from while the app
    /// runs. Nil when it does not come with the app's own code. SwiftUI's
    /// controllers are made at run time too, from classes of Apple's.
    private static func ownClass(_ type: AnyClass) -> AnyClass? {
        var type: AnyClass? = type
        while let candidate = type {
            if let image = class_getImageName(candidate) {
                let folder = URL(fileURLWithPath: String(cString: image)).deletingLastPathComponent()
                return folder.resolvingSymlinksInPath().path == appFolder ? candidate : nil
            }
            type = class_getSuperclass(candidate)
        }
        return nil
    }

    /// Frameworks lie in folders of their own.
    private static let appFolder = Bundle.main.bundleURL.resolvingSymlinksInPath().path
}

extension AutomaticCapture {
    // MARK: - Screens

    /// A view controller appeared, whichever it is.
    func screenAppeared(_ controller: UIViewController, at: Date) {
        guard wants("rh_screens"), let screen = screens.appeared(controller) else { return }
        note(screen, for: "rh_screens", at: at)
    }

    /// The app is about to be left. The screen that gets the exit is the one
    /// that is showing, and nobody told when a sheet in front of it closed.
    func lookAtScreens() {
        guard wants("rh_screens") else { return }
        let at = Date()
        screens.closed().forEach { note($0, for: "rh_screens", at: at) }
    }
}
#endif
