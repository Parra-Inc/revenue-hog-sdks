import Foundation

/// The two places of the App Store the capture recognises in a link. The link
/// itself is never kept or sent.
enum StoreLink: Equatable {
    case writeReview
    case manageSubscriptions

    /// Links that open the store: web links, and the store's own schemes.
    private static let schemes: Set<String> = ["https", "http", "itms-apps", "itms-appss", "itms", "itmss"]
    private static let pages: Set<String> = ["apps.apple.com", "itunes.apple.com"]
    /// Older addresses of the subscriptions page, still used by apps.
    private static let accounts: Set<String> = ["buy.itunes.apple.com", "finance-app.itunes.apple.com"]

    /// Nil for every link that is neither, which is nearly all of them.
    init?(_ url: URL) {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let scheme = parts.scheme?.lowercased(), Self.schemes.contains(scheme)
        else { return nil }
        let host = parts.host?.lowercased() ?? ""
        // The last pieces of the path, so a country in front does not matter.
        let path = parts.path.lowercased().split(separator: "/")
        if Self.pages.contains(host) || Self.accounts.contains(host),
           path.suffix(2) == ["account", "subscriptions"] || path.last == "managesubscriptions" {
            self = .manageSubscriptions
            return
        }
        guard Self.pages.contains(host) else { return nil }
        let asksForReview = parts.queryItems?.contains {
            $0.name.lowercased() == "action" && $0.value?.lowercased() == "write-review"
        } ?? false
        // The second one is how links asked for reviews before iOS 11.
        guard asksForReview || path.last == "viewcontentsuserreviews" else { return nil }
        self = .writeReview
    }
}

/// Where something was shared to, in the few words that are sent. Everything
/// that is not one of Apple's own targets is `other`: the name of another
/// company's extension would show which apps are installed.
struct ShareTargets {
    /// Our word for each activity type of the system.
    let known: [String: String]

    /// Nil when the sheet was closed without a choice.
    func name(for type: String?) -> String? {
        type.map { known[$0] ?? "other" }
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import UIKit

extension ShareTargets {
    static let system: ShareTargets = {
        var known: [UIActivity.ActivityType: String] = [
            .message: "messages",
            .mail: "mail",
            .copyToPasteboard: "copy",
            .airDrop: "airdrop",
            .saveToCameraRoll: "save",
        ]
        if #available(iOS 16.0, *) { known[.collaborationCopyLink] = "copy" }
        return ShareTargets(known: Dictionary(uniqueKeysWithValues: known.map { ($0.key.rawValue, $0.value) }))
    }()
}
#endif
