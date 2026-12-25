import XCTest
@testable import RevenueHog

/// What opens the app: links and notifications.
final class AppFrontTests: XCTestCase {
    private func at(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: 1_000_000 + seconds) }

    func testWhateverComesBeforeTheAppIsActiveStartedIt() {
        var front = AppFront()
        XCTAssertTrue(front.isCold(at: at(0)))
        front.cameToForeground()
        XCTAssertTrue(front.isCold(at: at(0.3)))
        _ = front.becameActive(at: at(1))
        // SwiftUI hands a link over a moment later.
        XCTAssertTrue(front.isCold(at: at(1.1)))
        XCTAssertFalse(front.isCold(at: at(4)))
        front.turnedInactive()
        front.wentToBackground()
        XCTAssertFalse(front.isCold(at: at(60)))
    }

    func testInUseMeansActiveForAWhile() {
        var front = AppFront()
        XCTAssertFalse(front.isInUse(at: at(0)))
        _ = front.becameActive(at: at(1))
        XCTAssertFalse(front.isInUse(at: at(3)))
        XCTAssertTrue(front.isInUse(at: at(3.1)))
        front.turnedInactive()
        XCTAssertFalse(front.isInUse(at: at(10)))
        _ = front.becameActive(at: at(20))
        XCTAssertFalse(front.isInUse(at: at(20.5)))
    }

    /// The capture was started in the middle of it all, so nothing that comes
    /// now opened the app.
    func testAnAppThatWasFoundActiveIsInUse() {
        var front = AppFront()
        XCTAssertTrue(front.becameActive(at: .distantPast))
        XCTAssertTrue(front.isInUse(at: at(0)))
        XCTAssertFalse(front.isCold(at: at(0)))
    }

    /// An alert on top makes the app inactive and active again, and that is
    /// not another visit.
    func testAVisitBeginsOnce() {
        var front = AppFront()
        front.cameToForeground()
        XCTAssertTrue(front.becameActive(at: at(1)))
        front.turnedInactive()
        XCTAssertFalse(front.becameActive(at: at(5)))
        XCTAssertEqual(front.visits, 1)
        front.turnedInactive()
        front.wentToBackground()
        XCTAssertFalse(front.isInForeground)
        front.cameToForeground()
        XCTAssertTrue(front.isInForeground)
        XCTAssertEqual(front.visits, 2)
        XCTAssertTrue(front.becameActive(at: at(60)))
    }
}

final class OpenedLinkTests: XCTestCase {
    private func page(_ text: String, own: Set<String> = ["myapp"]) -> OpenedLink? {
        OpenedLink(.page(URL(string: text)!), ownSchemes: own)
    }

    private func address(_ text: String, own: Set<String> = ["myapp"]) -> OpenedLink? {
        OpenedLink(.address(URL(string: text)!), ownSchemes: own)
    }

    func testAWebLinkKeepsItsDomainAndTagsAndNothingElse() {
        let link = page("https://WWW.Example.com/invite/4711?token=secret&utm_source=newsletter&utm_campaign=Spring%20Sale#top")
        XCTAssertEqual(link?.kind, .web)
        XCTAssertEqual(link?.host, "www.example.com")
        XCTAssertEqual(link?.source, "newsletter")
        XCTAssertEqual(link?.campaign, "Spring Sale")
        XCTAssertFalse("\(link!)".contains("4711"))
        XCTAssertFalse("\(link!)".contains("secret"))
    }

    func testALinkWithTheAppsOwnSchemeHasNoDomain() {
        let link = address("myapp://paywall/annual?utm_source=mail")
        XCTAssertEqual(link?.kind, .app)
        XCTAssertNil(link?.host)
        XCTAssertEqual(link?.source, "mail")
        XCTAssertNil(link?.campaign)
    }

    /// The system hands the web addresses in a widget over as such, which it
    /// does with no other ones. A link with the app's own scheme in a widget
    /// looks like any other.
    func testAWebAddressInAWidgetIsNoLinkFromOutside() {
        XCTAssertNil(address("https://example.com/today?utm_source=widget"))
        XCTAssertNil(address("http://example.com/"))
        XCTAssertEqual(address("myapp://today?utm_source=widget")?.source, "widget")
    }

    /// It opens every address there is, so they tell where people go.
    func testABrowserSaysOfAWebLinkOnlyThatItWasOne() {
        for link in [
            address("https://example.com/?utm_source=x", own: ["http", "https"]),
            page("https://example.com/?utm_source=x", own: ["http", "https"]),
        ] {
            XCTAssertEqual(link?.kind, .web)
            XCTAssertNil(link?.host)
            XCTAssertNil(link?.source)
        }
        let own = address("mybrowser://open?utm_source=x", own: ["mybrowser", "https"])
        XCTAssertEqual(own?.kind, .app)
        XCTAssertEqual(own?.source, "x")
    }

    func testTheToolsOfADeveloperDoNotCount() {
        for text in [
            "exp://192.168.1.20:8081", "exps://example.com", "EXP+my-app://expo-development-client/?url=http%3A%2F%2F192.168.1.20%3A8081",
            "myapp://expo-development-client/?url=http%3A%2F%2F192.168.1.20%3A8081",
        ] {
            XCTAssertNil(address(text), text)
        }
        XCTAssertNotNil(address("expenses://open"))
        XCTAssertNotNil(address("myapp://expo"))
    }

    func testAFileIsNoLink() {
        XCTAssertNil(address("file:///private/var/mobile/report.pdf"))
    }

    func testTheWayBackFromASignInIsNoOpen() {
        for text in [
            "fb1234567890://authorize", "FB1234567890://authorize",
            "com.googleusercontent.apps.123-abc:/oauth2redirect",
            "msauth.com.example.app://auth", "db-abc123://1/connect",
            "myapp://callback?code=4%2F0Ab&state=xyz", "myapp://callback?state=xyz&error=access_denied",
            "https://example.com/callback?code=abc&state=xyz",
            "myapp://callback#access_token=abc", "myapp://callback#id_token=abc&x=1",
            "myapp://callback?oauth_token=abc&oauth_verifier=def", "myapp://callback?oauth_verifier=def",
            "https://example.com/saml?SAMLResponse=abc",
        ] {
            XCTAssertNil(text.hasPrefix("https") ? page(text) : address(text), text)
        }
    }

    func testWhatOnlyLooksLikeOneCounts() {
        for text in [
            "fbmessages://x", "myapp://redeem?code=GIFT", "myapp://filter?state=TX", "myapp://help?error=7",
            "myapp://callback?next=access_token", "https://example.com/state/code",
        ] {
            XCTAssertNotNil(text.hasPrefix("https") ? page(text) : address(text), text)
        }
    }

    func testTagsAreNamesOfCampaignsOrNothing() {
        func source(_ value: String) -> String? { address("myapp://x?utm_source=\(value)")?.source }
        XCTAssertEqual(source("spring+sale"), "spring+sale")
        XCTAssertEqual(source("a.b_c-d%207"), "a.b_c-d 7")
        XCTAssertEqual(source("%20news%20"), "news")
        // Letters of any language, of which one can be several bytes.
        XCTAssertEqual(source("%C3%BCbersicht"), "übersicht")
        XCTAssertEqual(source("%E3%81%82"), "あ")
        XCTAssertEqual(source(String(repeating: "x", count: 40))?.count, 40)
        for bad in ["", "%20", "ann%40example.com", "a/b", "a%22b", "%F0%9F%8E%89", "a%0Ab", String(repeating: "x", count: 41)] {
            XCTAssertNil(source(bad), bad)
        }
        // The first one counts, whatever follows.
        XCTAssertEqual(address("myapp://x?utm_source=a&utm_source=b")?.source, "a")
        XCTAssertEqual(address("myapp://x?UTM_Source=a")?.source, "a")
        XCTAssertNil(address("myapp://x?utm_source")?.source)
    }

    /// The server takes nothing else for a domain.
    func testOnlyADomainIsADomain() {
        XCTAssertEqual(page("https://a-b.example.co.uk:8443/x")?.host, "a-b.example.co.uk")
        XCTAssertEqual(page("https://ann:secret@example.com/x")?.host, "example.com")
        for text in ["https://localhost/x", "https:///x", "https://\(String(repeating: "a", count: 98)).com/"] {
            XCTAssertEqual(page(text)?.kind, .web, text)
            XCTAssertNil(page(text)?.host, text)
        }
    }

    func testTheSchemesOfAnApp() {
        let info: [String: Any] = ["CFBundleURLTypes": [
            ["CFBundleURLName": "main", "CFBundleURLSchemes": ["MyApp", "fb123"]],
            ["CFBundleURLSchemes": ["com.example.app"]],
            ["CFBundleTypeRole": "Editor"],
        ]]
        XCTAssertEqual(OwnSchemes.find(in: info), ["myapp", "fb123", "com.example.app"])
        XCTAssertEqual(OwnSchemes.find(in: nil), [])
        XCTAssertEqual(OwnSchemes.find(in: ["CFBundleURLTypes": "damaged"]), [])
    }
}

final class LinkWatchTests: XCTestCase {
    private var watch = LinkWatch()

    override func setUp() {
        super.setUp()
        watch = LinkWatch()
    }

    private func at(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: 1_000_000 + seconds) }

    private var inBackground: AppFront {
        var front = AppFront()
        _ = front.becameActive(at: at(-600))
        front.wentToBackground()
        return front
    }

    func testALinkThatBringsTheAppToTheFrontCounts() {
        XCTAssertTrue(watch.counts(at: at(0), front: AppFront()))
        XCTAssertTrue(watch.counts(at: at(0), front: inBackground))
        var front = inBackground
        _ = front.becameActive(at: at(-2))
        XCTAssertTrue(watch.counts(at: at(0), front: front))
    }

    /// One the app opens to itself, for example.
    func testALinkWhileTheAppIsInUseDoesNot() {
        var front = inBackground
        _ = front.becameActive(at: at(-2.5))
        XCTAssertFalse(watch.counts(at: at(0), front: front))
    }

    /// A checkout in the browser that ends with a link to the app.
    func testTheWayBackFromAPageDoesNotCount() {
        watch.leftByLink(at: at(0))
        XCTAssertFalse(watch.counts(at: at(599), front: inBackground))
        XCTAssertTrue(watch.counts(at: at(600), front: inBackground))
    }

    /// The app follows the link in it, and that is one open and not two.
    func testTheLinkOfANotificationDoesNotCount() {
        watch.notificationOpened(at: at(0))
        XCTAssertFalse(watch.counts(at: at(5), front: inBackground))
        XCTAssertTrue(watch.counts(at: at(5.1), front: inBackground))
    }

    func testAClockThatWasSetBackHidesNoLinks() {
        watch.leftByLink(at: at(7_200))
        watch.notificationOpened(at: at(7_200))
        XCTAssertTrue(watch.counts(at: at(0), front: inBackground))
    }
}

final class NotificationWatchTests: XCTestCase {
    private var watch = NotificationWatch()

    override func setUp() {
        super.setUp()
        watch = NotificationWatch()
    }

    private func at(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: 1_000_000 + seconds) }

    private func tap(_ seconds: TimeInterval, isButton: Bool) -> NotificationWatch.Tap {
        .init(isCold: false, isButton: isButton, isRemote: true, at: at(seconds))
    }

    func testATapOnTheNotificationAlwaysOpensTheApp() {
        XCTAssertEqual(watch.tapped(tap(0, isButton: false), isInForeground: false), tap(0, isButton: false))
        XCTAssertEqual(watch.cameToForeground(at: at(0.3)), [])
    }

    func testAButtonCountsWhenItBringsTheAppToTheFront() {
        XCTAssertNil(watch.tapped(tap(0, isButton: true), isInForeground: false))
        XCTAssertEqual(watch.cameToForeground(at: at(4.9)), [tap(0, isButton: true)])
        XCTAssertEqual(watch.cameToForeground(at: at(5)), [])
        // The app is there already.
        XCTAssertEqual(watch.tapped(tap(10, isButton: true), isInForeground: true), tap(10, isButton: true))
    }

    /// "Mark as done" does its work and shows nothing. The app that is opened
    /// a minute later was opened by hand.
    func testAButtonThatWorksInTheBackgroundIsNoOpen() {
        XCTAssertNil(watch.tapped(tap(0, isButton: true), isInForeground: false))
        XCTAssertEqual(watch.cameToForeground(at: at(60)), [])
        XCTAssertNil(watch.tapped(tap(100, isButton: true), isInForeground: false))
        XCTAssertEqual(watch.cameToForeground(at: at(20)), [])
    }
}
