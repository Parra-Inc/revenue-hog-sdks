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

    func testEveryOtherPageOfTheStore() {
        for text in [
            "https://apps.apple.com/app/id1234567890",
            "https://apps.apple.com/app/id1234567890?action=read",
            "https://apps.apple.com/account",
            "https://apps.apple.com/us/developer/some-name/id1234567890",
            "itms-apps://apps.apple.com/app/id1234567890",
            "itms-appss://apps.apple.com/story/id1234567890",
            "itms-apps://search.itunes.apple.com/WebObjects/MZSearch.woa/wa/search?term=x",
            "https://itunes.apple.com/us/app/some-name/id1234567890?mt=8",
            "https://itunes.apple.com/app-bundle/id1234567890",
            "http://itunes.apple.com/WebObjects/MZStore.woa/wa/viewSoftware?id=1234567890",
        ] {
            XCTAssertEqual(link(text), .page, text)
        }
    }

    func testEveryOtherLinkIsNoneOfTheStore() {
        for text in [
            // Music and films are at the same address.
            "https://itunes.apple.com/us/album/some-name/id1234567890",
            "itms://itunes.apple.com/us/movie/some-name/id1234567890",
            "https://www.apple.com/app-store/",
            "https://example.com/app/id1234567890",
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

final class CopyWatchTests: XCTestCase {
    private func at(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: 1_000_000 + seconds) }

    func testTwoNoticesWithinASecondAreOneCopy() {
        var watch = CopyWatch()
        XCTAssertTrue(watch.changed(at: at(10), activeSince: at(0)))
        XCTAssertFalse(watch.changed(at: at(10.01), activeSince: at(0)))
        XCTAssertFalse(watch.changed(at: at(11), activeSince: at(0)))
        XCTAssertTrue(watch.changed(at: at(11.1), activeSince: at(0)))
    }

    /// The system tells of those when the app comes back.
    func testACopyInAnotherAppDoesNotCount() {
        var watch = CopyWatch()
        XCTAssertFalse(watch.changed(at: at(10), activeSince: nil))
        XCTAssertFalse(watch.changed(at: at(10.2), activeSince: at(10)))
        XCTAssertTrue(watch.changed(at: at(12), activeSince: at(10)))
    }
}

final class ScreenshotWatchTests: XCTestCase {
    private func at(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: 1_000_000 + seconds) }

    /// Seen on an iPhone with iOS 27.2.1: one screenshot, two notices.
    func testTwoNoticesAtTheSameMomentAreOneScreenshot() {
        var watch = ScreenshotWatch()
        XCTAssertTrue(watch.taken(at: at(0)))
        XCTAssertFalse(watch.taken(at: at(0)))
        XCTAssertFalse(watch.taken(at: at(0.5)))
    }

    func testTheNextScreenshotCounts() {
        var watch = ScreenshotWatch()
        XCTAssertTrue(watch.taken(at: at(0)))
        XCTAssertTrue(watch.taken(at: at(0.8)))
        XCTAssertFalse(watch.taken(at: at(0.81)))
        // The clock was set back.
        XCTAssertTrue(watch.taken(at: at(-60)))
    }
}

final class LaunchTimeTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_000_000)

    func testMilliseconds() {
        XCTAssertEqual(LaunchTime.milliseconds(from: start, to: start + 0.8404), 840)
        XCTAssertEqual(LaunchTime.milliseconds(from: start, to: start + 20), 20_000)
    }

    /// Started ahead of time by the system, or a clock that was set back.
    func testATimeThatCannotBeTrueIsLeftOut() {
        XCTAssertNil(LaunchTime.milliseconds(from: start, to: start + 20.1))
        XCTAssertNil(LaunchTime.milliseconds(from: start, to: start - 1))
        XCTAssertNil(LaunchTime.milliseconds(from: start, to: .distantPast))
    }

    func testTheStartOfThisProcess() throws {
        let start = try XCTUnwrap(LaunchTime.processStart)
        XCTAssertLessThan(start, Date())
        XCTAssertLessThan(Date().timeIntervalSince(start), 86_400)
        XCTAssertEqual(LaunchTime.processStart, start)
    }

    func testAProcessIsLaunchedOnce() {
        _ = LaunchTime.once()
        XCTAssertNil(LaunchTime.once(at: LaunchTime.processStart! + 1))
    }
}

final class WidgetWatchTests: XCTestCase {
    func testTheFirstDropToNothingIsNotBelieved() {
        var watch = WidgetWatch()
        XCTAssertEqual([2, 0, 2, 3, 0, 0, 0, 1].map { watch.looked($0) }, [2, 2, 2, 3, 3, 0, 0, 1])
    }

    /// Most apps have a widget nobody uses.
    func testNothingFromTheStartIsNothing() {
        var watch = WidgetWatch()
        XCTAssertEqual(watch.looked(0), 0)
        XCTAssertEqual(watch, WidgetWatch(count: 0, isZeroNew: false))
        XCTAssertEqual(watch.looked(0), 0)
    }

    /// The two looks can be in two launches.
    func testTheDoubtIsKept() {
        var watch = WidgetWatch(count: 2, isZeroNew: true)
        XCTAssertEqual(watch.looked(0), 0)
        watch = WidgetWatch(count: 2, isZeroNew: true)
        XCTAssertEqual(watch.looked(2), 2)
        XCTAssertFalse(watch.isZeroNew)
    }
}

final class ReinstallWatchTests: XCTestCase {
    /// A phone with one app on it.
    private final class Phone {
        /// Nil while it is locked.
        var keychain: Bool? = false
        var marks: [Bool?] = [false, false]
        /// For a storage that is full.
        var takesMarks = [true, true]

        func delete() { marks = [false, false] }

        private var watch: ReinstallWatch {
            ReinstallWatch(
                item: .init(
                    isThere: { self.keychain }, leave: { self.keychain = true },
                    remove: { if self.keychain != nil { self.keychain = false } }
                ),
                marks: marks.indices.map { index in
                    .init(
                        isThere: { self.marks[index] },
                        leave: { if self.takesMarks[index] { self.marks[index] = true } },
                        remove: { self.marks[index] = false }
                    )
                }
            )
        }

        func launch() -> Bool { watch.look() }

        func forget() { watch.forget() }
    }

    private let phone = Phone()

    func testAForgottenPhoneLooksNewAndNotReinstalled() {
        _ = phone.launch()
        phone.forget()
        XCTAssertEqual(phone.keychain, false)
        XCTAssertEqual(phone.marks, [false, false])
        XCTAssertFalse(phone.launch())
        // The Keychain keeps its item while it is locked, so the marks stay too.
        phone.keychain = nil
        phone.forget()
        phone.keychain = true
        XCTAssertFalse(phone.launch())
    }

    func testTheWholeCycle() {
        XCTAssertFalse(phone.launch())
        XCTAssertEqual(phone.keychain, true)
        XCTAssertEqual(phone.marks, [true, true])
        XCTAssertFalse(phone.launch())
        phone.delete()
        XCTAssertTrue(phone.launch())
        // Once per time.
        XCTAssertFalse(phone.launch())
        phone.delete()
        XCTAssertTrue(phone.launch())
    }

    /// An update from a version that left nothing, and a new phone that got
    /// the files of the old one.
    func testWithoutTheItemNothingIsKnown() {
        phone.marks = [true, true]
        XCTAssertFalse(phone.launch())
        XCTAssertEqual(phone.keychain, true)
        XCTAssertFalse(phone.launch())
    }

    func testOneMarkIsEnough() {
        XCTAssertFalse(phone.launch())
        for index in [0, 1] {
            phone.marks[index] = false
            XCTAssertFalse(phone.launch())
            XCTAssertEqual(phone.marks, [true, true])
        }
    }

    func testALockedKeychainTellsNothing() {
        XCTAssertFalse(phone.launch())
        phone.delete()
        phone.keychain = nil
        XCTAssertFalse(phone.launch())
        // And nothing was left that would hide it later.
        XCTAssertEqual(phone.marks, [false, false])
        phone.keychain = true
        XCTAssertTrue(phone.launch())
    }

    func testAMarkThatCannotBeReadTellsNothing() {
        phone.keychain = true
        phone.marks = [false, nil]
        XCTAssertFalse(phone.launch())
        XCTAssertEqual(phone.marks, [false, nil])
    }

    /// Else each launch would look like another start.
    func testAFullPhoneTellsNothing() {
        phone.takesMarks = [true, false]
        XCTAssertFalse(phone.launch())
        XCTAssertEqual(phone.keychain, false)
        phone.keychain = true
        phone.delete()
        XCTAssertFalse(phone.launch())
        XCTAssertFalse(phone.launch())
    }
}

final class TroubleTests: XCTestCase {
    func testOnlyTheVersionAndTheTimeItTook() {
        XCTAssertEqual(Trouble.crash(version: "2.1.0"), Trouble(name: "rh_app_crashed", version: "2.1.0"))
        XCTAssertEqual(Trouble.outOfMemory(version: nil), Trouble(name: "rh_app_out_of_memory"))
        XCTAssertEqual(
            Trouble.hang(version: "2.1.0", seconds: 3.27), Trouble(name: "rh_app_hung", version: "2.1.0", seconds: 3.3)
        )
    }

    func testWhatTheServerWouldNotTakeIsLeftOut() {
        XCTAssertEqual(Trouble.crash(version: "").version, nil)
        XCTAssertEqual(Trouble.crash(version: String(repeating: "1", count: 40)).version?.count, 40)
        XCTAssertEqual(Trouble.crash(version: String(repeating: "1", count: 41)).version, nil)
        XCTAssertEqual(Trouble.crash(version: "1.0 β").version, nil)
        XCTAssertEqual(Trouble.hang(version: nil, seconds: 4_000).seconds, 600)
        for odd in [-1, Double.nan, .infinity] { XCTAssertNil(Trouble.hang(version: nil, seconds: odd).seconds) }
    }
}
