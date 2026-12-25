import Foundation
#if os(iOS)
import UIKit
#endif

/// Where a link that the app opens leads.
enum WayOut: Equatable {
    case writeReview
    case manageSubscriptions
    case storePage
    /// The app's page in Settings, or its notification settings.
    case settings
    /// Out of the app. `kind` is `web`, `mail`, `phone` or `app`, and `page`
    /// the entry of the app's own list that fits.
    case outside(kind: String, page: String?)

    private static let calls: Set<String> = ["tel", "sms", "facetime", "facetime-audio"]
    /// Of the address that Apple gives out for the app's page in Settings.
    private static let settingsScheme: String? = {
        #if os(iOS)
        return URL(string: UIApplication.openSettingsURLString)?.scheme
        #else
        return "app-settings"
        #endif
    }()

    /// Nil for a link that stays in the app.
    init?(_ url: URL, ownSchemes: Set<String>, ownPages: OwnPages) {
        if let store = StoreLink(url) {
            switch store {
            case .writeReview: self = .writeReview
            case .manageSubscriptions: self = .manageSubscriptions
            case .page: self = .storePage
            }
            return
        }
        guard let scheme = url.scheme?.lowercased(), !ownSchemes.contains(scheme) else { return nil }
        switch scheme {
        case Self.settingsScheme: self = .settings
        case "https", "http": self = .outside(kind: "web", page: ownPages.fitting(url))
        case "mailto": self = .outside(kind: "mail", page: nil)
        case _ where Self.calls.contains(scheme): self = .outside(kind: "phone", page: nil)
        default: self = .outside(kind: "app", page: nil)
        }
    }
}

/// The pages an app wants to tell apart: a host, or a host with the start of a
/// path. No other address is ever sent.
struct OwnPages {
    static let most = 50
    static let longest = 80
    private static let characters = Set("abcdefghijklmnopqrstuvwxyz0123456789./_-")

    private struct Page {
        var entry: String
        var host: Substring
        var path: [Substring]
    }

    /// The longest first.
    private let pages: [Page]
    /// Entries that are no page, or are over the limit.
    let ignored: [String]

    init(_ entries: [String]) {
        var pages: [Page] = []
        var ignored: [String] = []
        for entry in entries {
            let parts = entry.split(separator: "/")
            if pages.count < Self.most, entry.count <= Self.longest, entry.allSatisfy(Self.characters.contains),
               !entry.hasPrefix("/"), let host = parts.first, host.contains(".") {
                pages.append(Page(entry: entry, host: Self.plain(host), path: Array(parts.dropFirst())))
            } else {
                ignored.append(entry)
            }
        }
        self.pages = pages.sorted { $0.entry.count > $1.entry.count }
        self.ignored = ignored
    }

    /// The longest entry that fits. A path fits in whole pieces, so "/terms"
    /// is also "/terms/eu", but not "/terms-of-use".
    func fitting(_ url: URL) -> String? {
        guard !pages.isEmpty, let host = url.host?.lowercased() else { return nil }
        let path = url.path.lowercased().split(separator: "/")
        return pages.first { $0.host == Self.plain(host[...]) && path.starts(with: $0.path) }?.entry
    }

    private static func plain(_ host: Substring) -> Substring { host.hasPrefix("www.") ? host.dropFirst(4) : host }
}

/// Works out which link took people out of the app. Many apps try another app
/// first and the website when that fails, so the last one counts, and only
/// when the app is really left.
struct LeavingWatch {
    /// How long after a link the app may turn inactive because of it.
    static let patience: TimeInterval = 3

    private var waiting: (way: WayOut, at: Date)?

    mutating func opened(_ way: WayOut, at: Date) { waiting = (way, at) }

    /// The app is not active any more. Returns the link that did it, and when
    /// it was opened.
    mutating func turnedInactive(at: Date) -> (way: WayOut, at: Date)? {
        defer { waiting = nil }
        // Either way around, because the clock may have been set back.
        guard let waiting, abs(at.timeIntervalSince(waiting.at)) <= Self.patience else { return nil }
        return waiting
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
extension AutomaticCapture {
    // MARK: - Leaving the app

    /// What a link that the app opens can turn into. The way back from one is
    /// no open from a link, so those need to know too.
    static let linkNames = [
        "rh_review_page_opened", "rh_manage_subscription_opened", "rh_settings_opened",
        "rh_app_store_page_opened", "rh_outside_link_opened", "rh_opened_from_link",
    ]

    /// The app opened a link. It is compared with a few addresses and
    /// forgotten.
    func linkOpened(_ url: URL, at: Date) {
        guard wants(Self.linkNames) else { return }
        queue.async {
            guard let way = WayOut(url, ownSchemes: OwnSchemes.ofThisApp, ownPages: self.ownPages) else { return }
            switch way {
            case .writeReview: self.tell("rh_review_page_opened", at: at)
            case .manageSubscriptions: self.tell("rh_manage_subscription_opened", at: at)
            default: break
            }
            self.leaving.opened(way, at: at)
        }
    }

    /// On the queue. The app is not active any more.
    func leftByLink(at: Date) {
        guard let link = leaving.turnedInactive(at: at) else { return }
        switch link.way {
        // Told when they were opened.
        case .writeReview, .manageSubscriptions: break
        case .settings: tell("rh_settings_opened", at: link.at)
        case .storePage: tell("rh_app_store_page_opened", at: link.at)
        case .outside(let kind, let page):
            // Nobody comes back from a mail or a call with a link.
            if ["web", "app"].contains(kind) { links.leftByLink(at: link.at) }
            var properties: [String: any Sendable] = ["kind": kind]
            properties["page"] = page
            tell("rh_outside_link_opened", properties, at: link.at)
        }
    }
}
#endif
