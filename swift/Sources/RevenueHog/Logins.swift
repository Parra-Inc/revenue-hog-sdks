import Foundation

/// Who the person behind an ID given to `identify` is. One person who gets two
/// IDs would count as two users, and two people taken for one cannot be told
/// apart again. All three SDKs follow these rules, and their tests run the same
/// cases (`docs/logins.json`).
enum LoginRules {
    enum Person: String {
        /// Nobody had an ID here so far.
        case first
        /// The one who is known already.
        case known
        /// The guest of the app who was here until now, and who signed in.
        case guest
        /// Most likely the one whose ID came a moment ago: an app that has two
        /// IDs for a person reports them in one go.
        case soon
        /// A guest after somebody who was none, so that one signed out.
        case signedOut
        /// Somebody else.
        case another
    }

    /// The user who is known here until now.
    struct Current {
        var id: String
        /// Nil when nobody said it.
        var isGuest: Bool?
        /// The IDs that this person had on this device before.
        var earlier: [String] = []
        /// How long ago this ID came. Nil when an earlier launch reported it.
        var seconds: TimeInterval?
    }

    static let secondsForSoon: TimeInterval = 10

    static func person(behind id: String, isGuest: Bool?, after current: Current?) -> Person {
        guard let current else { return .first }
        if id == current.id || current.earlier.contains(id) { return .known }
        if current.isGuest == true { return .guest }
        if isGuest == true { return .signedOut }
        if current.isGuest == nil, let seconds = current.seconds, (0...secondsForSoon).contains(seconds) {
            return .soon
        }
        return .another
    }

    /// What code passes when it has no ID. Everybody without one would become
    /// the same user.
    static func isNobody(_ id: String) -> Bool { nobody.contains(id.lowercased()) }

    private static let nobody: Set<String> = [
        "", "null", "(null)", "<null>", "nil", "none", "undefined", "unidentified", "unknown", "nan", "no_user",
        "anonymous", "guest", "true", "false", "0", "-1", "[]", "{}", "[object object]", "not_authenticated",
        "\u{0}", "00000000-0000-0000-0000-000000000000",
    ]

    /// The IDs that RevenueCat and Superwall make up for people without one.
    static func isMadeUp(_ id: String) -> Bool {
        id.hasPrefix("$RCAnonymousID:") || id.hasPrefix("$SuperwallAlias:")
    }

    /// Whether the app's server can have signed an ID with this: an HMAC-SHA256
    /// in hex.
    static func isHash(_ text: String) -> Bool {
        text.utf8.count == 64 && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0 | 32) }
    }
}

/// Whether the current user is a guest of the app: somebody with an ID who has
/// not signed in.
enum Guest: String, Codable {
    /// The app said so.
    case yes
    /// The app said that it is an account.
    case no
    /// The SDK knows it from the ID, or from Firebase.
    case found

    init(_ isGuest: Bool) { self = isGuest ? .yes : .no }

    var isGuest: Bool { self != .no }
}

/// A login as it is written down: what the server hears, and what this device
/// remembers.
struct Login: Codable, Equatable {
    var request: IdentifyPayload
    var guest: Guest?
    /// What the app asked for since. It goes out after the login.
    var next: [PendingRequest]?

    var userId: String { request.appUserId }
}

extension HogClient {
    // MARK: - Logins

    /// What is left to do after `logIn`.
    enum LoginNews {
        /// The current user again, as at every launch.
        case known(IdentifyPayload)
        /// A login, which is in `Storage.logins`.
        case login
    }

    func identify(
        userId: String, guest: Guest? = nil, userHash: String? = nil, attributes: [String: String]? = nil
    ) async {
        guard let news = logIn(userId, guest: guest, userHash: userHash, attributes: attributes, at: now())
        else { return }
        await report(news)
    }

    /// The first half of `identify`: from here on everything is about the new
    /// user. It waits for nothing, so calls take effect in their order. Nil when
    /// the ID is none.
    func logIn(
        _ userId: String, guest: Guest?, userHash: String? = nil, attributes: [String: String]? = nil, at: Date
    ) -> LoginNews? {
        let id = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !LoginRules.isNobody(id) else {
            log.warn("identify: \"\(id)\" is no user ID, ignored. If somebody signed out, call reset()")
            return nil
        }
        let guest = guest ?? (LoginRules.isMadeUp(id) ? .found : nil)
        let hash = userHash?.trimmingCharacters(in: .whitespacesAndNewlines)
        let userHash = hash.flatMap { LoginRules.isHash($0) ? $0 : nil }
        if hash != nil, userHash == nil {
            log.warn("identify: userHash ignored, it has to be an HMAC-SHA256 in hex (64 characters)")
        }
        let current = storage.userId.map {
            LoginRules.Current(
                id: $0,
                // A version before 0.13.0 did not write down that it is a guest.
                isGuest: storage.guest?.isGuest ?? (LoginRules.isMadeUp($0) ? true : nil),
                earlier: storage.earlierIds,
                seconds: loggedInAt.map(at.timeIntervalSince)
            )
        }
        let person = LoginRules.person(behind: id, isGuest: guest?.isGuest, after: current)
        switch person {
        case .known:
            // The app speaks about this ID now. A guest who made it an account
            // is none any more.
            if id == current?.id {
                storage.guest = guest
                if let userHash { storage.userHash = userHash }
            }
            return .known(identifyPayload(for: appUserId, attributes, userHash: storage.userHash))
        case .first:
            break
        case .guest:
            log.info("identify: the guest signed in, both IDs are one user")
        case .soon:
            log.info("identify: a second ID within \(Int(LoginRules.secondsForSoon)) seconds, taken for the same user")
        case .signedOut:
            log.info("identify: a guest after a user with an account, so somebody new")
            startOver()
        case .another:
            log.warn(
                """
                identify: another user ID without reset(), so this device now counts as another user. If somebody \
                signed out, call reset() at that moment. If it is the same person, pass isGuest: true with the ID \
                they have before they sign in, or call identify only after that.
                """
            )
            startOver(keepsPurchases: true)
        }
        var request = identifyPayload(for: id, attributes, userHash: userHash)
        // The server merges the user it knows under this ID (opens, purchases)
        // into the new one. It is also the proof that a previous user is ours.
        request.anonymousAppUserId = storage.anonymousId
        if person == .guest || person == .soon, let current {
            request.previousAppUserId = current.id
            request.previousReason = person.rawValue
            storage.earlierIds += [current.id]
        }
        // Written down first, because the app can end at any moment, and a
        // person whose login gets lost counts twice.
        let login = Login(request: request, guest: guest)
        storage.inOneStep { storage.logins += [login] }
        let keysOfNew = Set(storage.keyOwners?[id]?.keys ?? [])
        if person == .soon { guesses += 1 }
        become(login, staying: person == .soon ? earlierKeys : [])
        earlierKeys = keysOfNew
        loggedInAt = at
        messagesMayHaveChangedHands()
        return .login
    }

    /// Makes the one who logged in the current user. The ID comes last: as long
    /// as it is not there, the next launch sees that something is missing, and
    /// does all of this again. `staying` are keys to messages that the previous ID
    /// does not hand over.
    private nonisolated func become(_ login: Login, staying: Set<String>) {
        // The appUserId sent on paywall fetches is how purchases join
        // experiment results; a cached answer from the old identity
        // would leave the new one unlinked.
        storage.paywallCache = [:]
        let previous = storage.userId ?? storage.anonymousId
        moveSessions(from: previous, to: login.userId, isSamePerson: true)
        // What they wrote as a guest stays theirs. Only before the first unlock
        // nothing can be read, and then nobody gets here.
        storage.changeKeyOwners { $0.hand(from: previous, to: login.userId, staying: staying) }
        // Nobody may be taken for a guest because of the one who was here until
        // now.
        storage.guest = login.guest
        storage.userHash = login.request.userHash
        storage.userId = login.userId
    }

    /// Brings to an end what an earlier launch did not get to.
    nonisolated func recallLogin() {
        // Up to 0.12.0 everybody without an ID could become the user "null".
        if let user = storage.userId, LoginRules.isNobody(user) {
            log.info("\"\(user)\" is no user ID, so this device starts over")
            startOver(keepsPurchases: true)
        }
        guard let login = storage.logins.last, login.userId != storage.userId,
              login.request.anonymousAppUserId == storage.anonymousId
        else { return }
        // What the previous ID had before is not known any more, so all of it stays.
        let isGuess = login.request.previousReason == LoginRules.Person.soon.rawValue
        become(login, staying: isGuess ? Set(storage.keyOwners?[storage.userId ?? ""]?.keys ?? []) : [])
    }

    /// The second half of `identify`: the server hears of it.
    func report(_ news: LoginNews) async {
        switch news {
        case .known(let payload): await send(Self.identifyPath, payload)
        case .login: await sendLogins()
        }
        await reattributeSentTransactions()
        // With the identify still in the queue they would get there first.
        if case .login = news, queue.load().isEmpty { await flushEvents(.alsoAlone) }
    }

    /// Whether a login is on its way to the server. What comes after it names the
    /// new user already, and the server renames the anonymous one only as long
    /// as it has not heard of the new one.
    var loginIsWaiting: Bool { !storage.logins.isEmpty || loginIsQueued }

    var loginIsQueued: Bool { queue.load().contains(where: \.isLogin) }

    /// Writes a request down with the login it comes after. False when no login
    /// waits, or when storage does not take it.
    func waitsWithLogin(_ request: PendingRequest) -> Bool {
        storage.inOneStep {
            var logins = storage.logins
            guard let last = logins.indices.last else { return false }
            logins[last].next = ((logins[last].next ?? []) + [request]).suffix(queue.maxCount)
            storage.logins = logins
            return storage.logins.last?.next?.last == request
        }
    }

    /// Proves that the current user and the anonymous one are the same person,
    /// in a request that does not wait for a login. The server keeps it with a
    /// user it creates, as on identify. Nil as long as nobody logged in.
    var proof: String? { storage.userId == nil ? nil : storage.anonymousId }

    /// Sends the logins that were written down, or puts them in the request
    /// queue. Whoever comes while that is under way waits for it, so nothing
    /// about the new user gets there first.
    func sendLogins() async {
        while let running = loginTask {
            await running.value
            if loginTask == running { loginTask = nil }
        }
        guard !storage.logins.isEmpty else { return }
        let task = Task { await deliverLogins() }
        loginTask = task
        await task.value
        if loginTask == task { loginTask = nil }
    }

    /// Nothing in here may wait for `sendLogins`.
    private func deliverLogins() async {
        while let login = storage.logins.first {
            // Requests still under way carry the ID from before. If this one
            // overtook them, the server would make another user of it.
            await waitForRequestsInFlight()
            // Events tracked before login, and anything still queued, must
            // reach the server before this identify does: the merge moves what
            // the anonymous user has at that moment.
            //
            // Not the session totals of someone who logs in. They are under the
            // new id already, and the server would create that user from them,
            // where it can simply rename the anonymous one.
            await flushEvents(.leftOut)
            guard await sendBehindQueue(Self.identifyPath, login.request) else { return }
            renameEvents(login)
            let refused = storage.inOneStep { () -> [PendingRequest] in
                guard let first = storage.logins.first, first.request == login.request else { return [] }
                // In the queue before they are gone here: twice does no harm.
                let refused = (first.next ?? []).filter { !queue.append($0) }
                storage.logins.removeFirst()
                return refused
            }
            for request in refused { await sendUnwritten(request) }
            // Storage that takes nothing any more would make this endless.
            guard storage.logins.first?.request != login.request else { return }
        }
    }

    /// Events that a full queue did not take are still in the buffer. They come
    /// after the login now, when the user they name is gone.
    private func renameEvents(_ login: Login) {
        let old = [login.request.anonymousAppUserId, login.request.previousAppUserId]
        storage.inOneStep {
            var buffer = storage.eventBuffer
            for index in buffer.indices where old.contains(buffer[index].appUserId) {
                buffer[index].appUserId = login.userId
            }
            if buffer != storage.eventBuffer { storage.eventBuffer = buffer }
        }
    }

    /// Forgets the identified user and anonymous id (e.g. on logout).
    /// Device enrollment survives; it is not tied to a user, and so does the
    /// installId: it names the device, for paywall experiments and Apple Ads.
    /// Only identity rotates: queued requests and buffered events keep the
    /// appUserId they were created with and still deliver.
    func reset() {
        startOver()
        messagesMayHaveChangedHands()
        log.info("reset, new anonymous id issued")
    }

    private nonisolated func startOver(keepsPurchases: Bool = false) {
        let previous = storage.userId ?? storage.anonymousId
        storage.resetIdentity(keepsPurchases: keepsPurchases)
        moveSessions(from: previous, to: storage.anonymousId, isSamePerson: false)
    }

    /// Someone can turn a guest account of Firebase into a real one and keep the
    /// ID, and the app has no reason to tell. The next person must not be taken
    /// for them then.
    func lookAgainAtGuest() {
        guard storage.guest == .found, let id = storage.userId, guestAccount(id) == false else { return }
        storage.guest = nil
        log.debug("the guest has an account now")
    }
}
