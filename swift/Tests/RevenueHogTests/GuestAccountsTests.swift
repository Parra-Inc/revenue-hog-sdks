import XCTest
@testable import RevenueHog

/// Firebase as the Objective-C runtime sees it, under its real class names. The
/// names of its methods are the ones in its headers from 8.15 to 10.29 and in
/// its Swift sources from 11.0 to 13.3.
@objc(FIRApp) private final class FakeApp: NSObject {
    nonisolated(unsafe) static var current: FakeApp?
    @objc static func defaultApp() -> FakeApp? { current }
}

@objc(FIRAuth) private final class FakeAuth: NSObject {
    nonisolated(unsafe) static let shared = FakeAuth()
    nonisolated(unsafe) static var timesAsked = 0

    @objc static func auth() -> FakeAuth {
        // The real one ends the process here.
        precondition(FakeApp.current != nil, "asked without a default app")
        timesAsked += 1
        return shared
    }

    @objc var currentUser: NSObject?
}

private final class NewUser: NSObject {
    @objc let uid: String
    @objc let isAnonymous: Bool

    init(_ uid: String, isAnonymous: Bool) {
        self.uid = uid
        self.isAnonymous = isAnonymous
    }
}

/// `@property(nonatomic, readonly, getter=isAnonymous) BOOL anonymous;`
private final class OldUser: NSObject {
    private let answer: Bool
    @objc let uid: String
    @objc var anonymous: Bool { @objc(isAnonymous) get { answer } }

    init(_ uid: String, isAnonymous: Bool) {
        self.uid = uid
        answer = isAnonymous
    }
}

private final class OtherUser: NSObject {
    @objc let uid = GuestAccountsTests.id
}

final class GuestAccountsTests: XCTestCase {
    static let id = "Zx81Kq0aBcDeFgHiJkLmNoPqRs27"

    override func setUp() {
        FakeApp.current = FakeApp()
        FakeAuth.shared.currentUser = nil
        FakeAuth.timesAsked = 0
    }

    override func tearDown() { FakeApp.current = nil }

    func testAnAnonymousAccount() {
        XCTAssertEqual(Self.id.count, 28)
        FakeAuth.shared.currentUser = NewUser(Self.id, isAnonymous: true)
        XCTAssertEqual(GuestAccounts.isGuest(Self.id), true)
        FakeAuth.shared.currentUser = NewUser(Self.id, isAnonymous: false)
        XCTAssertEqual(GuestAccounts.isGuest(Self.id), false)
        FakeAuth.shared.currentUser = OldUser(Self.id, isAnonymous: true)
        XCTAssertEqual(GuestAccounts.isGuest(Self.id), true)
        FakeAuth.shared.currentUser = OldUser(Self.id, isAnonymous: false)
        XCTAssertEqual(GuestAccounts.isGuest(Self.id), false)
    }

    func testNobodyOrSomebodyElseIsSignedIn() {
        XCTAssertNil(GuestAccounts.isGuest(Self.id))
        FakeAuth.shared.currentUser = NewUser("Another0aBcDeFgHiJkLmNoPqRs2", isAnonymous: true)
        XCTAssertNil(GuestAccounts.isGuest(Self.id))
    }

    func testAnObjectThatIsNoUser() {
        FakeAuth.shared.currentUser = OtherUser()
        XCTAssertNil(GuestAccounts.isGuest(Self.id))
        FakeAuth.shared.currentUser = NSObject()
        XCTAssertNil(GuestAccounts.isGuest(Self.id))
    }

    /// `+[FIRAuth auth]` would end the app.
    func testFirebaseIsNotAskedWithoutADefaultApp() {
        FakeApp.current = nil
        XCTAssertNil(GuestAccounts.isGuest(Self.id))
        XCTAssertEqual(FakeAuth.timesAsked, 0)
    }

    func testFirebaseIsNotAskedAboutOtherIds() {
        for id in ["user_42", "", UUID().uuidString, String(repeating: "é", count: 14), Self.id + "x", "Zx81Kq0a-cDeFgHiJkLmNoPqRs27"] {
            FakeAuth.shared.currentUser = NewUser(id, isAnonymous: true)
            XCTAssertNil(GuestAccounts.isGuest(id), id)
        }
        XCTAssertEqual(FakeAuth.timesAsked, 0)
    }
}
