#if os(iOS) && !targetEnvironment(macCatalyst)
import ObjectiveC
import StoreKit
import UIKit
import UserNotifications

/// The methods the capture wraps, because no notification tells what they
/// know. All of them are in Apple's public headers.
///
/// Each one is wrapped once per process, on the narrowest class there is. The
/// original runs first, with the same arguments, on the same thread. What is
/// only passed on stays a plain pointer, so nothing is retained or copied on
/// the way. A wrap is never taken back: another SDK may have wrapped the method
/// after us, and would lose its own.
enum MethodWraps {
    /// `+[SKStoreReviewController requestReviewInScene:]`. Every way to ask
    /// for a rating ends here, also the older one without a scene, so wrapping
    /// that too would count twice.
    static let reviewRequest: Void = {
        let selector = NSSelectorFromString("requestReviewInScene:")
        guard let controller = NSClassFromString("SKStoreReviewController"),
              let method = class_getClassMethod(controller, selector)
        else { return }
        typealias Original = @convention(c) (AnyObject, Selector, AnyObject?) -> Void
        let original = unsafeBitCast(method_getImplementation(method), to: Original.self)
        let wrap: @convention(block) (AnyObject, AnyObject?) -> Void = { this, scene in
            let at = Date()
            original(this, selector, scene)
            AutomaticCapture.shared.reviewRequested(at: at)
        }
        method_setImplementation(method, imp_implementationWithBlock(wrap))
    }()

    /// `-[UIApplication openURL:options:completionHandler:]`. SwiftUI's
    /// `openURL` and `Link` end here too.
    static let openedLink: Void = {
        let selector = #selector(UIApplication.open(_:options:completionHandler:))
        guard let method = class_getInstanceMethod(UIApplication.self, selector) else { return }
        // The options and the handler pass through untouched.
        typealias Original = @convention(c) (
            AnyObject, Selector, NSURL?, UnsafeRawPointer?, UnsafeRawPointer?
        ) -> Void
        let original = unsafeBitCast(method_getImplementation(method), to: Original.self)
        let wrap: @convention(block) (
            AnyObject, NSURL?, UnsafeRawPointer?, UnsafeRawPointer?
        ) -> Void = { this, url, options, handler in
            let at = Date()
            original(this, selector, url, options, handler)
            if let url { AutomaticCapture.shared.linkOpened(url as URL, at: at) }
        }
        method_setImplementation(method, imp_implementationWithBlock(wrap))
    }()

    /// `-[UIActivityViewController viewDidAppear:]`, for this class only.
    static let shareSheet: Void = appearance(of: UIActivityViewController.self) { sheet, _ in
        if let sheet = sheet as? UIActivityViewController { AutomaticCapture.shared.shareSheetAppeared(sheet) }
    }

    /// `-[SKStoreProductViewController viewDidAppear:]`, the same way.
    static let storeSheet: Void = appearance(of: SKStoreProductViewController.self) { sheet, at in
        // Not when it is back from something it had opened itself.
        guard sheet.isBeingPresented || sheet.isMovingToParent else { return }
        AutomaticCapture.shared.storeSheetAppeared(at: at)
    }

    /// `-[UIViewController viewDidAppear:]`, which every view controller calls.
    static let screen: Void = appearance(of: UIViewController.self) { controller, at in
        AutomaticCapture.shared.screenAppeared(controller, at: at)
    }

    private static func appearance(
        of owner: UIViewController.Type, _ seen: @escaping (UIViewController, Date) -> Void
    ) {
        let selector = #selector(UIViewController.viewDidAppear(_:))
        guard let method = class_getInstanceMethod(owner, selector) else { return }
        typealias Original = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
        let own = method_getImplementation(method)
        let parent: AnyClass? = class_getSuperclass(owner)
        let inherited = parent.flatMap { class_getInstanceMethod($0, selector) } == method
        let wrap: @convention(block) (AnyObject, ObjCBool) -> Void = { this, animated in
            let at = Date()
            // An inherited method is looked up each time, so a wrap somebody
            // puts on the parent class later still runs.
            let original = (inherited ? class_getMethodImplementation(parent, selector) : nil) ?? own
            unsafeBitCast(original, to: Original.self)(this, selector, animated)
            if let controller = this as? UIViewController { seen(controller, at) }
        }
        let implementation = imp_implementationWithBlock(wrap)
        // Adds the method when it was only inherited, so no other class is
        // touched, and does nothing when the class has its own.
        if !class_addMethod(owner, selector, implementation, method_getTypeEncoding(method)) {
            method_setImplementation(method, implementation)
        }
    }

    // MARK: What opens the app

    /// `-[UIScene initWithSession:connectionOptions:]`. An initializer takes
    /// over the object it is called on and gives back one that belongs to the
    /// caller, so both have to stay plain pointers here.
    static let madeScene: Void = {
        let selector = NSSelectorFromString("initWithSession:connectionOptions:")
        guard let method = class_getInstanceMethod(UIScene.self, selector) else { return }
        typealias Original = @convention(c) (
            UnsafeRawPointer, Selector, UnsafeRawPointer?, UIScene.ConnectionOptions?
        ) -> UnsafeRawPointer?
        let original = unsafeBitCast(method_getImplementation(method), to: Original.self)
        let wrap: @convention(block) (
            UnsafeRawPointer, UnsafeRawPointer?, UIScene.ConnectionOptions?
        ) -> UnsafeRawPointer? = { this, session, options in
            let at = Date()
            let scene = original(this, selector, session, options)
            if let options { AutomaticCapture.shared.sceneMade(with: options, at: at) }
            return scene
        }
        method_setImplementation(method, imp_implementationWithBlock(wrap))
    }()

    /// `scene(_:openURLContexts:)` and `scene(_:continue:)` of a scene's
    /// delegate.
    static func sceneDelegate(_ delegate: AnyObject) {
        typealias Original = @convention(c) (AnyObject, Selector, UnsafeRawPointer?, AnyObject?) -> Void
        typealias Wrap = @convention(block) (AnyObject, UnsafeRawPointer?, AnyObject?) -> Void
        let links = NSSelectorFromString("scene:openURLContexts:")
        wrap(links, of: delegate) { method in
            let original = unsafeBitCast(method, to: Original.self)
            let wrap: Wrap = { this, scene, contexts in
                let at = Date()
                original(this, links, scene, contexts)
                guard let contexts = contexts as? Set<UIOpenURLContext> else { return }
                AutomaticCapture.shared.linksArrived(contexts, [], at: at)
            }
            return wrap
        }
        let activities = NSSelectorFromString("scene:continueUserActivity:")
        wrap(activities, of: delegate) { method in
            let original = unsafeBitCast(method, to: Original.self)
            let wrap: Wrap = { this, scene, activity in
                let at = Date()
                original(this, activities, scene, activity)
                guard let activity = activity as? NSUserActivity else { return }
                AutomaticCapture.shared.linksArrived([], [activity], at: at)
            }
            return wrap
        }
    }

    /// `userNotificationCenter(_:didReceive:withCompletionHandler:)`, which is
    /// also what an `async` one is for the system.
    static func notificationDelegate(_ delegate: AnyObject) {
        let selector = NSSelectorFromString(
            "userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:"
        )
        typealias Original = @convention(c) (
            AnyObject, Selector, UnsafeRawPointer?, AnyObject?, UnsafeRawPointer?
        ) -> Void
        wrap(selector, of: delegate) { method in
            let original = unsafeBitCast(method, to: Original.self)
            let wrap: @convention(block) (
                AnyObject, UnsafeRawPointer?, AnyObject?, UnsafeRawPointer?
            ) -> Void = { this, center, response, done in
                let at = Date()
                original(this, selector, center, response, done)
                guard let response = response as? UNNotificationResponse else { return }
                AutomaticCapture.shared.notificationUsed(response, at: at)
            }
            return wrap
        }
    }

    // MARK: Sign-ins

    /// The two sheets of the system, once their framework is there. An app
    /// without a sign-in never loads it.
    static func signIns() {
        if let session: AnyClass = NSClassFromString("ASWebAuthenticationSession") { webSignIn(session) }
        if let controller: AnyClass = NSClassFromString("ASAuthorizationController") { authorization(controller) }
    }

    /// Both initializers, for the block that hears the end, and `start`, for
    /// the time.
    private static func webSignIn(_ owner: AnyClass) {
        // See `madeScene` for the pointers.
        typealias Original = @convention(c) (
            UnsafeRawPointer, Selector, NSURL?, UnsafeRawPointer?, UnsafeRawPointer?
        ) -> UnsafeRawPointer?
        typealias Wrap = @convention(block) (
            UnsafeRawPointer, NSURL?, UnsafeRawPointer?, UnsafeRawPointer?
        ) -> UnsafeRawPointer?
        for name in ["initWithURL:callbackURLScheme:completionHandler:", "initWithURL:callback:completionHandler:"] {
            let selector = NSSelectorFromString(name)
            wrap(selector, in: owner) { method in
                let original = unsafeBitCast(method, to: Original.self)
                let wrap: Wrap = { this, url, callback, answer in
                    guard let ours = AutomaticCapture.shared.webSignInIsMade(for: url, answer: answer) else {
                        return original(this, selector, url, callback, answer)
                    }
                    let session = withExtendedLifetime(ours.block) {
                        original(this, selector, url, callback, Unmanaged.passUnretained(ours.block).toOpaque())
                    }
                    if let session {
                        AutomaticCapture.shared.webSignIn(
                            on: Unmanaged<AnyObject>.fromOpaque(session).takeUnretainedValue(), is: ours.run
                        )
                    }
                    return session
                }
                return wrap
            }
        }
        let start = NSSelectorFromString("start")
        wrap(start, in: owner) { method in
            typealias Start = @convention(c) (AnyObject, Selector) -> ObjCBool
            let original = unsafeBitCast(method, to: Start.self)
            let wrap: @convention(block) (AnyObject) -> ObjCBool = { this in
                let run = AutomaticCapture.shared.signIn(on: this)
                run?.started(at: Date())
                let isOn = original(this, start)
                if !isOn.boolValue { run?.started(at: nil) }
                return isOn
            }
            return wrap
        }
    }

    /// Both ways to ask for the sheet. Its delegate hears the end.
    private static func authorization(_ owner: AnyClass) {
        let plain = NSSelectorFromString("performRequests")
        wrap(plain, in: owner) { method in
            typealias Original = @convention(c) (AnyObject, Selector) -> Void
            let original = unsafeBitCast(method, to: Original.self)
            let wrap: @convention(block) (AnyObject) -> Void = { this in
                AutomaticCapture.shared.authorizationStarts(this, isQuiet: false) { original(this, plain) }
            }
            return wrap
        }
        let withOptions = NSSelectorFromString("performRequestsWithOptions:")
        wrap(withOptions, in: owner) { method in
            typealias Original = @convention(c) (AnyObject, Selector, UInt) -> Void
            let original = unsafeBitCast(method, to: Original.self)
            let wrap: @convention(block) (AnyObject, UInt) -> Void = { this, options in
                // The first bit asks for the sheet only when a credential is
                // at hand.
                AutomaticCapture.shared.authorizationStarts(this, isQuiet: options & 1 != 0) {
                    original(this, withOptions, options)
                }
            }
            return wrap
        }
    }

    static func authorizationDelegate(_ delegate: AnyObject) {
        typealias Original = @convention(c) (AnyObject, Selector, AnyObject?, AnyObject?) -> Void
        for name in [
            "authorizationController:didCompleteWithAuthorization:", "authorizationController:didCompleteWithError:",
        ] {
            let selector = NSSelectorFromString(name)
            wrap(selector, of: delegate) { method in
                let original = unsafeBitCast(method, to: Original.self)
                let wrap: @convention(block) (AnyObject, AnyObject?, AnyObject?) -> Void = { this, controller, answer in
                    AutomaticCapture.shared.authorizationEnds(controller, answer) {
                        original(this, selector, controller, answer)
                    }
                }
                return wrap
            }
        }
    }

    // MARK: Once each

    private struct Wrapped: Hashable {
        var owner: ObjectIdentifier
        var selector: Selector
    }

    private static let lock = NSLock()
    private static var wrapped: Set<Wrapped> = []

    /// A method of the app's own delegate, on the class that defines it. A
    /// delegate without the method stays without it, because the system asks
    /// for what it can do.
    private static func wrap(_ selector: Selector, of delegate: AnyObject, _ make: (IMP) -> Any) {
        guard var owner: AnyClass = object_getClass(delegate),
              let method = class_getInstanceMethod(owner, selector)
        else { return }
        while let parent = class_getSuperclass(owner), class_getInstanceMethod(parent, selector) == method {
            owner = parent
        }
        wrap(selector, in: owner, make)
    }

    /// `make` gets the original and returns the block that runs in its place.
    private static func wrap(_ selector: Selector, in owner: AnyClass, _ make: (IMP) -> Any) {
        guard let method = class_getInstanceMethod(owner, selector) else { return }
        lock.lock()
        defer { lock.unlock() }
        guard wrapped.insert(Wrapped(owner: ObjectIdentifier(owner), selector: selector)).inserted else { return }
        method_setImplementation(method, imp_implementationWithBlock(make(method_getImplementation(method))))
    }
}

/// Listens to the public completion handler of one share sheet and passes the
/// call on to the app's.
final class ShareSheetWatch {
    /// The types of `completionWithItemsHandler`, untouched on the way through.
    private typealias Handler = @convention(block) (NSString?, ObjCBool, AnyObject?, AnyObject?) -> Void

    private var ours: ObjectIdentifier?
    private var told = false

    /// Tells once how the sheet ended: the activity type, if one was chosen,
    /// and whether it was completed. Nothing about what is shared.
    static func watch(
        _ sheet: UIActivityViewController, key: UnsafeRawPointer,
        ended: @escaping (_ type: String?, _ completed: Bool) -> Void
    ) {
        let get = #selector(getter: UIActivityViewController.completionWithItemsHandler)
        let set = #selector(setter: UIActivityViewController.completionWithItemsHandler)
        let theirs = sheet.perform(get)?.takeUnretainedValue()
        let before = objc_getAssociatedObject(sheet, key) as? ShareSheetWatch
        if let before {
            // A sheet appears again when it comes back from the mail or message
            // it had opened. Its answer is known then, or still awaited.
            if before.told ? (theirs == nil && !sheet.isBeingPresented) : (theirs.map(ObjectIdentifier.init) == before.ours) {
                return
            }
        }
        // Somebody else put a handler around ours, which still runs.
        let watch = before.flatMap { $0.told ? nil : $0 } ?? ShareSheetWatch()
        let handler: Handler = { type, completed, items, error in
            if let theirs { unsafeBitCast(theirs, to: Handler.self)(type, completed, items, error) }
            guard !watch.told else { return }
            watch.told = true
            ended(type as String?, completed.boolValue)
        }
        let block = unsafeBitCast(handler, to: AnyObject.self)
        watch.ours = ObjectIdentifier(block)
        objc_setAssociatedObject(sheet, key, watch, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        _ = sheet.perform(set, with: block)
    }
}
#endif
