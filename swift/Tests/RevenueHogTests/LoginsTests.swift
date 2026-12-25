import XCTest
@testable import RevenueHog

/// The cases every SDK runs.
final class LoginRulesTests: XCTestCase {
    private struct Cases: Decodable {
        struct Current: Decodable {
            var id: String
            var isGuest: Bool?
            var earlier: [String]?
            var seconds: TimeInterval?
        }

        struct Person: Decodable {
            var `case`: String
            var current: Current?
            var id: String
            var isGuest: Bool?
            var `is`: String
        }

        var secondsForSoon: TimeInterval
        var people: [Person]
        var nobody: [String]
        var somebody: [String]
        var guests: [String]
        var notGuests: [String]
    }

    private func cases() throws -> Cases {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../docs/logins.json").standardizedFileURL
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: file))
    }

    func testThePersonBehindAnId() throws {
        let cases = try cases()
        XCTAssertEqual(LoginRules.secondsForSoon, cases.secondsForSoon)
        XCTAssertGreaterThan(cases.people.count, 15)
        for one in cases.people {
            let current = one.current.map {
                LoginRules.Current(id: $0.id, isGuest: $0.isGuest, earlier: $0.earlier ?? [], seconds: $0.seconds)
            }
            XCTAssertEqual(
                LoginRules.person(behind: one.id, isGuest: one.isGuest, after: current).rawValue, one.is, one.case
            )
        }
    }

    func testIdsThatAreNone() async throws {
        let cases = try cases()
        XCTAssertGreaterThan(cases.nobody.count, 20)
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport)
        let anonymous = await client.appUserId
        for id in cases.nobody { await client.identify(userId: id) }
        var user = await client.appUserId
        XCTAssertEqual(user, anonymous)
        XCTAssertEqual(transport.recorded.count, 0)

        for id in cases.somebody {
            await client.identify(userId: id)
            user = await client.appUserId
            XCTAssertEqual(user, id)
            await client.reset()
        }
    }

    func testIdsThatOthersMakeUp() throws {
        let cases = try cases()
        for id in cases.guests { XCTAssertTrue(LoginRules.isMadeUp(id), id) }
        for id in cases.notGuests { XCTAssertFalse(LoginRules.isMadeUp(id), id) }
    }
}

final class LoginsTests: XCTestCase {
    private var directory: URL!
    private var store = MemoryStore()
    private let clock = Clock(TestSupport.date("2026-12-25T12:00:00Z"))
    private let lines = Lines()

    override func setUp() {
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func makeClient(
        _ transport: Transport,
        store: KeyValueStore? = nil,
        directory: URL? = nil,
        guestAccount: @escaping @Sendable (String) -> Bool? = { _ in nil }
    ) -> HogClient {
        let clock = self.clock, lines = self.lines
        return TestSupport.makeClient(
            transport: transport, store: store ?? self.store, queueDirectory: directory ?? self.directory,
            now: { clock.value }, recordsAutomaticEvents: true, guestAccount: guestAccount,
            log: Logger(level: .debug, write: { lines.add($0) })
        )
    }

    private var storage: Storage { Storage(store: store, secure: MemoryStore()) }

    private func logins(_ transport: MockTransport) -> [[String: Any]] {
        transport.recorded.filter { $0.url.path == HogClient.identifyPath }.map(\.json)
    }

    private func text(_ body: [String: Any]?, _ key: String) -> String? { body?[key] as? String }

    // MARK: - Who it is

    func testAGuestWhoSignsInStaysOnePerson() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        let anonymous = await client.appUserId
        await client.identify(userId: "guest_1", guest: .yes)
        store.set("{}", forKey: "rh_paywall_cache")
        clock.value += 3_600
        await client.identify(userId: "user_42")

        // What it holds was asked for under the old ID.
        XCTAssertNil(store.get("rh_paywall_cache"))
        let sent = logins(transport)
        XCTAssertEqual(sent.map { text($0, "appUserId") }, ["guest_1", "user_42"])
        XCTAssertEqual(sent.map { text($0, "anonymousAppUserId") }, [anonymous, anonymous])
        XCTAssertEqual(sent.map { text($0, "previousAppUserId") }, [nil, "guest_1"])
        XCTAssertEqual(sent.map { text($0, "previousReason") }, [nil, "guest"])
        let user = await client.appUserId
        XCTAssertEqual(user, "user_42")
        XCTAssertNil(storage.guest)
        XCTAssertEqual(storage.earlierIds, ["guest_1"])
        XCTAssertFalse(lines.all.contains { $0.contains("without reset()") })
    }

    /// The next launch has to know it too.
    func testAGuestIsRememberedAcrossLaunches() async {
        await makeClient(MockTransport()).identify(userId: "guest_1", guest: .found)
        clock.value += 86_400 * 3
        let transport = MockTransport()
        await makeClient(transport).identify(userId: "user_42")
        XCTAssertEqual(text(logins(transport).first, "previousAppUserId"), "guest_1")
    }

    func testAnIdOfAPurchaseLibraryIsAGuest() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "$RCAnonymousID:87c6049c58069238dce29853916d624c")
        XCTAssertEqual(storage.guest, .found)
        clock.value += 60
        await client.identify(userId: "user_42")
        XCTAssertEqual(
            text(logins(transport).last, "previousAppUserId"), "$RCAnonymousID:87c6049c58069238dce29853916d624c"
        )
    }

    func testTwoIdsInOneGoAreOnePerson() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "abc")
        clock.value += 9
        await client.identify(userId: "user_42")
        XCTAssertEqual(text(logins(transport).last, "previousAppUserId"), "abc")
        XCTAssertEqual(text(logins(transport).last, "previousReason"), "soon")
    }

    /// Someone who is known since an earlier launch and switches the account
    /// right away is not one person with two IDs.
    func testAnIdOfAnEarlierLaunchIsNotSoon() async {
        await makeClient(MockTransport()).identify(userId: "user_1")
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "user_1")
        await client.identify(userId: "user_2")
        XCTAssertNil(text(logins(transport).last, "previousAppUserId"))
    }

    /// Whatever comes first in the mailbox can take a while.
    func testTheTimeOfTheCallCounts() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        RevenueHog.use(client)
        defer { RevenueHog.configure() }
        let gate = Gate()
        RevenueHog.identify(userId: "abc")
        await client.mailbox.post { await gate.wait() }
        clock.value += 5
        RevenueHog.identify(userId: "user_42")
        clock.value += 60
        gate.open()
        await RevenueHog.flush()
        XCTAssertEqual(logins(transport).map { text($0, "previousReason") }, [nil, "soon"])
    }

    func testAStoredUserWhoIsNoneIsForgotten() async {
        store.set("null", forKey: "rh_user_id")
        store.set("$anon_1", forKey: "rh_anonymous_id")
        let transport = MockTransport()
        let client = makeClient(transport)
        XCTAssertNil(store.get("rh_user_id"))
        await client.identify(userId: "user_42")
        XCTAssertNil(text(logins(transport).first, "previousAppUserId"))
        XCTAssertNotEqual(text(logins(transport).first, "anonymousAppUserId"), "$anon_1")
    }

    /// Versions before 0.13.0 did not write down that it is a guest.
    func testAStoredIdOfAPurchaseLibraryIsAGuest() async {
        store.set("$RCAnonymousID:87c6049c58069238dce29853916d624c", forKey: "rh_user_id")
        let transport = MockTransport()
        await makeClient(transport).identify(userId: "user_42")
        XCTAssertEqual(text(logins(transport).first, "previousReason"), "guest")
    }

    func testAnotherUserStartsWithAFreshAnonymousId() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        let anonymous = await client.appUserId
        await client.identify(userId: "user_1")
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        clock.value += 60
        await client.identify(userId: "user_2")

        let second = logins(transport).last
        XCTAssertNil(text(second, "previousAppUserId"))
        XCTAssertNil(text(second, "previousReason"))
        let fresh = text(second, "anonymousAppUserId")
        XCTAssertEqual(fresh?.hasPrefix("$anon_"), true)
        XCTAssertNotEqual(fresh, anonymous)
        XCTAssertEqual(storage.anonymousId, fresh)
        // The purchases of the device follow the user, as they always did.
        XCTAssertEqual(storage.sentTransactions, ["1000": "user_2"])

        let warnings = lines.all.filter { $0.contains("without reset()") }
        XCTAssertEqual(warnings.count, 1)
        XCTAssertFalse(warnings[0].contains("user_1") || warnings[0].contains("user_2"))
        XCTAssertFalse(warnings[0].contains("\n"))
    }

    func testAGuestAfterAnAccountIsSomebodyNew() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "user_1")
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        let anonymous = storage.anonymousId
        await client.identify(userId: "guest_1", guest: .yes)

        let second = logins(transport).last
        XCTAssertEqual(text(second, "appUserId"), "guest_1")
        XCTAssertNil(text(second, "previousAppUserId"))
        XCTAssertNotEqual(text(second, "anonymousAppUserId"), anonymous)
        // Like after reset(): what the last one bought is theirs.
        XCTAssertEqual(storage.sentTransactions, [:])
        XCTAssertEqual(storage.guest, .yes)
        XCTAssertFalse(lines.all.contains { $0.contains("without reset()") })
    }

    /// Some apps report the ID of the guest at every launch, and the one of the
    /// account a moment later.
    func testAnEarlierIdIsTheUserItBecame() async {
        let client = makeClient(MockTransport())
        await client.identify(userId: "guest_1", guest: .yes)
        await client.identify(userId: "user_42")

        let transport = MockTransport()
        clock.value += 86_400
        let next = makeClient(transport)
        await next.identify(userId: "guest_1", guest: .yes)
        var user = await next.appUserId
        XCTAssertEqual(user, "user_42")
        XCTAssertNil(storage.guest)
        await next.identify(userId: "user_42")
        user = await next.appUserId
        XCTAssertEqual(user, "user_42")
        XCTAssertEqual(logins(transport).map { text($0, "appUserId") }, ["user_42", "user_42"])
        XCTAssertTrue(logins(transport).allSatisfy { $0["anonymousAppUserId"] == nil })

        // Not any more once somebody signed out.
        await next.reset()
        await next.identify(userId: "user_9", guest: .no)
        await next.identify(userId: "guest_1")
        user = await next.appUserId
        XCTAssertEqual(user, "guest_1")
        XCTAssertNil(text(logins(transport).last, "previousAppUserId"))
    }

    func testResetForgetsWhoWasThere() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "abc", guest: .yes)
        await client.identify(userId: "guest_1", guest: .yes)
        await client.attribute(originalTransactionId: "1", productId: "pro")
        XCTAssertFalse(storage.earlierIds.isEmpty)
        XCTAssertFalse(storage.sentTransactions.isEmpty)
        store.set("{}", forKey: "rh_paywall_cache")
        await client.reset()
        for key in ["rh_user_id", "rh_guest", "rh_earlier_ids", "rh_logins", "rh_sent_txns", "rh_paywall_cache"] {
            XCTAssertNil(store.get(key), key)
        }
        await client.identify(userId: "user_42")
        XCTAssertNil(text(logins(transport).last, "previousAppUserId"))
        XCTAssertNotEqual(
            text(logins(transport).first, "anonymousAppUserId"), text(logins(transport).last, "anonymousAppUserId")
        )
    }

    // MARK: - Guests who keep their ID

    func testAGuestWhoBecameAnAccountUnderTheSameId() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "id_1", guest: .yes)
        clock.value += 60
        await client.identify(userId: "id_1")
        XCTAssertNil(storage.guest)
        clock.value += 60
        await client.identify(userId: "id_2")
        XCTAssertNil(text(logins(transport).last, "previousAppUserId"))
    }

    /// Firebase can link an account to a guest, and the app has nothing to
    /// report then.
    func testFirebaseIsAskedAgain() async {
        let answer = Answer(true)
        let client = makeClient(MockTransport(), guestAccount: { _ in answer.value })
        await client.identify(userId: "id_1", guest: .found)
        await client.flushAll()
        XCTAssertEqual(storage.guest, .found)
        answer.value = nil // nobody is signed in to it, which says nothing
        await client.flushAll()
        XCTAssertEqual(storage.guest, .found)
        answer.value = false
        await client.flushAll()
        XCTAssertNil(storage.guest)

        let signals: [@Sendable (HogClient, Date) async -> Void] = [
            { await $0.cameToForeground(at: $1) }, { await $0.wentToBackground(at: $1) },
        ]
        for signal in signals {
            answer.value = true
            await client.identify(userId: "id_1", guest: .found)
            await signal(client, clock.value)
            XCTAssertEqual(storage.guest, .found)
            answer.value = false
            await signal(client, clock.value)
            XCTAssertNil(storage.guest)
        }
    }

    func testWhatTheAppSaidIsNotAskedAgain() async {
        let client = makeClient(MockTransport(), guestAccount: { _ in false })
        await client.identify(userId: "id_1", guest: .yes)
        await client.flushAll()
        XCTAssertEqual(storage.guest, .yes)
    }

    // MARK: - An app that ends in between

    func testALoginSurvivesTheEndOfTheApp() async throws {
        let transport = HookTransport()
        let gate = Gate()
        let client = makeClient(transport)
        await client.identify(userId: "guest_1", guest: .yes)
        await client.track("before", properties: nil)

        // The batch with the event is under way when the app ends.
        transport.onPost = { _ in await gate.wait() }
        let anonymous = storage.anonymousId
        let login = Task { await client.identify(userId: "user_42") }
        while await client.appUserId != "user_42" { await Task.yield() }
        _ = await client.record("after", properties: nil)
        let copy = store.copy()
        let elsewhere = TestSupport.tempDirectory()
        defer { try? FileManager.default.removeItem(at: elsewhere) }

        let next = MockTransport()
        await makeClient(next, store: copy, directory: elsewhere).start()
        let sent = next.recorded.filter { $0.url.path != HogClient.openPath }
        XCTAssertEqual(sent.map(\.url.path), [HogClient.eventsPath, HogClient.identifyPath, HogClient.eventsPath])
        XCTAssertEqual(names(sent[0]), ["before"])
        XCTAssertEqual(text(sent[1].json, "appUserId"), "user_42")
        XCTAssertEqual(text(sent[1].json, "previousAppUserId"), "guest_1")
        XCTAssertEqual(text(sent[1].json, "anonymousAppUserId"), anonymous)
        XCTAssertEqual(names(sent[2]), ["after"])
        XCTAssertNil(copy.get("rh_logins"))

        gate.open()
        await login.value
        XCTAssertNil(store.get("rh_logins"))
    }

    /// What storage holds after every write of `work`.
    private func moments(of work: (HogClient) async -> Void) async -> [MemoryStore] {
        let watched = WatchedStore(store)
        await work(makeClient(MockTransport(), store: watched))
        return watched.moments
    }

    func testALoginIsFinishedAtTheNextLaunchWhereverTheAppEnds() async {
        await makeClient(MockTransport()).identify(userId: "guest_1", guest: .yes)
        let anonymous = storage.anonymousId
        let started = await moments { await $0.identify(userId: "user_42") }
            .filter { $0.get("rh_logins")?.contains("user_42") == true }
        XCTAssertGreaterThan(started.count, 3)
        for moment in started {
            let next = MockTransport()
            let client = makeClient(next, store: moment, directory: TestSupport.tempDirectory())
            let user = await client.appUserId
            XCTAssertEqual(user, "user_42")
            XCTAssertNil(moment.get("rh_guest"))
            await client.start()
            XCTAssertEqual(logins(next).map { text($0, "appUserId") }, ["user_42"])
            XCTAssertEqual(logins(next).map { text($0, "previousAppUserId") }, ["guest_1"])
            XCTAssertEqual(logins(next).map { text($0, "anonymousAppUserId") }, [anonymous])
        }
    }

    func testNobodyIsTakenForWhoeverSignedOutWhereverTheAppEnds() async {
        let first = makeClient(MockTransport())
        await first.identify(userId: "user_1")
        await first.attribute(originalTransactionId: "1000", productId: "pro")
        let anonymous = storage.anonymousId
        let moments = await moments { await $0.reset() }
        XCTAssertGreaterThan(moments.count, 4)
        for moment in moments {
            let next = MockTransport()
            let client = makeClient(next, store: moment, directory: TestSupport.tempDirectory())
            await client.identify(userId: "user_9")
            await client.flushAll()
            XCTAssertEqual(next.recorded.map(\.url.path), [HogClient.identifyPath])
            XCTAssertNil(text(logins(next).first, "previousAppUserId"))
            XCTAssertNotEqual(text(logins(next).first, "anonymousAppUserId"), anonymous)
        }
    }

    /// The app can end after any write. Two people must never be taken for one
    /// then.
    func testNothingIsLeftBehindThatBelongsToSomebodyElse() async throws {
        let writes = WatchedStore(store)
        let client = makeClient(MockTransport(), store: writes)
        await client.identify(userId: "guest_1", guest: .yes)
        let anonymous = storage.anonymousId
        writes.moments = []
        await client.identify(userId: "user_42")
        let signedIn = writes.moments.filter { $0.get("rh_user_id") == "user_42" }
        let first = try XCTUnwrap(signedIn.first?.get("rh_logins"))
        XCTAssertTrue(first.contains("user_42"))
        XCTAssertTrue(signedIn.allSatisfy { $0.get("rh_guest") == nil })

        writes.moments = []
        await client.reset()
        let gone = writes.moments.filter { $0.get("rh_user_id") == nil }
        XCTAssertFalse(gone.isEmpty)
        XCTAssertTrue(gone.allSatisfy { $0.get("rh_anonymous_id") != anonymous })
    }

    func testALoginGoesToTheQueueWithoutANetwork() async {
        let client = makeClient(MockTransport(script: Array(repeating: .networkError, count: 20)))
        await client.identify(userId: "user_42")
        XCTAssertNil(store.get("rh_logins"))
        XCTAssertEqual(DiskQueue(directory: directory).load().map(\.path), [HogClient.identifyPath])
    }

    func testALoginNobodyTookIsKept() async throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: directory.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path) }
        try XCTSkipIf(FileManager.default.isWritableFile(atPath: directory.path), "root writes anyway")

        let transport = MockTransport(script: Array(repeating: .networkError, count: 3))
        let client = makeClient(transport)
        await client.identify(userId: "user_42")
        XCTAssertEqual(storage.logins.map(\.userId), ["user_42"])

        // The next request goes behind it.
        let before = transport.recorded.count
        await client.setAttributes(["plan": "pro"])
        XCTAssertEqual(storage.logins, [])
        let sent = transport.recorded.dropFirst(before).map(\.json)
        XCTAssertEqual(sent.count, 2)
        XCTAssertNotNil(sent.first?["anonymousAppUserId"])
        XCTAssertNotNil(sent.last?["attributes"])
    }

    /// Nobody can take a login out of storage that is broken, and it must not
    /// be sent over and over then.
    func testStorageThatTakesNothingEndsTheSending() async {
        let first = HookTransport()
        let gate = Gate()
        first.onPost = { _ in await gate.wait() }
        let killed = Task { await makeClient(first).identify(userId: "user_42") }
        while storage.logins.isEmpty { await Task.yield() }

        let transport = MockTransport()
        let next = makeClient(transport, store: StuckStore(store.copy()))
        await next.start()
        XCTAssertFalse(logins(transport).isEmpty)
        XCTAssertLessThan(logins(transport).count, 10)
        gate.open()
        await killed.value
    }

    /// Whoever signs out right after the login was still there.
    func testALoginBeforeAResetIsStillSent() async {
        let transport = HookTransport()
        let gate = Gate()
        transport.onPost = { _ in await gate.wait() }
        let client = makeClient(transport)
        await client.track("before", properties: nil)
        let login = Task { await client.identify(userId: "user_42") }
        while await client.appUserId != "user_42" { await Task.yield() }
        await client.reset()
        gate.open()
        await login.value
        XCTAssertEqual(
            transport.recorded.filter { $0.url.path == HogClient.identifyPath }.map { text($0.json, "appUserId") },
            ["user_42"]
        )
        let user = await client.appUserId
        XCTAssertTrue(user.hasPrefix("$anon_"))
    }

    // MARK: - Nothing gets there before the login

    func testNothingOvertakesALogin() async {
        let transport = HookTransport()
        let gate = Gate()
        let landed = Landed()
        transport.onPost = { request in
            // The login is slow, everything else would be there at once.
            if request.url.path == HogClient.identifyPath { await gate.wait() }
            landed.add(request)
        }
        let client = makeClient(transport)
        let login = Task { await client.identify(userId: "user_42") }
        while await client.appUserId != "user_42" { await Task.yield() }

        await withTaskGroup(of: Void.self) { group in
            group.addTask { await client.attribute(originalTransactionId: "1000", productId: "pro") }
            group.addTask { await client.setUserProperties(["plan": .string("pro")]) }
            group.addTask { await client.sendDailyOpen() }
            group.addTask { await client.track("tap", properties: nil); await client.flushEvents(.alsoAlone) }
            group.addTask { await client.flushAll() }
            group.addTask {
                try? await Task.sleep(nanoseconds: 100_000_000)
                gate.open()
            }
        }
        await login.value
        await client.flushAll()

        let paths = landed.requests.map(\.url.path)
        XCTAssertEqual(paths.first, HogClient.identifyPath, "\(paths)")
        XCTAssertEqual(
            Set(paths),
            [
                HogClient.identifyPath, HogClient.attributePath, HogClient.propertiesPath, HogClient.openPath,
                HogClient.eventsPath,
            ]
        )
    }

    /// A login that waits in the queue holds up what comes after it as well.
    func testNothingOvertakesAQueuedLogin() async {
        let transport = MockTransport(script: Array(repeating: .networkError, count: 4))
        let client = makeClient(transport)
        await client.identify(userId: "user_42")
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        XCTAssertEqual(
            DiskQueue(directory: directory).load().map(\.path), [HogClient.identifyPath, HogClient.attributePath]
        )
        XCTAssertFalse(transport.recorded.contains { $0.url.path == HogClient.attributePath })

        await client.flushAll()
        XCTAssertTrue(DiskQueue(directory: directory).load().isEmpty)
        let paths = transport.recorded.map(\.url.path)
        XCTAssertLessThan(
            paths.lastIndex(of: HogClient.identifyPath) ?? .max, paths.firstIndex(of: HogClient.attributePath) ?? -1
        )
    }

    /// It was reported while there was no network, and so was the login.
    func testAPurchaseFromBeforeALoginDoesNotOvertakeIt() async {
        await makeClient(MockTransport()).identify(userId: "guest_1", guest: .yes)
        let client = makeClient(MockTransport(script: Array(repeating: .networkError, count: 20)))
        await client.attribute(originalTransactionId: "1000", productId: "pro")
        await client.identify(userId: "user_42")
        let next = MockTransport()
        await makeClient(next).flushAll()
        XCTAssertEqual(
            next.recorded.map(\.url.path), [HogClient.attributePath, HogClient.identifyPath, HogClient.attributePath]
        )
        XCTAssertEqual(next.recorded.map { text($0.json, "appUserId") }, ["guest_1", "user_42", "user_42"])
    }

    func testALoginKeepsItsPlaceInAFullQueue() async {
        let queue = DiskQueue(directory: directory)
        for number in 1...100 {
            queue.append(PendingRequest(path: HogClient.propertiesPath, body: Data("{\"appUserId\":\"\(number)\"}".utf8)))
        }
        let client = makeClient(MockTransport(script: Array(repeating: .networkError, count: 20)))
        await client.track("before", properties: nil)
        await client.identify(userId: "user_42")
        for plan in ["a", "b", "c"] { await client.setUserProperties(["plan": .string(plan)]) }
        XCTAssertEqual(queue.load().count, 100)
        XCTAssertEqual(queue.load().filter(\.isLogin).count, 1)

        // What the queue did not take comes after the login, under its ID.
        let next = MockTransport()
        await makeClient(next).flushAll()
        await makeClient(next).flushAll()
        let paths = next.recorded.map(\.url.path)
        XCTAssertLessThan(
            paths.firstIndex(of: HogClient.identifyPath) ?? .max, paths.firstIndex(of: HogClient.eventsPath) ?? -1
        )
        let batches = next.recorded.filter { $0.url.path == HogClient.eventsPath }
        let events = batches.flatMap { $0.json["events"] as? [[String: Any]] ?? [] }
        XCTAssertEqual(events.map { text($0, "name") }, ["before"])
        XCTAssertEqual(events.map { text($0, "appUserId") }, ["user_42"])
    }

    /// The purchase of a guest, and the login a moment later.
    func testALoginWaitsForRequestsUnderWay() async {
        for path in [HogClient.attributePath, "/api/sdk/v1/feedback", HogClient.openPath] {
            store = MemoryStore()
            let transport = HookTransport()
            let gate = Gate()
            let landed = Landed()
            transport.onPost = { request in
                if request.url.path == path { await gate.wait() }
                landed.add(request)
            }
            let client = makeClient(transport)
            await client.identify(userId: "guest_1", guest: .yes)
            let request = Task {
                switch path {
                case HogClient.attributePath: await client.attribute(originalTransactionId: "1000", productId: "pro")
                case HogClient.openPath: await client.sendDailyOpen()
                default: _ = await client.sendFeedback(kind: .idea, message: "Hi", rating: nil, data: nil, metadata: nil)
                }
            }
            while !transport.recorded.contains(where: { $0.url.path == path }) { await Task.yield() }
            let login = Task { await client.identify(userId: "user_42") }
            while await client.appUserId != "user_42" { await Task.yield() }
            try? await Task.sleep(nanoseconds: 50_000_000)
            XCTAssertFalse(landed.requests.contains { text($0.json, "appUserId") == "user_42" }, path)
            gate.open()
            await request.value
            await login.value

            let ids = landed.requests.map { text($0.json, "appUserId") }
            let switched = ids.firstIndex(of: "user_42") ?? 0
            XCTAssertEqual(landed.requests[switched].url.path, HogClient.identifyPath, path)
            XCTAssertTrue(landed.requests[..<switched].contains { $0.url.path == path }, path)
            XCTAssertFalse(ids[switched...].contains("guest_1"), path)
            if path == HogClient.attributePath {
                // The purchase is the new user's in the end.
                XCTAssertEqual(landed.requests.last?.url.path, path)
            }
        }
    }

    /// What was asked for in the name of the guest is about the same person.
    func testARequestThatWaitedGoesOutUnderTheNewId() async {
        let transport = HookTransport()
        let gate = Gate()
        transport.onPost = { _ in await gate.wait() }
        let client = makeClient(transport)
        let anonymous = await client.appUserId
        let first = Task { await client.identify(userId: "guest_1", guest: .yes) }
        while await client.appUserId != "guest_1" { await Task.yield() }
        let requests = [
            Task { await client.send(HogClient.propertiesPath, await client.propertiesPayload(["plan": .string("pro")])) },
            Task { await client.attribute(originalTransactionId: "1000", productId: "pro") },
        ]
        while storage.sentTransactions != ["1000": "guest_1"] { await Task.yield() }
        try? await Task.sleep(nanoseconds: 20_000_000)
        let second = Task { await client.identify(userId: "user_42") }
        while await client.appUserId != "user_42" { await Task.yield() }
        gate.open()
        await first.value
        for request in requests { await request.value }
        await second.value

        let sent = transport.recorded.filter { $0.url.path != HogClient.identifyPath }
        XCTAssertEqual(Set(sent.map(\.url.path)), [HogClient.propertiesPath, HogClient.attributePath])
        XCTAssertEqual(Set(sent.map { text($0.json, "appUserId") }), ["user_42"])
        XCTAssertEqual(
            transport.recorded.prefix(2).map { text($0.json, "appUserId") }, ["guest_1", "user_42"]
        )
        let ids = [await client.currentId(of: anonymous), await client.currentId(of: "guest_1")]
        XCTAssertEqual(ids, ["user_42", "user_42"])
    }

    /// The guest signed in and out while it waited.
    func testARequestOfAGuestIsStillTheirsAfterAReset() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "guest_1", guest: .yes)
        let payload = await client.propertiesPayload(["plan": .string("pro")])
        await client.identify(userId: "user_42")
        await client.reset()
        await client.send(HogClient.propertiesPath, payload)
        XCTAssertEqual(text(transport.recorded.last?.json, "appUserId"), "user_42")
    }

    /// Whoever comes next did not buy them.
    func testAResetWhilePurchasesAreReportedAgain() async {
        let transport = HookTransport()
        let client = makeClient(transport)
        for txn in ["1", "2", "3"] { await client.attribute(originalTransactionId: txn, productId: "pro") }
        let before = transport.recorded.count
        transport.onPost = { request in
            if request.url.path == HogClient.attributePath { await client.reset() }
        }
        await client.identify(userId: "user_42")
        let purchases = transport.recorded.dropFirst(before).filter { $0.url.path == HogClient.attributePath }
        XCTAssertEqual(purchases.map { text($0.json, "appUserId") }, ["user_42"])
    }

    /// The guest's login leaves the queue, and in that moment they sign in.
    func testALoginDuringAFlushOfAnEarlierOneIsNotOvertaken() async {
        let transport = HookTransport()
        let gate = Gate()
        let isOnline = Answer(false)
        transport.onPost = { _ in
            if isOnline.value != true { throw URLError(.notConnectedToInternet) }
            await gate.wait()
        }
        let client = makeClient(transport)
        await client.identify(userId: "guest_1", guest: .yes)
        XCTAssertEqual(DiskQueue(directory: directory).load().map(\.path), [HogClient.identifyPath])
        let before = transport.recorded.count
        isOnline.value = true

        let payload = await client.propertiesPayload(["plan": .string("pro")])
        let request = Task { await client.send(HogClient.propertiesPath, payload) }
        while transport.recorded.count == before { await Task.yield() }
        let login = Task { await client.identify(userId: "user_42") }
        while await client.appUserId != "user_42" { await Task.yield() }
        gate.open()
        await request.value
        await login.value

        let sent = transport.recorded.dropFirst(before)
        XCTAssertEqual(sent.map(\.url.path), [HogClient.identifyPath, HogClient.identifyPath, HogClient.propertiesPath])
        XCTAssertEqual(sent.map { text($0.json, "appUserId") }, ["guest_1", "user_42", "user_42"])
    }

    /// Another person's request stays theirs.
    func testARequestOfTheLastUserKeepsItsId() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "user_1")
        let payload = await client.propertiesPayload(["plan": .string("pro")])
        clock.value += 60
        await client.identify(userId: "user_2")
        await client.send(HogClient.propertiesPath, payload)
        XCTAssertEqual(text(transport.recorded.last?.json, "appUserId"), "user_1")
    }

    func testLoginsGoOutInTheirOrder() async {
        let transport = HookTransport()
        let gate = Gate()
        transport.onPost = { _ in await gate.wait() }
        let client = makeClient(transport)
        let first = Task { await client.identify(userId: "guest_1", guest: .yes) }
        while await client.appUserId != "guest_1" { await Task.yield() }
        let second = Task { await client.identify(userId: "user_42") }
        while await client.appUserId != "user_42" { await Task.yield() }
        XCTAssertEqual(storage.logins.map(\.userId), ["guest_1", "user_42"])
        gate.open()
        await first.value
        await second.value
        let sent = transport.recorded.filter { $0.url.path == HogClient.identifyPath }.map(\.json)
        XCTAssertEqual(sent.map { text($0, "appUserId") }, ["guest_1", "user_42"])
        XCTAssertEqual(sent.map { text($0, "previousAppUserId") }, [nil, "guest_1"])
    }

    // MARK: - The open ping

    func testAnOpenCarriesTheAnonymousIdOnceThereIsAUser() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        let anonymous = await client.appUserId
        await client.sendDailyOpen()
        clock.value += 86_400
        await client.identify(userId: "user_42")
        await client.sendDailyOpen()
        let opens = transport.recorded.filter { $0.url.path == HogClient.openPath }.map(\.json)
        XCTAssertEqual(opens.map { text($0, "appUserId") }, [anonymous, "user_42"])
        XCTAssertEqual(opens.map { text($0, "anonymousAppUserId") }, [nil, anonymous])
    }

    // MARK: - The calls an app makes

    func testCallsTakeEffectInTheirOrder() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        RevenueHog.use(client)
        defer { RevenueHog.configure() }
        for round in 1...40 {
            RevenueHog.track("before", properties: ["round": .int(round)])
            RevenueHog.identify(userId: "user_\(round)", isGuest: false)
            RevenueHog.track("after", properties: ["round": .int(round)])
            RevenueHog.setUserProperties(["round": .int(round)])
            RevenueHog.reset()
        }
        await RevenueHog.flush()

        let events = transport.recorded.filter { $0.url.path == HogClient.eventsPath }
            .flatMap { $0.json["events"] as? [[String: Any]] ?? [] }
        XCTAssertEqual(events.count, 80)
        for event in events {
            let round = (event["properties"] as? [String: Any])?["round"] as? Int ?? 0
            let user = text(event, "appUserId") ?? ""
            if text(event, "name") == "after" {
                XCTAssertEqual(user, "user_\(round)")
            } else {
                XCTAssertTrue(user.hasPrefix("$anon_"), user)
            }
        }
        let user = await client.appUserId
        XCTAssertTrue(user.hasPrefix("$anon_"))
        XCTAssertEqual(logins(transport).count, 40)
        for properties in transport.recorded.filter({ $0.url.path == HogClient.propertiesPath }).map(\.json) {
            let round = (properties["properties"] as? [String: Any])?["round"] as? Int ?? 0
            XCTAssertEqual(text(properties, "appUserId"), "user_\(round)")
        }
    }

    func testTheAppSaysWhoIsAGuest() async {
        let transport = MockTransport()
        let client = makeClient(transport, guestAccount: { $0 == "firebase_1" })
        RevenueHog.use(client)
        defer { RevenueHog.configure() }
        RevenueHog.identify(userId: "firebase_1")
        await client.mailbox.settle()
        XCTAssertEqual(storage.guest, .found)
        // What the app says counts.
        RevenueHog.identify(userId: "firebase_1", isGuest: false)
        await client.mailbox.settle()
        XCTAssertEqual(storage.guest, .no)
        RevenueHog.identify(userId: "firebase_1", isGuest: true)
        RevenueHog.identify(userId: "user_42")
        await RevenueHog.flush()
        XCTAssertEqual(logins(transport).compactMap { text($0, "previousAppUserId") }, ["firebase_1"])
    }

    private func names(_ request: RecordedRequest) -> [String] {
        (request.json["events"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String }
    }
}

/// What a developer reads in the console.
private final class Lines: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []

    var all: [String] { lock.withLock { lines } }
    func add(_ line: String) { lock.withLock { lines.append(line) } }
}

private final class Answer: @unchecked Sendable {
    var value: Bool?
    init(_ value: Bool?) { self.value = value }
}

private final class Landed: @unchecked Sendable {
    private let lock = NSLock()
    private var landed: [RecordedRequest] = []

    var requests: [RecordedRequest] { lock.withLock { landed } }
    func add(_ request: RecordedRequest) { lock.withLock { landed.append(request) } }
}
