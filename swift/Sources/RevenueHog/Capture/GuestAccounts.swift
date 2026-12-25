import Foundation

/// The anonymous accounts of Firebase Authentication. Firebase gives everybody
/// who has not signed in an ID like any other, and most people get a new one
/// when they sign in.
///
/// The SDK does not depend on Firebase. It finds it by the public names of its
/// classes, and only asks about the ID the app itself has just reported.
enum GuestAccounts {
    /// Whether this ID is the one of an anonymous account. Nil when Firebase is
    /// not in the app, or when it is not the ID of the current Firebase user.
    @Sendable static func isGuest(_ userId: String) -> Bool? {
        // The IDs Firebase makes up. Nothing is touched for any other.
        guard userId.utf8.count == 28,
              userId.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) }),
              // Without a default app Firebase ends the process when it is
              // asked for its `Auth`.
              let app = NSClassFromString("FIRApp"), get("defaultApp", of: app) != nil,
              let authClass = NSClassFromString("FIRAuth"), let auth = get("auth", of: authClass),
              let user = get("currentUser", of: auth), get("uid", of: user) as? String == userId,
              let account = user as? NSObject, account.responds(to: NSSelectorFromString("isAnonymous"))
        else { return nil }
        return account.value(forKey: "isAnonymous") as? Bool
    }

    private static func get(_ name: String, of owner: AnyObject) -> AnyObject? {
        let getter = NSSelectorFromString(name)
        guard let owner = owner as? NSObjectProtocol, owner.responds(to: getter) else { return nil }
        return owner.perform(getter)?.takeUnretainedValue()
    }
}
