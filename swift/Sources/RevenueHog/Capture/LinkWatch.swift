import Foundation

/// A link that opened the app, cut down to what may be sent. The link itself
/// is never kept.
struct OpenedLink: Equatable {
    enum Kind: String {
        /// A web address the system hands to the app that owns the domain.
        case web
        /// A link with the app's own scheme.
        case app
    }

    /// How it came to the app.
    enum Way {
        /// As a web page somebody is looking at, which is how the system hands
        /// over the addresses of the app's own domains.
        case page(URL)
        /// As a plain address.
        case address(URL)
    }

    var kind: Kind
    /// The domain of a web link.
    var host: String?
    var source: String?
    var campaign: String?
    /// The one part of an address like `https://go.example.com/spring`, which is
    /// how a short link looks. Never part of the event: the client only sends it
    /// when the domain is one that the server named as the app's own.
    var key: String?
    /// The click that a browser counted before it handed over to the app.
    var clickId: String?

    /// What the two are called on their way to the client.
    static let keyName = "shortKey", clickName = "clickId"

    /// Nil when nobody followed a link from outside: a file, the way back from
    /// a sign-in, a tap on the app's own widget, or a tool of a developer.
    ///
    /// - Parameter ownSchemes: the ones the app declares, in lowercase.
    init?(_ way: Way, ownSchemes: Set<String>) {
        let url: URL
        switch way {
        case .page(let page): url = page
        case .address(let address): url = address
        }
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let scheme = parts.scheme?.lowercased(), scheme != "file",
              !Self.isBackFromSignIn(scheme, parts), !Self.isDevelopment(scheme, parts.host)
        else { return nil }
        let isWeb = scheme == "https" || scheme == "http"
        let isBrowser = !ownSchemes.isDisjoint(with: ["https", "http"])
        // The system hands web addresses as such to browsers only. To every
        // other app they come from one of its widgets.
        if case .address = way, isWeb, !isBrowser { return nil }
        kind = isWeb ? .web : .app
        // In a browser the domain and the tags would tell where people go.
        if isWeb, isBrowser { return }
        if kind == .web {
            host = Self.domain(parts.host)
            key = Self.shortKey(parts.percentEncodedPath)
            clickId = Self.clickId(in: parts)
        }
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

    /// How Expo's tools open an app that is being developed.
    private static func isDevelopment(_ scheme: String, _ host: String?) -> Bool {
        ["exp", "exps"].contains(scheme) || scheme.hasPrefix("exp+") || host?.lowercased() == "expo-development-client"
    }

    private static let domainCharacters = Set("abcdefghijklmnopqrstuvwxyz0123456789.-_")

    private static func domain(_ host: String?) -> String? {
        guard let host = host?.lowercased(), host.count <= 100, host.allSatisfy(domainCharacters.contains),
              host.contains("."), !host.split(separator: ".", omittingEmptySubsequences: false).contains("")
        else { return nil }
        return host
    }

    private static let letters = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")

    private static func shortKey(_ path: String) -> String? {
        let key = path.dropFirst()
        guard (1...64).contains(key.count), key.allSatisfy({ letters.contains($0) || $0 == "_" || $0 == "-" })
        else { return nil }
        return String(key)
    }

    private static func clickId(in parts: URLComponents) -> String? {
        guard let id = parts.queryItems?.first(where: { $0.name == "rh_cid" })?.value, id.count == 26,
              id.allSatisfy(letters.contains)
        else { return nil }
        return id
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

    func counts(at: Date, front: AppFront) -> Bool {
        guard !front.isInUse(at: at) else { return false }
        if let leftAt, abs(at.timeIntervalSince(leftAt)) < Self.wayBack { return false }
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
        guard let link = OpenedLink(way, ownSchemes: OwnSchemes.ofThisApp), links.counts(at: at, front: front)
        else { return }
        var properties: [String: any Sendable] = ["cold": front.isCold(at: at), "kind": link.kind.rawValue]
        properties["host"] = link.host
        properties["source"] = link.source
        properties["campaign"] = link.campaign
        properties[OpenedLink.keyName] = link.key
        properties[OpenedLink.clickName] = link.clickId
        tell("rh_opened_from_link", properties, at: at)
    }

    /// Later links go to the delegate of a scene that is there already.
    func lookAtDelegate(of scene: UIScene) {
        guard mayWrap("rh_opened_from_link"), let delegate = scene.delegate else { return }
        MethodWraps.sceneDelegate(delegate)
    }
}

private extension OpenedLink.Way {
    /// Nil for what is no link, like a tap on a widget beside every link in it.
    init?(_ activity: NSUserActivity) {
        guard activity.activityType == NSUserActivityTypeBrowsingWeb, let page = activity.webpageURL else { return nil }
        self = .page(page)
    }
}
#endif
