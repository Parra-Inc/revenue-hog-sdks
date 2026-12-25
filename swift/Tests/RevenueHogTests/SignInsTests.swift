import XCTest
@testable import RevenueHog

final class SignInRulesTests: XCTestCase {
    func testTheProviderComesFromTheHost() {
        for (host, name) in [
            "accounts.google.com": "google", "appleid.apple.com": "apple", "facebook.com": "facebook",
            "m.facebook.com": "facebook", "www.facebook.com": "facebook", "login.microsoftonline.com": "microsoft",
            "login.live.com": "microsoft", "github.com": "github", "x.com": "x", "api.twitter.com": "x",
            "Discord.com": "discord",
        ] {
            XCTAssertEqual(SignInRules.provider(host: host), name, host)
        }
    }

    /// It can be the server a person is on, so it is never named.
    func testEveryOtherHostIsOther() {
        for host in [
            nil, "", "example.com", "google.com", "notx.com", "facebook.com.example.com", "apple.com", "mastodon.social",
        ] {
            XCTAssertEqual(SignInRules.provider(host: host), "other", host ?? "none")
        }
    }

    /// Sign-in services open their page for it in the same sheet.
    func testAPageThatSignsPeopleOut() {
        for path in [
            "/v2/logout", "/oauth2/v1/logout/", "/realms/a/protocol/openid-connect/Logout", "/sign-out", "/as/signoff",
            "/connect/endsession", "/oidc/v1/end_session", "/oidc/session/end", "/logoff",
        ] {
            XCTAssertTrue(SignInRules.isSignOut(path: path), path)
        }
        for path in [nil, "", "/", "/authorize", "/oauth2/authorize", "/login", "/logout/callback", "/blog/logouts", "/end"] {
            XCTAssertFalse(SignInRules.isSignOut(path: path), path ?? "none")
        }
    }

    func testOnlyTheSystemsOwnCancelIsACancel() {
        let web = "com.apple.AuthenticationServices.WebAuthenticationSession"
        let sheet = "com.apple.AuthenticationServices.AuthorizationError"
        XCTAssertEqual(SignInRules.result(domain: web, code: 1), "cancelled")
        XCTAssertEqual(SignInRules.result(domain: sheet, code: 1001), "cancelled")
        // Nothing to show it in, an answer that makes no sense, a request that
        // was not handled, and an error of somebody else.
        for (domain, code) in [(web, 2), (web, 3), (sheet, 1000), (sheet, 1), (web, 1001), (NSURLErrorDomain, 1)] {
            XCTAssertEqual(SignInRules.result(domain: domain, code: code), "failed", "\(domain) \(code)")
        }
    }

    func testSecondsStayWithinTheContract() {
        let start = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertEqual(SignInRules.seconds(from: start, to: start + 14.26), 14.3)
        XCTAssertEqual(SignInRules.seconds(from: start, to: start + 4_000), 600)
        XCTAssertEqual(SignInRules.seconds(from: start, to: start - 10), 0)
        XCTAssertNil(SignInRules.seconds(from: nil, to: start))
    }
}

final class SignInRunTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_000_000)

    func testItEndsOnce() {
        let run = SignInRun(provider: "google")
        run.started(at: start)
        let end = run.finished(as: "google", "finished", at: start + 9.5)
        XCTAssertEqual(end?["provider"] as? String, "google")
        XCTAssertEqual(end?["result"] as? String, "finished")
        XCTAssertEqual(end?["seconds"] as? Double, 9.5)
        XCTAssertNil(run.finished(as: "google", "cancelled", at: start + 10))
    }

    func testWithoutAStartThereAreNoSeconds() {
        let run = SignInRun(provider: "other")
        run.started(at: start)
        run.started(at: nil)
        let end = run.finished(as: "other", "failed", at: start + 1)
        XCTAssertEqual(end?.keys.sorted(), ["provider", "result"])
    }

    /// A saved password, for example, or a new passkey.
    func testWhatIsNoSignInWithSomeoneIsNotTold() {
        XCTAssertNil(SignInRun(provider: nil, startedAt: start).finished(as: nil, "finished", at: start))
    }

    /// Its cancel only says that there was nothing to sign in with.
    func testAQuietRequestCountsWhenItSucceeds() {
        XCTAssertNil(SignInRun(provider: "apple", isQuiet: true).finished(as: "apple", "cancelled", at: start))
        XCTAssertNil(SignInRun(provider: "apple", isQuiet: true).finished(as: "apple", "failed", at: start))
        XCTAssertNotNil(SignInRun(provider: "apple", isQuiet: true).finished(as: "passkey", "finished", at: start))
    }
}

/// The SDK sees some sign-ins by itself, and apps report them too.
final class SignInEventsTests: XCTestCase {
    private var store = MemoryStore()
    private var capture = FakeCapture()
    private let start = TestSupport.date("2026-12-24T10:00:00Z")

    override func setUp() {
        super.setUp()
        store = MemoryStore()
        capture = FakeCapture()
    }

    private func makeClient(_ groups: Set<AutomaticEvent> = [.signIn]) async -> HogClient {
        let client = TestSupport.makeClient(
            transport: MockTransport(), store: store, options: Options(logLevel: .silent, automaticEvents: groups),
            isForeground: { false }, capture: capture, recordsAutomaticEvents: true
        )
        await client.startAutomaticEvents().value
        return client
    }

    private var waiting: [[String: PropertyValue]] {
        Storage(store: store, secure: MemoryStore()).eventBuffer.filter { $0.name == "rh_sign_in_finished" }
            .map { $0.properties ?? [:] }
    }

    private func seen(_ provider: String, _ result: String, _ seconds: TimeInterval, on client: HogClient) async {
        capture.happens("rh_sign_in_finished", ["provider": provider, "result": result, "seconds": 3.5], at: start + seconds)
        await client.mailbox.settle()
    }

    private func reported(_ provider: String, _ result: String, _ seconds: TimeInterval, on client: HogClient) async {
        await client.signInFinished(
            ["provider": .string(provider), "result": .string(result)], at: start + seconds, from: .app
        )
    }

    func testTheSameSignInCountsOnce() async {
        let client = await makeClient()
        await seen("google", "finished", 0, on: client)
        await reported("google", "finished", 30, on: client)
        XCTAssertEqual(waiting, [["provider": .string("google"), "result": .string("finished"), "seconds": .double(3.5)]])
        // The other way around.
        await reported("apple", "cancelled", 100, on: client)
        await seen("apple", "cancelled", 101, on: client)
        XCTAssertEqual(waiting.count, 2)
    }

    /// Another provider, another result, too late, and each one answers for
    /// one other.
    func testWhatIsNotTheSameCountsToo() async {
        let client = await makeClient()
        await seen("google", "finished", 0, on: client)
        await reported("apple", "finished", 1, on: client)
        await reported("google", "failed", 2, on: client)
        await reported("google", "finished", 31, on: client)
        XCTAssertEqual(waiting.count, 4)

        await seen("google", "cancelled", 100, on: client)
        await seen("google", "cancelled", 105, on: client)
        await reported("google", "cancelled", 106, on: client)
        await reported("google", "cancelled", 107, on: client)
        XCTAssertEqual(waiting.count, 6)
        await reported("google", "cancelled", 108, on: client)
        XCTAssertEqual(waiting.count, 7)
    }

    /// Auth0, Supabase and Cognito show a page of their own first. The SDK
    /// knows nothing more about it, and the app does.
    func testBehindASignInServiceTheAppKnowsWhoItWas() async {
        let client = await makeClient()
        await seen("other", "finished", 0, on: client)
        await seen("apple", "finished", 10, on: client)
        await reported("google", "finished", 11, on: client)
        XCTAssertEqual(waiting.map { $0["provider"] }, [.string("google"), .string("apple")])
        XCTAssertEqual(waiting[0]["seconds"], .double(3.5))
        // It answers for one, and the one that fits best comes first.
        await seen("other", "cancelled", 100, on: client)
        await seen("apple", "cancelled", 101, on: client)
        await reported("apple", "cancelled", 102, on: client)
        XCTAssertEqual(waiting.map { $0["provider"] }.suffix(2), [.string("other"), .string("apple")])
        // The other way around the app's word is there already.
        await reported("github", "failed", 200, on: client)
        await seen("other", "failed", 201, on: client)
        XCTAssertEqual(waiting.map { $0["provider"] }.suffix(1), [.string("github")])
        XCTAssertEqual(waiting.count, 5)
    }

    func testOneThatIsSentKeepsItsName() async {
        let client = await makeClient()
        await seen("other", "finished", 0, on: client)
        await client.flushEvents()
        XCTAssertEqual(waiting, [])
        await reported("google", "finished", 1, on: client)
        XCTAssertEqual(waiting, [])
    }

    func testNothingIsRecordedWhenTheGroupIsOff() async {
        let client = await makeClient([.sharing])
        await reported("google", "finished", 0, on: client)
        XCTAssertEqual(waiting, [])
    }

    /// The words the server knows.
    func testTheWordsOnTheWire() {
        XCTAssertEqual(
            RevenueHog.SignInProvider.allCases.map(\.rawValue),
            ["google", "apple", "facebook", "microsoft", "github", "x", "discord", "passkey", "other"]
        )
        XCTAssertEqual(RevenueHog.SignInResult.allCases.map(\.rawValue), ["finished", "cancelled", "failed"])
    }
}
