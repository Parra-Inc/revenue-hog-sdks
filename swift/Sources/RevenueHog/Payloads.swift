import Foundation

/// A request body about one user.
protocol UserPayload: Encodable, Sendable {
    var appUserId: String { get set }
}

/// Body for `POST /api/sdk/v1/identify`. `anonymousAppUserId` is the
/// pre-login `$anon_` id, sent on the first identify so the server folds that
/// customer (and its opens) into the real user id. `previousAppUserId` is the
/// ID that the same person had before, and the server folds that one in too;
/// `previousReason` says how the SDK knows (`LoginRules.Person`).
struct IdentifyPayload: Codable, Equatable, UserPayload {
    var appUserId: String
    var bundleId: String
    var platform: String
    var osVersion: String?
    var deviceModel: String?
    var locale: String?
    var attributes: [String: String]?
    /// What the app's server signed the ID with, for identity verification.
    var userHash: String? = nil
    var anonymousAppUserId: String? = nil
    var previousAppUserId: String? = nil
    var previousReason: String? = nil
    /// This install (`Storage.installId`), so a purchase finds the Apple Ads
    /// install it came from. Optional: what an older version stored has none.
    var installId: String? = nil
}

/// Body for `POST /api/sdk/v1/open`, the once-a-day open ping that makes
/// everyone who opens the app a user, not only subscribers, and records the
/// day as one they were active on.
struct OpenPayload: Codable, Equatable {
    var appUserId: String
    var bundleId: String
    var platform: String
    var osVersion: String?
    var deviceModel: String?
    var locale: String?
    /// `CFBundleShortVersionString`, so active users can be split by version.
    var appVersion: String? = nil
    /// StoreKit's environment ("Production" | "Sandbox" | "Xcode"), so
    /// TestFlight and debug opens stay out of production user counts.
    /// Omitted when it could not be read.
    var environment: String? = nil
    /// `CFBundleVersion`.
    var buildNumber: String? = nil
    /// The App Store storefront country (StoreKit's alpha-3 code, "USA").
    var storefront: String? = nil
    /// IANA time zone id.
    var timeZone: String? = nil
    /// The app's resolved UI localization.
    var appLanguage: String? = nil
    /// `authorized` | `denied` | `notDetermined` | `provisional` | `ephemeral`.
    var pushPermission: String? = nil
    /// `phone` | `tablet` | `mac` | `tv` | `vision` | `watch`.
    var deviceClass: String? = nil
    /// `app_store` | `testflight` | `xcode`, from the StoreKit environment.
    var installSource: String? = nil
    /// The pre-login id, once there is a user id. The server keeps it with a
    /// user this ping creates, as it does on identify.
    var anonymousAppUserId: String? = nil
    /// See `IdentifyPayload.installId`.
    var installId: String? = nil
}

/// Response from `GET /api/sdk/v1/churn-survey`. Everything is optional so a
/// server change can never crash the host app; an undecodable answer means
/// "no survey".
struct ChurnSurveyResponsePayload: Decodable {
    struct WireOption: Decodable {
        var key: String
        var title: String
    }

    struct WireOther: Decodable {
        var enabled: Bool?
        var placeholder: String?
    }

    struct WireTrigger: Decodable {
        var onAutoRenewOff: Bool?
        var maxPerUserDays: Int?
    }

    struct WireSurvey: Decodable {
        var version: Int?
        var title: String?
        var options: [WireOption]?
        var other: WireOther?
        var randomize: Bool?
        var allowAdditionalInfo: Bool?
        var trigger: WireTrigger?
        var sampleRate: Double?
    }

    var survey: WireSurvey?
    var show: Bool?
    var reason: String?
}

/// Body for `POST /api/sdk/v1/churn-survey/response`. Exactly one of
/// `optionKey`, `otherText` or `skipped`. `shownOrder` is the order the
/// options were really rendered in, "other" last.
struct ChurnAnswerPayload: Codable, Equatable, UserPayload {
    var bundleId: String
    var platform: String
    var appUserId: String
    var responseId: String
    var optionKey: String?
    var otherText: String?
    /// Optional text that goes with any answer; only when the survey allows it.
    var additionalInfo: String?
    var skipped: Bool?
    var surveyVersion: Int
    var shownOrder: [String]
    var productId: String?
    var store: String?
    var environment: String?
    var occurredAt: String
}

/// Body for `POST /api/sdk/v1/attribute`. `jws` is the StoreKit 2 signed
/// transaction (`VerificationResult.jwsRepresentation`); the server
/// verifies it independently of device auth.
struct AttributePayload: Codable, Equatable, UserPayload {
    var appUserId: String
    var bundleId: String
    var originalTransactionId: String
    var productId: String?
    var jws: String?
    /// See `IdentifyPayload.installId`.
    var installId: String? = nil
}

/// Body for `POST /api/sdk/v1/paywall`. `environment` is StoreKit's
/// AppTransaction environment (omitted until resolved; the server reads an
/// absent value as Production). `forceVariant` is the QA preview path,
/// honored server-side only for non-Production environments. `platform`
/// tells the server which store's app the bundle id belongs to.
struct PaywallRequestPayload: Codable, Equatable {
    var appUserId: String
    var bundleId: String
    var entitlement: String
    var environment: String?
    var forceVariant: String?
    var installId: String
    var platform: String
}

/// Response from `POST /api/sdk/v1/paywall`. Everything is optional so a
/// future field change can never make the money path throw; an empty or
/// undecodable answer resolves to the compiled-in fallback.
struct PaywallResponsePayload: Decodable {
    struct WireSku: Decodable {
        var productId: String
        var kind: String
    }

    var entitlement: String?
    var skus: [WireSku]?
    var experimentId: String?
    var variantKey: String?
    var forced: Bool?
    var ttlSeconds: Int?
}

/// Body for `POST /api/sdk/v1/paywall/impression`.
struct PaywallImpressionPayload: Codable, Equatable {
    var bundleId: String
    var experimentId: String
    var installId: String
    var platform: String
    var renderedSkus: [String]
}

/// Body for `POST /api/sdk/v1/attest`.
struct AttestPayload: Codable, Equatable {
    var keyId: String
    var attestation: String
    var challenge: String
    var bundleId: String
}

/// Response from `POST /api/sdk/v1/attest/challenge`.
struct AttestChallengeResponse: Decodable {
    var challenge: String
}

/// Response from `POST /api/sdk/v1/attest`.
struct AttestResponse: Decodable {
    var deviceToken: String
}

/// A request that couldn't be delivered yet, persisted to disk and
/// replayed by `HogClient.flush()`. Identify and attribute are idempotent, and
/// the server ignores an event whose id it knows, so their replays are safe.
/// Feedback replayed after its response was lost is stored twice, since the
/// server keeps no id for it.
struct PendingRequest: Codable, Equatable {
    var path: String
    var body: Data
    /// The mark of the access key it goes out with (`AccessKey.mark`). The key
    /// itself stays in the Keychain.
    var access: String?

    var isEventBatch: Bool { path == HogClient.eventsPath }
    var isLinkTap: Bool { path == HogClient.linkTapPath }

    /// What a full queue gives up first (see `DiskQueue.append`), and what may
    /// not be sent any more once automatic events are switched off.
    var isOnlyEvents: Bool { isEventBatch || isLinkTap }

    /// A login makes one user of two. The current user reported again, or their
    /// attributes, are none.
    var isLogin: Bool {
        path == HogClient.identifyPath
            && (try? JSONDecoder().decode(IdentifyPayload.self, from: body))?.anonymousAppUserId != nil
    }
}

enum Payloads {
    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }()
}
