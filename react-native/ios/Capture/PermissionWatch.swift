import Foundation

/// Tells an answer to a permission question from what the statuses were
/// before and are now. Free of the frameworks it is about, so it can be tested
/// anywhere.
struct PermissionWatch {
    struct Answer: Equatable {
        var permission: String
        var answer: String
        /// `prompt` or `settings`, sent as `where`.
        var place: String
    }

    static let notAsked = "not_asked"
    /// Permission to add photos and see none. A status of its own at the
    /// system, but the same question to the person.
    static let addingPhotos = "photos_add"

    /// `restricted` is a rule of the device, and `ephemeral` comes with an app
    /// clip. Neither is somebody's answer.
    private static let answers: Set<String> = ["allowed", "denied", "limited", "provisional"]

    /// The status of each permission as it was last found, empty before the
    /// first look.
    var known: [String: String] = [:]

    /// Remembers `found` and returns what people answered since the last look.
    /// A permission that is seen for the first time is only remembered.
    mutating func look(_ found: [String: String]) -> [Answer] {
        let before = known
        known.merge(found) { _, new in new }
        var out: [Answer] = []
        for permission in found.keys.sorted() {
            guard let old = before[permission], let new = found[permission],
                  old != new, Self.answers.contains(new)
            else { continue }
            let place: String
            if old == Self.notAsked { place = "prompt" }
            else if Self.answers.contains(old) { place = "settings" }
            else { continue }
            if permission == Self.addingPhotos {
                // Full access includes adding, so one answer changes both.
                if let photos = found["photos"], photos != before["photos"] { continue }
                out.append(Answer(permission: "photos", answer: new, place: place))
            } else {
                out.append(Answer(permission: permission, answer: new, place: place))
            }
        }
        return out
    }

    /// The word for a status as the system numbers it. All of Apple's
    /// frameworks agree up to 3, except for notifications.
    static func status(_ permission: String, _ raw: Int) -> String? {
        if permission == "push" {
            return [0: notAsked, 1: "denied", 2: "allowed", 3: "provisional", 4: "ephemeral"][raw]
        }
        switch raw {
        case 0: return notAsked
        case 1: return "restricted"
        case 2: return "denied"
        case 3: return "allowed"
        // Some photos or some contacts, but location while the app is in use
        // and a calendar that may only be added to.
        case 4: return ["photos", "contacts"].contains(permission) ? "limited" : "allowed"
        default: return nil
        }
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import UserNotifications

/// Reads the statuses, and never what a permission protects. The classes are
/// looked up by their public names and only when the app has loaded their
/// framework, so the SDK links none of them and the app needs no purpose text
/// because of it.
enum PermissionReader {
    /// Everything but notifications, which can only be asked for.
    static func read() -> [String: String] {
        var found: [String: String] = [:]
        func add(_ permission: String, _ raw: Int?, as key: String? = nil) {
            guard let raw, let status = PermissionWatch.status(permission, raw) else { return }
            found[key ?? permission] = status
        }
        add("tracking", plain("ATTrackingManager", "trackingAuthorizationStatus"))
        add("location", short("CLLocationManager", "authorizationStatus"))
        // The values of AVMediaType.video and .audio.
        add("camera", with("vide", "AVCaptureDevice", "authorizationStatusForMediaType:"))
        add("microphone", with("soun", "AVCaptureDevice", "authorizationStatusForMediaType:"))
        // The access levels: 1 to add only, 2 to read and write.
        let photos = "authorizationStatusForAccessLevel:"
        add("photos", with(2, "PHPhotoLibrary", photos) ?? plain("PHPhotoLibrary", "authorizationStatus"))
        add("photos", with(1, "PHPhotoLibrary", photos), as: PermissionWatch.addingPhotos)
        // The one kind of contacts there is, and events rather than reminders.
        add("contacts", with(0, "CNContactStore", "authorizationStatusForEntityType:"))
        add("calendar", with(0, "EKEventStore", "authorizationStatusForEntityType:"))
        return found
    }

    static func readPush(_ done: @escaping @Sendable (String) -> Void) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            if let status = PermissionWatch.status("push", settings.authorizationStatus.rawValue) { done(status) }
        }
    }

    // Each way to call one of these class methods. The types have to match the
    // public declaration, or the number that comes back is wrong.

    private static func plain(_ owner: String, _ name: String) -> Int? {
        typealias Status = @convention(c) (AnyObject, Selector) -> Int
        return find(owner, name, Status.self).map { $0.call($0.owner, $0.selector) }
    }

    /// Core Location numbers its statuses in 32 bits.
    private static func short(_ owner: String, _ name: String) -> Int? {
        typealias Status = @convention(c) (AnyObject, Selector) -> Int32
        return find(owner, name, Status.self).map { Int($0.call($0.owner, $0.selector)) }
    }

    private static func with(_ argument: Int, _ owner: String, _ name: String) -> Int? {
        typealias Status = @convention(c) (AnyObject, Selector, Int) -> Int
        return find(owner, name, Status.self).map { $0.call($0.owner, $0.selector, argument) }
    }

    private static func with(_ argument: String, _ owner: String, _ name: String) -> Int? {
        typealias Status = @convention(c) (AnyObject, Selector, NSString) -> Int
        return find(owner, name, Status.self).map { $0.call($0.owner, $0.selector, argument as NSString) }
    }

    private static func find<Call>(
        _ owner: String, _ name: String, _ type: Call.Type
    ) -> (owner: AnyClass, selector: Selector, call: Call)? {
        let selector = NSSelectorFromString(name)
        guard let owner = NSClassFromString(owner), let method = class_getClassMethod(owner, selector) else { return nil }
        return (owner, selector, unsafeBitCast(method_getImplementation(method), to: type))
    }
}
#endif
