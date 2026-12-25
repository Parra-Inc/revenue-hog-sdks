import Foundation

/// The few words a sign-in is recorded with. Nobody's name, address or token
/// is ever looked at.
enum SignInRules {
    /// A host stands for itself and for everything in front of a dot.
    private static let providers: [(host: String, name: String)] = [
        ("accounts.google.com", "google"),
        ("appleid.apple.com", "apple"),
        ("facebook.com", "facebook"),
        ("login.microsoftonline.com", "microsoft"),
        ("login.live.com", "microsoft"),
        ("github.com", "github"),
        ("x.com", "x"),
        ("twitter.com", "x"),
        ("discord.com", "discord"),
    ]

    /// `other` is never named: on some networks the host is the server a
    /// person is on.
    static func provider(host: String?) -> String {
        guard let host = host?.lowercased() else { return "other" }
        return providers.first { host == $0.host || host.hasSuffix("." + $0.host) }?.name ?? "other"
    }

    /// Whether a page signs people out. Sign-in SDKs open it in the same sheet.
    static func isSignOut(path: String?) -> Bool {
        let path = (path ?? "").lowercased().split(separator: "/").map { $0.filter(\.isLetter) }
        return ["logout", "signout", "logoff", "signoff", "endsession"].contains(path.last)
            || path.suffix(2) == ["session", "end"]
    }

    // What a sign-in sheet of the system was asked for, and what came of it, by
    // the public names of Apple's classes. A saved password and a new passkey
    // are not in here, because neither is a sign-in with someone.
    static let requests = [
        "ASAuthorizationAppleIDRequest": "apple",
        "ASAuthorizationPlatformPublicKeyCredentialAssertionRequest": "passkey",
        "ASAuthorizationSecurityKeyPublicKeyCredentialAssertionRequest": "passkey",
    ]
    static let credentials = [
        "ASAuthorizationAppleIDCredential": "apple",
        "ASAuthorizationPlatformPublicKeyCredentialAssertion": "passkey",
        "ASAuthorizationSecurityKeyPublicKeyCredentialAssertion": "passkey",
    ]

    /// `cancelled` is the system's own error for it, and it has two of them.
    static func result(domain: String, code: Int) -> String {
        switch (domain, code) {
        case ("com.apple.AuthenticationServices.WebAuthenticationSession", 1),
             ("com.apple.AuthenticationServices.AuthorizationError", 1001): return "cancelled"
        default: return "failed"
        }
    }

    /// Whole seconds and tenths. Nil when nobody saw the start.
    static func seconds(from start: Date?, to end: Date) -> Double? {
        start.map { (min(max(end.timeIntervalSince($0), 0), 600) * 10).rounded() / 10 }
    }
}

/// One sign-in that is under way. It hangs on the system's object for it and
/// goes with that.
final class SignInRun: @unchecked Sendable {
    /// Nil when it is about nothing that is recorded.
    let provider: String?
    /// A sheet that only comes up when there is something to sign in with. Its
    /// cancel means that there was nothing.
    let isQuiet: Bool

    /// While the app asks for the sheet. Only used on the thread it does that
    /// on.
    var isStarting = false

    private let lock = NSLock()
    private var startedAt: Date?
    private var isOver = false

    init(provider: String?, isQuiet: Bool = false, startedAt: Date? = nil) {
        self.provider = provider
        self.isQuiet = isQuiet
        self.startedAt = startedAt
    }

    /// Nil when it did not start after all.
    func started(at: Date?) {
        lock.lock()
        defer { lock.unlock() }
        startedAt = at
    }

    /// Returns what to record. Nil when that was done before.
    func finished(as provider: String?, _ result: String, at: Date) -> [String: any Sendable]? {
        lock.lock()
        defer { lock.unlock() }
        guard !isOver else { return nil }
        isOver = true
        guard let provider, !isQuiet || result == "finished" else { return nil }
        var properties: [String: any Sendable] = ["provider": provider, "result": result]
        properties["seconds"] = SignInRules.seconds(from: startedAt, to: at)
        return properties
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import ObjectiveC

/// How a web sign-in tells the app that it is over.
typealias WebSignInAnswer = @convention(block) (NSURL?, NSError?) -> Void

extension AutomaticCapture {
    // MARK: - Sign-ins

    /// A web sign-in is being made. Returns the block to give to the system in
    /// place of the app's, and the run to hang on the session. Nil when there
    /// is nothing to listen to.
    func webSignInIsMade(for url: NSURL?, answer: UnsafeRawPointer?) -> (block: AnyObject, run: SignInRun)? {
        guard wants("rh_sign_in_finished"), let answer, !SignInRules.isSignOut(path: url?.path) else { return nil }
        let given = Unmanaged<AnyObject>.fromOpaque(answer).takeUnretainedValue()
        // One initializer of the system can call the other with our block.
        guard objc_getAssociatedObject(given, associationKey) == nil else { return nil }
        // The app's block may still live on the stack of whoever is calling.
        let theirs = given.copy() as AnyObject
        let run = SignInRun(provider: SignInRules.provider(host: url?.host))
        let ours: WebSignInAnswer = { url, error in
            unsafeBitCast(theirs, to: WebSignInAnswer.self)(url, error)
            let result = error.map { SignInRules.result(domain: $0.domain, code: $0.code) } ?? "finished"
            AutomaticCapture.shared.ended(run, as: run.provider, result)
        }
        let block = unsafeBitCast(ours, to: AnyObject.self)
        _ = isNew(block)
        return (block, run)
    }

    /// The system made the session, and starts it now or never.
    func webSignIn(on session: AnyObject, is run: SignInRun) {
        objc_setAssociatedObject(session, associationKey, run, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
    }

    func signIn(on object: AnyObject) -> SignInRun? {
        objc_getAssociatedObject(object, associationKey) as? SignInRun
    }

    /// The system's own sign-in sheet is about to come up. `perform` asks for
    /// it, and is always called.
    func authorizationStarts(_ controller: AnyObject, isQuiet: Bool, _ perform: () -> Void) {
        // One way to ask can call the other, and the first knows more.
        guard wants("rh_sign_in_finished"), signIn(on: controller)?.isStarting != true else { return perform() }
        let requests = read("authorizationRequests", of: controller) as? [AnyObject] ?? []
        let provider = requests.lazy.compactMap { self.word(for: $0, in: SignInRules.requests) }.first
        // Together with a saved password it is Apple's way to offer what there
        // is, and it shows nothing when there is nothing.
        let isOffer = requests.contains { word(for: $0, in: ["ASAuthorizationPasswordRequest": ""]) != nil }
        let run = SignInRun(provider: provider, isQuiet: isQuiet || isOffer, startedAt: Date())
        objc_setAssociatedObject(controller, associationKey, run, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        // Before the sheet, because an answer could come right away.
        if let delegate = read("delegate", of: controller) { MethodWraps.authorizationDelegate(delegate) }
        run.isStarting = true
        perform()
        run.isStarting = false
    }

    /// The sheet is gone. `answer` is what the app's delegate is told, and
    /// `pass` tells it.
    func authorizationEnds(_ controller: AnyObject?, _ answer: AnyObject?, _ pass: () -> Void) {
        // The app may start the next one while it is told about this one.
        let run = controller.flatMap(signIn)
        pass()
        guard wants("rh_sign_in_finished"), let answer else { return }
        if let error = answer as? NSError {
            if let run { ended(run, as: run.provider, SignInRules.result(domain: error.domain, code: error.code)) }
            return
        }
        // A class can pass it on to its parent, and then both were wrapped.
        guard isNew(answer) else { return }
        let provider = read("credential", of: answer).flatMap { word(for: $0, in: SignInRules.credentials) }
        // One that AutoFill offered has no start.
        ended(run ?? SignInRun(provider: nil), as: provider, "finished")
    }

    private func ended(_ run: SignInRun, as provider: String?, _ result: String) {
        let at = Date()
        guard let properties = run.finished(as: provider, result, at: at) else { return }
        tell("rh_sign_in_finished", properties, at: at)
    }

    /// Reads a public property without linking the framework it is from.
    private func read(_ property: String, of object: AnyObject) -> AnyObject? {
        let getter = NSSelectorFromString(property)
        guard object.responds(to: getter) else { return nil }
        return object.perform(getter)?.takeUnretainedValue()
    }

    private func word(for object: AnyObject, in words: [String: String]) -> String? {
        words.first { name, _ in NSClassFromString(name).map { object.isKind(of: $0) } ?? false }?.value
    }
}
#endif
