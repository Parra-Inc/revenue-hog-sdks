import XCTest
@testable import RevenueHog

/// The parts of `Capture/` that need no iPhone.
final class ReviewPromptWatchTests: XCTestCase {
    private var watch = ReviewPromptWatch()
    private let window = UUID()

    override func setUp() {
        super.setUp()
        watch = ReviewPromptWatch()
    }

    private func at(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: 1_000_000 + seconds) }

    func testShownAndClosed() {
        XCTAssertNotNil(watch.asked(at: at(0)))
        XCTAssertEqual(watch.appeared(window, at: at(0.4)), [.shown(at: at(0.4))])
        XCTAssertEqual(watch.closed(window, at: at(5.04)), [.closed(seconds: 4.6, at: at(5.04))])
    }

    /// With method wrapping off nobody hears of the request.
    func testAPromptNobodyAskedForIsSeenToo() {
        XCTAssertEqual(watch.appeared(window, at: at(0)), [.shown(at: at(0))])
        XCTAssertEqual(watch.closed(window, at: at(2)), [.closed(seconds: 2, at: at(2))])
    }

    func testNotShownCarriesTheTimeOfAsking() throws {
        let request = try XCTUnwrap(watch.asked(at: at(0)))
        XCTAssertEqual(watch.timeIsUp(request), [.notShown(at: at(0))])
        XCTAssertEqual(watch.timeIsUp(request), [])
    }

    func testTheTimerOfAPromptThatAppearedDoesNothing() throws {
        let request = try XCTUnwrap(watch.asked(at: at(0)))
        _ = watch.appeared(window, at: at(0.4))
        XCTAssertEqual(watch.timeIsUp(request), [])
        _ = watch.closed(window, at: at(3))
        XCTAssertEqual(watch.timeIsUp(request), [])
    }

    func testAskingAgainWhileOneIsWaitingOrUpIsIgnored() {
        XCTAssertNotNil(watch.asked(at: at(0)))
        XCTAssertNil(watch.asked(at: at(1)))
        _ = watch.appeared(window, at: at(2))
        XCTAssertNil(watch.asked(at: at(3)))
    }

    /// The timer of the first request must not end the second one early.
    func testEachRequestHasItsOwnTimer() throws {
        let first = try XCTUnwrap(watch.asked(at: at(0)))
        _ = watch.appeared(window, at: at(0.4))
        _ = watch.closed(window, at: at(3))
        let second = try XCTUnwrap(watch.asked(at: at(4)))
        XCTAssertEqual(watch.timeIsUp(first), [])
        XCTAssertEqual(watch.timeIsUp(second), [.notShown(at: at(4))])
    }

    func testLeavingBeforeItIsCertainRecordsNothing() throws {
        let request = try XCTUnwrap(watch.asked(at: at(0)))
        _ = watch.turnedInactive(at: at(4))
        _ = watch.wentToBackground(at: at(5))
        XCTAssertEqual(watch.timeIsUp(request), [])
        _ = watch.cameToForeground(at: at(8))
        XCTAssertEqual(watch.becameActive(at: at(8)), [])
        // The next request counts again.
        XCTAssertNotNil(watch.asked(at: at(9)))
    }

    func testAskingInTheBackgroundDoesNotCount() {
        _ = watch.wentToBackground(at: at(0))
        XCTAssertNil(watch.asked(at: at(1)))
        _ = watch.cameToForeground(at: at(2))
        XCTAssertNotNil(watch.asked(at: at(3)))
    }

    /// The system can draw the prompt outside of the app, which then only
    /// notices that it turned inactive.
    func testAPromptOutsideOfTheApp() throws {
        let request = try XCTUnwrap(watch.asked(at: at(0)))
        XCTAssertEqual(watch.turnedInactive(at: at(0.6)), [])
        XCTAssertEqual(
            watch.becameActive(at: at(6)),
            [.shown(at: at(0.6)), .closed(seconds: 5.4, at: at(6))]
        )
        XCTAssertEqual(watch.timeIsUp(request), [])
    }

    func testAPromptOutsideOfTheAppThatStaysUp() throws {
        let request = try XCTUnwrap(watch.asked(at: at(0)))
        _ = watch.turnedInactive(at: at(0.5))
        XCTAssertEqual(watch.timeIsUp(request), [.shown(at: at(0.5))])
        XCTAssertEqual(watch.becameActive(at: at(20)), [.closed(seconds: 19.5, at: at(20))])
    }

    /// Going to the home screen right after asking looks the same at first.
    func testLeavingRightAfterAskingIsNoPrompt() throws {
        let request = try XCTUnwrap(watch.asked(at: at(0)))
        _ = watch.turnedInactive(at: at(0.5))
        _ = watch.wentToBackground(at: at(1.1))
        XCTAssertEqual(watch.timeIsUp(request), [])
        _ = watch.cameToForeground(at: at(30))
        XCTAssertEqual(watch.becameActive(at: at(30.5)), [])
    }

    /// Control Center, or an alert a while after the app asked.
    func testTurningInactiveLaterIsSomethingElse() throws {
        let request = try XCTUnwrap(watch.asked(at: at(0)))
        _ = watch.turnedInactive(at: at(1.2))
        XCTAssertEqual(watch.becameActive(at: at(4)), [])
        XCTAssertEqual(watch.timeIsUp(request), [.notShown(at: at(0))])
    }

    /// Set back by an hour, it says that the app turned inactive long before it
    /// asked, which says nothing about a prompt.
    func testAClockThatWasSetBackMakesNoPrompt() throws {
        let request = try XCTUnwrap(watch.asked(at: at(0)))
        _ = watch.turnedInactive(at: at(-3_600))
        XCTAssertEqual(watch.becameActive(at: at(-3_590)), [])
        XCTAssertEqual(watch.timeIsUp(request), [.notShown(at: at(0))])
    }

    func testTimeInTheBackgroundDoesNotCount() {
        _ = watch.appeared(window, at: at(0))
        _ = watch.turnedInactive(at: at(2.5))
        _ = watch.wentToBackground(at: at(3))
        _ = watch.cameToForeground(at: at(63))
        XCTAssertEqual(watch.closed(window, at: at(65)), [.closed(seconds: 5, at: at(65))])
    }

    func testAPromptThatClosesInTheBackground() {
        _ = watch.appeared(window, at: at(0))
        _ = watch.wentToBackground(at: at(3))
        XCTAssertEqual(watch.closed(window, at: at(100)), [.closed(seconds: 3, at: at(100))])
    }

    /// The time away belongs to one prompt only.
    func testTheNextPromptStartsFromZero() {
        _ = watch.appeared(window, at: at(0))
        _ = watch.wentToBackground(at: at(1))
        _ = watch.cameToForeground(at: at(11))
        _ = watch.closed(window, at: at(12))
        let next = UUID()
        _ = watch.appeared(next, at: at(20))
        XCTAssertEqual(watch.closed(next, at: at(24)), [.closed(seconds: 4, at: at(24))])
    }

    func testSecondsStayWithinTheContract() {
        _ = watch.appeared(window, at: at(0))
        XCTAssertEqual(watch.closed(window, at: at(4_000)), [.closed(seconds: 600, at: at(4_000))])
        // The clock was set back.
        _ = watch.appeared(window, at: at(100))
        XCTAssertEqual(watch.closed(window, at: at(90)), [.closed(seconds: 0, at: at(90))])
    }

    func testAnotherWindowIsNotThePrompt() {
        _ = watch.appeared(window, at: at(0))
        XCTAssertEqual(watch.closed(UUID(), at: at(1)), [])
        XCTAssertEqual(watch.closed(window, at: at(2)), [.closed(seconds: 2, at: at(2))])
    }
}

final class PermissionWatchTests: XCTestCase {
    private typealias Answer = PermissionWatch.Answer

    private func watch(_ known: [String: String]) -> PermissionWatch {
        var watch = PermissionWatch()
        watch.known = known
        return watch
    }

    func testTheFirstLookOnlyRemembers() {
        var watch = PermissionWatch()
        XCTAssertEqual(watch.look(["push": "allowed", "camera": "not_asked"]), [])
        XCTAssertEqual(watch.known, ["push": "allowed", "camera": "not_asked"])
    }

    func testAnAnswerToTheQuestion() {
        var watch = watch(["push": "not_asked", "camera": "not_asked", "location": "allowed"])
        XCTAssertEqual(
            watch.look(["push": "denied", "camera": "allowed", "location": "allowed"]),
            [
                Answer(permission: "camera", answer: "allowed", place: "prompt"),
                Answer(permission: "push", answer: "denied", place: "prompt"),
            ]
        )
        XCTAssertEqual(watch.look(["push": "denied", "camera": "allowed", "location": "allowed"]), [])
    }

    func testAChangeOfMindInSettings() {
        var watch = watch(["push": "allowed", "photos": "allowed"])
        XCTAssertEqual(
            watch.look(["push": "denied", "photos": "limited"]),
            [
                Answer(permission: "photos", answer: "limited", place: "settings"),
                Answer(permission: "push", answer: "denied", place: "settings"),
            ]
        )
    }

    func testQuietNotificationsAreAnAnswerAndCanBecomeLoud() {
        var watch = watch(["push": "not_asked"])
        XCTAssertEqual(watch.look(["push": "provisional"]), [Answer(permission: "push", answer: "provisional", place: "prompt")])
        XCTAssertEqual(watch.look(["push": "allowed"]), [Answer(permission: "push", answer: "allowed", place: "settings")])
    }

    /// Screen Time or a company's profile, and an app clip.
    func testARuleOfTheDeviceIsNoAnswer() {
        var watch = watch(["camera": "not_asked", "push": "not_asked"])
        XCTAssertEqual(watch.look(["camera": "restricted", "push": "ephemeral"]), [])
        XCTAssertEqual(watch.look(["camera": "denied", "push": "allowed"]), [])
    }

    /// "Ask next time" in Settings.
    func testBackToNotAskedIsNoAnswer() {
        var watch = watch(["location": "allowed"])
        XCTAssertEqual(watch.look(["location": "not_asked"]), [])
        XCTAssertEqual(watch.look(["location": "denied"]), [Answer(permission: "location", answer: "denied", place: "prompt")])
    }

    /// A framework that is loaded later, or an app update that adds one.
    func testAPermissionThatTurnsUpLaterIsOnlyRemembered() {
        var watch = watch(["push": "allowed"])
        XCTAssertEqual(watch.look(["contacts": "allowed"]), [])
        XCTAssertEqual(watch.look(["contacts": "limited"]), [Answer(permission: "contacts", answer: "limited", place: "settings")])
        XCTAssertEqual(watch.known["push"], "allowed")
    }

    func testAddingPhotosCountsAsPhotos() {
        var watch = watch(["photos": "not_asked", "photos_add": "not_asked"])
        XCTAssertEqual(
            watch.look(["photos": "not_asked", "photos_add": "allowed"]),
            [Answer(permission: "photos", answer: "allowed", place: "prompt")]
        )
    }

    /// One question changes both statuses.
    func testFullAccessToPhotosCountsOnce() {
        var watch = watch(["photos": "not_asked", "photos_add": "not_asked"])
        XCTAssertEqual(
            watch.look(["photos": "limited", "photos_add": "allowed"]),
            [Answer(permission: "photos", answer: "limited", place: "prompt")]
        )
    }

    func testStatusesAsTheSystemNumbersThem() {
        func words(_ permission: String) -> [String?] { (0...5).map { PermissionWatch.status(permission, $0) } }
        XCTAssertEqual(words("push"), ["not_asked", "denied", "allowed", "provisional", "ephemeral", nil])
        XCTAssertEqual(words("tracking"), ["not_asked", "restricted", "denied", "allowed", "allowed", nil])
        XCTAssertEqual(words("photos"), ["not_asked", "restricted", "denied", "allowed", "limited", nil])
        XCTAssertEqual(words("contacts"), ["not_asked", "restricted", "denied", "allowed", "limited", nil])
        // While the app is in use.
        XCTAssertEqual(words("location"), ["not_asked", "restricted", "denied", "allowed", "allowed", nil])
        // Adding events only.
        XCTAssertEqual(words("calendar"), ["not_asked", "restricted", "denied", "allowed", "allowed", nil])
    }
}

final class StoreLinkTests: XCTestCase {
    private func link(_ text: String) -> StoreLink? { URL(string: text).flatMap(StoreLink.init) }

    func testLinksThatAskForAReview() {
        for text in [
            "https://apps.apple.com/app/id1234567890?action=write-review",
            "https://apps.apple.com/us/app/some-name/id1234567890?mt=8&action=write-review",
            "itms-apps://apps.apple.com/app/id1234567890?action=write-review",
            "itms-apps://itunes.apple.com/app/id1234567890?action=write-review",
            "HTTPS://APPS.APPLE.COM/app/id1234567890?Action=Write-Review",
            "itms-apps://itunes.apple.com/WebObjects/MZStore.woa/wa/viewContentsUserReviews?id=1234567890&type=Purple+Software",
        ] {
            XCTAssertEqual(link(text), .writeReview, text)
        }
    }

    func testLinksToTheSubscriptions() {
        for text in [
            "https://apps.apple.com/account/subscriptions",
            "https://apps.apple.com/account/subscriptions/",
            "https://apps.apple.com/us/account/subscriptions?x=1",
            "itms-apps://apps.apple.com/account/subscriptions",
            "https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/manageSubscriptions",
            "itms-apps://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/manageSubscriptions",
            "https://finance-app.itunes.apple.com/account/subscriptions",
        ] {
            XCTAssertEqual(link(text), .manageSubscriptions, text)
        }
    }

    func testEveryOtherLinkIsNobodysBusiness() {
        for text in [
            "https://apps.apple.com/app/id1234567890",
            "https://apps.apple.com/app/id1234567890?action=read",
            "https://apps.apple.com/account",
            "https://example.com/account/subscriptions",
            "https://example.com/?action=write-review",
            "https://apps.apple.com.example.com/account/subscriptions",
            "https://example.com/?next=https://apps.apple.com/account/subscriptions",
            "mailto:help@example.com",
            "tel:5551234",
            "myapp://apps.apple.com/account/subscriptions",
            "app-settings:",
        ] {
            XCTAssertNil(link(text), text)
        }
    }
}

final class ShareTargetsTests: XCTestCase {
    private let targets = ShareTargets(known: ["com.apple.UIKit.activity.CopyToPasteboard": "copy"])

    func testOnlyApplesOwnTargetsHaveAName() {
        XCTAssertEqual(targets.name(for: "com.apple.UIKit.activity.CopyToPasteboard"), "copy")
        // The name of an app somebody has installed never leaves the phone.
        XCTAssertEqual(targets.name(for: "com.example.chat.share"), "other")
    }

    func testNoChoiceHasNoName() {
        XCTAssertNil(targets.name(for: nil))
    }
}
