import Foundation

/// A link that opened the app, cut down to what may be sent. The link itself
/// is never kept.
struct OpenedLink: Equatable {
    enum Kind: String {
        /// A web address the system hands to the app that owns the domain.
        case web
        /// A link with the app's own scheme.
        case app
        /// A tap on one of the app's own widgets.
        case widget
    }

    /// How it came to the app.
    enum Way {
        /// As a web page somebody is looking at, which is how the system hands
        /// over the addresses of the app's own domains.
        case page(URL)
        /// As a plain address.
        case address(URL)
        /// A tap on a widget, beside any link in it.
        case widget
    }

    var kind: Kind
    /// The domain of a web link.
    var host: String?
    var source: String?
    var campaign: String?

    /// Nil when nobody followed a link: a file, or the way back from a sign-in.
    ///
    /// - Parameter ownSchemes: the ones the app declares, in lowercase.
    init?(_ way: Way, ownSchemes: Set<String>) {
        let url: URL
        switch way {
        case .widget:
            kind = .widget
            return
        case .page(let page): url = page
        case .address(let address): url = address
        }
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let scheme = parts.scheme?.lowercased(), scheme != "file",
              !Self.isBackFromSignIn(scheme, parts)
        else { return nil }
        let isWeb = scheme == "https" || scheme == "http"
        switch way {
        case .page: kind = .web
        // A web address in a widget is the only one that comes this way, but
        // for an app that opens every web address there is.
        case .address where isWeb: kind = ownSchemes.contains(scheme) ? .web : .widget
        default: kind = .app
        }
        // In a browser the domain and the tags would tell where people go.
        guard ownSchemes.isDisjoint(with: ["https", "http"]) else { return }
        if kind == .web { host = Self.domain(parts.host) }
        source = Self.tag("utm_source", in: parts)
        campaign = Self.tag("utm_campaign", in: parts)
    }

    /// Known by the scheme the big providers use, or by what only they add to
    /// an address. Only the names are looked at.
    private static func isBackFromSignIn(_ scheme: String, _ parts: URLComponents) -> Bool {
        if ["com.googleusercontent.apps.", "msauth.", "db-"].contains(where: scheme.hasPrefix) { return true }
        if scheme.hasPrefix("fb"), let next = scheme.dropFirst(2).first, ("0"..."9").contains(next) { return true }
        let query = [parts.percentEncodedQuery, parts.percentEncodedFragment].compactMap { $0 }.joined(separator: "&")
        let names = Set(query.split { $0 == "&" || $0 == "?" }.compactMap {
            $0.split(separator: "=", omittingEmptySubsequences: false).first?.lowercased()
        })
        if names.contains("state"), names.contains("code") || names.contains("error") { return true }
        return !names.isDisjoint(with: [
            "access_token", "id_token", "oauth_token", "oauth_verifier", "samlresponse",
        ])
    }

    private static let domainCharacters = Set("abcdefghijklmnopqrstuvwxyz0123456789.-_")

    private static func domain(_ host: String?) -> String? {
        guard let host = host?.lowercased(), host.count <= 100, host.allSatisfy(domainCharacters.contains),
              host.contains("."), !host.split(separator: ".", omittingEmptySubsequences: false).contains("")
        else { return nil }
        return host
    }

    private static let tagCharacters = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: " ._-+"))

    /// Anything longer or with other characters in it could be more than the
    /// name of a campaign.
    private static func tag(_ name: String, in parts: URLComponents) -> String? {
        guard let item = parts.queryItems?.first(where: { $0.name.lowercased() == name }),
              let value = item.value?.trimmingCharacters(in: .whitespaces),
              (1...40).contains(value.unicodeScalars.count),
              value.unicodeScalars.allSatisfy(tagCharacters.contains)
        else { return nil }
        return value
    }
}

/// Tells an open from outside from a link that only passes through while
/// people use the app.
struct LinkWatch {
    /// Somebody who left for a page may come back with a link from there.
    static let wayBack: TimeInterval = 600
    /// The app follows the link of a notification this soon after the tap.
    static let ofNotification: TimeInterval = 5

    private var leftAt: Date?
    private var tappedAt: Date?

    /// The app opened a page or another app, and people left it for that.
    mutating func leftByLink(at: Date) { leftAt = at }

    mutating func notificationOpened(at: Date) { tappedAt = at }

    func counts(_ link: OpenedLink, at: Date, front: AppFront) -> Bool {
        guard !front.isInUse(at: at) else { return false }
        // Nobody comes back from a website by tapping a widget.
        if link.kind != .widget, let leftAt, abs(at.timeIntervalSince(leftAt)) < Self.wayBack { return false }
        if let tappedAt, abs(at.timeIntervalSince(tappedAt)) <= Self.ofNotification { return false }
        return true
    }
}

/// The schemes an app declares for itself in its Info.plist, in lowercase.
enum OwnSchemes {
    static let ofThisApp = find(in: Bundle.main.infoDictionary)

    static func find(in info: [String: Any]?) -> Set<String> {
        let types = info?["CFBundleURLTypes"] as? [[String: Any]] ?? []
        return Set(types.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }.map { $0.lowercased() })
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import UIKit
import WidgetKit

extension AutomaticCapture {
    // MARK: - Links

    /// The system made a scene, and says what for.
    func sceneMade(with options: UIScene.ConnectionOptions, at: Date) {
        guard wants("rh_opened_from_link") else { return }
        if options.notificationResponse != nil { queue.async { self.links.notificationOpened(at: at) } }
        linksArrived(options.urlContexts, options.userActivities, at: at)
    }

    /// On the main thread, and nothing is done here but taking the addresses
    /// out of the system's objects.
    func linksArrived(_ contexts: Set<UIOpenURLContext>, _ activities: Set<NSUserActivity>, at: Date) {
        guard wants("rh_opened_from_link") else { return }
        let ways = contexts.map { OpenedLink.Way.address($0.url) } + activities.compactMap(OpenedLink.Way.init)
        queue.async { ways.forEach { self.linkArrived($0, at: at) } }
    }

    /// The app says so itself.
    func cameByLink(_ url: URL, at: Date) {
        let isWeb = ["https", "http"].contains(url.scheme?.lowercased())
        queue.async { self.linkArrived(isWeb ? .page(url) : .address(url), at: at) }
    }

    private func linkArrived(_ way: OpenedLink.Way, at: Date) {
        guard let link = OpenedLink(way, ownSchemes: OwnSchemes.ofThisApp), links.counts(link, at: at, front: front)
        else { return }
        var properties: [String: any Sendable] = ["cold": front.isCold(at: at), "kind": link.kind.rawValue]
        properties["host"] = link.host
        properties["source"] = link.source
        properties["campaign"] = link.campaign
        tell("rh_opened_from_link", properties, at: at)
    }

    /// Later links go to the delegate of a scene that is there already.
    func lookAtDelegate(of scene: UIScene) {
        guard mayWrap("rh_opened_from_link"), let delegate = scene.delegate else { return }
        MethodWraps.sceneDelegate(delegate)
    }
}

private extension OpenedLink.Way {
    /// Nil for what is no link, like a page handed over from another device.
    init?(_ activity: NSUserActivity) {
        if activity.activityType == NSUserActivityTypeBrowsingWeb, let page = activity.webpageURL {
            self = .page(page)
        } else if #available(iOS 14.0, *), activity.userInfo?[WidgetCenter.UserInfoKey.kind] != nil {
            self = .widget
        } else {
            return nil
        }
    }
}
#endif
