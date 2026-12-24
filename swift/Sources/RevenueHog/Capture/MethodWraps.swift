#if os(iOS) && !targetEnvironment(macCatalyst)
import ObjectiveC
import UIKit

/// The three methods the capture wraps, because no notification tells what
/// they know. All of them are in Apple's public headers.
///
/// Each one is wrapped once per process, on the narrowest class there is. The
/// original runs first, with the same arguments, on the same thread. A wrap is
/// never taken back: another SDK may have wrapped the method after us, and
/// would lose its own.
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
    static let shareSheet: Void = {
        let selector = #selector(UIViewController.viewDidAppear(_:))
        let sheet: AnyClass = UIActivityViewController.self
        guard let method = class_getInstanceMethod(sheet, selector) else { return }
        typealias Original = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
        let own = method_getImplementation(method)
        let parent: AnyClass? = class_getSuperclass(sheet)
        let inherited = parent.flatMap { class_getInstanceMethod($0, selector) } == method
        let wrap: @convention(block) (AnyObject, ObjCBool) -> Void = { this, animated in
            // An inherited method is looked up each time, so a wrap somebody
            // puts on the parent class later still runs.
            let original = (inherited ? class_getMethodImplementation(parent, selector) : nil) ?? own
            unsafeBitCast(original, to: Original.self)(this, selector, animated)
            if let sheet = this as? UIActivityViewController {
                AutomaticCapture.shared.shareSheetAppeared(sheet)
            }
        }
        let implementation = imp_implementationWithBlock(wrap)
        // Adds the method when it was only inherited, so no other class is
        // touched, and does nothing when the class has its own.
        if !class_addMethod(sheet, selector, implementation, method_getTypeEncoding(method)) {
            method_setImplementation(method, implementation)
        }
    }()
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
        if let before = objc_getAssociatedObject(sheet, key) as? ShareSheetWatch {
            // A sheet appears again when it comes back from the mail or message
            // it had opened. Its answer is known then, or still awaited.
            if before.told ? (theirs == nil && !sheet.isBeingPresented) : (theirs.map(ObjectIdentifier.init) == before.ours) {
                return
            }
        }
        let watch = ShareSheetWatch()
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
