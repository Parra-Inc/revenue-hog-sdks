import XCTest
@testable import RevenueHog

/// The links an app opens, and which of them people left it for.
final class WayOutTests: XCTestCase {
    private func way(_ text: String, own: Set<String> = ["myapp"], pages: [String] = []) -> WayOut? {
        WayOut(URL(string: text)!, ownSchemes: own, ownPages: OwnPages(pages))
    }

    func testTheStore() {
        XCTAssertEqual(way("https://apps.apple.com/app/id1?action=write-review"), .writeReview)
        XCTAssertEqual(way("itms-apps://apps.apple.com/account/subscriptions"), .manageSubscriptions)
        XCTAssertEqual(way("itms-apps://apps.apple.com/app/id1"), .storePage)
    }

    func testSettings() {
        XCTAssertEqual(way("app-settings:"), .settings)
        XCTAssertEqual(way("app-settings:notifications"), .settings)
    }

    func testTheKindsOfOtherLinks() {
        for (kind, links) in [
            "web": ["https://example.com/a", "HTTP://example.com"],
            "mail": ["mailto:help@example.com?subject=Hi"],
            "phone": ["tel:5551234", "telprompt:5551234", "sms:5551234", "facetime:ann@example.com", "facetime-audio:1"],
            "app": ["whatsapp://send?text=Hi", "maps://?q=x", "shortcuts://run"],
        ] {
            for link in links { XCTAssertEqual(way(link), .outside(kind: kind, page: nil), link) }
        }
    }

    func testTheAppsOwnSchemesLeadNowhereElse() {
        XCTAssertNil(way("myapp://paywall"))
        XCTAssertNil(way("MyApp://paywall"))
        XCTAssertNotNil(way("myapp2://paywall"))
        // A browser opens web addresses itself, but not the store's.
        XCTAssertNil(way("https://example.com/", own: ["https", "http"]))
        XCTAssertEqual(way("https://apps.apple.com/account/subscriptions", own: ["https"]), .manageSubscriptions)
    }

    /// The only addresses that are ever sent are the ones the app wrote down.
    func testAnOwnPageIsNamed() {
        let pages = ["example.com/terms", "help.example.com"]
        XCTAssertEqual(way("https://example.com/terms", pages: pages), .outside(kind: "web", page: "example.com/terms"))
        XCTAssertEqual(way("https://example.com/other?id=4711", pages: pages), .outside(kind: "web", page: nil))
    }
}

final class OwnPagesTests: XCTestCase {
    private let pages = OwnPages([
        "example.com", "example.com/terms", "example.com/terms/eu", "help.example.com", "www.example.org/a_b-c",
    ])

    private func fitting(_ text: String) -> String? { pages.fitting(URL(string: text)!) }

    func testTheLongestEntryThatFits() {
        XCTAssertEqual(fitting("https://example.com/"), "example.com")
        XCTAssertEqual(fitting("https://example.com/privacy"), "example.com")
        XCTAssertEqual(fitting("https://example.com/terms"), "example.com/terms")
        XCTAssertEqual(fitting("https://example.com/terms/"), "example.com/terms")
        XCTAssertEqual(fitting("https://www.example.com/terms/us?lang=en#top"), "example.com/terms")
        XCTAssertEqual(fitting("https://www.example.com/terms/eu?lang=en"), "example.com/terms/eu")
        XCTAssertEqual(fitting("HTTPS://EXAMPLE.COM/Terms"), "example.com/terms")
        XCTAssertEqual(fitting("https://help.example.com/a/b"), "help.example.com")
        XCTAssertEqual(fitting("https://example.org/a_b-c"), "www.example.org/a_b-c")
    }

    /// A path fits in whole pieces, and a host as a whole.
    func testWhatOnlyBeginsTheSameDoesNotFit() {
        XCTAssertEqual(fitting("https://example.com/terms-of-use"), "example.com")
        XCTAssertNil(fitting("https://blog.example.com/terms"))
        XCTAssertNil(fitting("https://example.com.evil.net/terms"))
        XCTAssertNil(fitting("https://notexample.com/"))
        XCTAssertNil(fitting("https://example.org/"))
        XCTAssertNil(fitting("https:///terms"))
    }

    func testWhatIsNoPageIsLeftOut() {
        let bad = [
            "https://example.com/terms", "Example.com", "example.com/a b", "example.com/?x=1", "/terms", "terms", "",
            String(repeating: "a", count: 77) + ".com",
        ]
        let pages = OwnPages(bad + ["example.com"])
        XCTAssertEqual(pages.ignored, bad)
        XCTAssertEqual(pages.fitting(URL(string: "https://example.com/terms")!), "example.com")
    }

    func testAtMostFifty() {
        let pages = OwnPages((1...51).map { "example.com/\($0)" })
        XCTAssertEqual(pages.ignored, ["example.com/51"])
        XCTAssertEqual(pages.fitting(URL(string: "https://example.com/50")!), "example.com/50")
        XCTAssertNil(pages.fitting(URL(string: "https://example.com/51")!))
    }
}

final class LeavingWatchTests: XCTestCase {
    private var watch = LeavingWatch()
    private let web = WayOut.outside(kind: "web", page: nil)
    private let app = WayOut.outside(kind: "app", page: nil)

    override func setUp() {
        super.setUp()
        watch = LeavingWatch()
    }

    private func at(_ seconds: TimeInterval) -> Date { Date(timeIntervalSince1970: 1_000_000 + seconds) }

    func testALinkCountsWhenTheAppIsLeftForIt() {
        watch.opened(.settings, at: at(0))
        let left = watch.turnedInactive(at: at(3))
        XCTAssertEqual(left?.way, .settings)
        XCTAssertEqual(left?.at, at(0))
        // Once.
        XCTAssertNil(watch.turnedInactive(at: at(3.1)))
    }

    /// Nothing opened, and the app was left for some other reason later.
    func testALinkThatOpensNothingDoesNot() {
        XCTAssertNil(watch.turnedInactive(at: at(0)))
        watch.opened(app, at: at(1))
        XCTAssertNil(watch.turnedInactive(at: at(4.1)))
        XCTAssertNil(watch.turnedInactive(at: at(4.2)))
        // With a clock that was set back in between.
        watch.opened(app, at: at(3_600))
        XCTAssertNil(watch.turnedInactive(at: at(10)))
    }

    /// Another app first, and the website when it is not there.
    func testTheLastOfSeveralCounts() {
        watch.opened(app, at: at(0))
        watch.opened(web, at: at(0.4))
        XCTAssertEqual(watch.turnedInactive(at: at(1))?.way, web)
        XCTAssertNil(watch.turnedInactive(at: at(1.5)))
    }
}
