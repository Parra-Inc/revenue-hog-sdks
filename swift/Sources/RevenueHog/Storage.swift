import Foundation
#if canImport(Security)
import Security
#endif

/// Tiny key/value seam so tests never touch real UserDefaults or Keychain.
protocol KeyValueStore: Sendable {
    func get(_ key: String) -> String?
    func set(_ value: String?, forKey key: String)
}

final class DefaultsStore: KeyValueStore, @unchecked Sendable {
    private let defaults: UserDefaults

    init(suiteName: String = "dev.revenuehog.sdk") {
        defaults = UserDefaults(suiteName: suiteName) ?? .standard
    }

    func get(_ key: String) -> String? { defaults.string(forKey: key) }

    func set(_ value: String?, forKey key: String) {
        if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
}

#if canImport(Security)
/// Keychain-backed store for the values worth protecting: the device token,
/// the App Attest key id, and the install id. Generic passwords under one
/// service, no access group, `AfterFirstUnlockThisDeviceOnly` and explicitly
/// non-synchronizable: everything here is DEVICE state — App Attest keys are
/// hardware-bound, and a synced or restored installId would clone one
/// experiment assignment across two devices.
final class KeychainStore: KeyValueStore, @unchecked Sendable {
    private let service: String

    init(service: String = "dev.revenuehog.sdk") {
        self.service = service
    }

    func get(_ key: String) -> String? {
        var query = baseQuery(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data
        else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func set(_ value: String?, forKey key: String) {
        guard let value else {
            SecItemDelete(baseQuery(key) as CFDictionary)
            return
        }
        let data = Data(value.utf8)
        var add = baseQuery(key)
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        if SecItemAdd(add as CFDictionary, nil) == errSecDuplicateItem {
            SecItemUpdate(
                baseQuery(key) as CFDictionary,
                [kSecValueData as String: data] as CFDictionary
            )
        }
    }

    private func baseQuery(_ key: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecAttrSynchronizable as String: false,
        ]
    }
}
#else
/// Platforms without Security.framework never attest anyway; fall back to
/// defaults storage so the package still compiles.
final class KeychainStore: KeyValueStore, @unchecked Sendable {
    private let fallback = DefaultsStore()

    init(service: String = "dev.revenuehog.sdk") {}

    func get(_ key: String) -> String? { fallback.get(key) }
    func set(_ value: String?, forKey key: String) { fallback.set(value, forKey: key) }
}
#endif

/// Typed accessors over the two stores. Identity state (anonymous id,
/// sent-transaction map) lives in defaults; enrollment credentials (device
/// token, App Attest key id) live in the Keychain.
struct Storage: Sendable {
    private let store: KeyValueStore
    private let secure: KeyValueStore

    init(store: KeyValueStore, secure: KeyValueStore) {
        self.store = store
        self.secure = secure
    }

    var anonymousId: String {
        if let existing = store.get("rh_anonymous_id") { return existing }
        let fresh = "$anon_" + UUID().uuidString.lowercased()
        store.set(fresh, forKey: "rh_anonymous_id")
        return fresh
    }

    var userId: String? {
        get { store.get("rh_user_id") }
        nonmutating set { store.set(newValue, forKey: "rh_user_id") }
    }

    /// Whether the current user is a guest. Nil when nobody said it.
    var guest: Guest? {
        get { store.get("rh_guest").flatMap(Guest.init) }
        nonmutating set { store.set(newValue?.rawValue, forKey: "rh_guest") }
    }

    /// What the app's server signed the current user's ID with, for identity
    /// verification.
    var userHash: String? {
        get { store.get("rh_user_hash") }
        nonmutating set { store.set(newValue, forKey: "rh_user_hash") }
    }

    /// The IDs that the current user had on this device before. The app may go
    /// on reporting them.
    var earlierIds: [String] {
        get { decoded("rh_earlier_ids") ?? [] }
        nonmutating set { encode(newValue.isEmpty ? nil : Array(newValue.suffix(20)), forKey: "rh_earlier_ids") }
    }

    /// Logins that neither the server nor the request queue has yet, the oldest
    /// first.
    var logins: [Login] {
        get { decoded("rh_logins") ?? [] }
        nonmutating set { encode(newValue.isEmpty ? nil : Array(newValue.suffix(100)), forKey: "rh_logins") }
    }

    /// originalTransactionId → appUserId it was last sent as.
    var sentTransactions: [String: String] {
        get {
            guard let raw = store.get("rh_sent_txns")?.data(using: .utf8),
                  let map = try? JSONDecoder().decode([String: String].self, from: raw)
            else { return [:] }
            return map
        }
        nonmutating set {
            let data = try? JSONEncoder().encode(newValue)
            store.set(data.flatMap { String(data: $0, encoding: .utf8) }, forKey: "rh_sent_txns")
        }
    }

    /// Server-minted `dt_…` credential from App Attest enrollment.
    var deviceToken: String? {
        get { secure.get("rh_device_token") }
        nonmutating set { secure.set(newValue, forKey: "rh_device_token") }
    }

    /// App Attest key id, persisted so retries reuse the same key.
    var attestKeyId: String? {
        get { secure.get("rh_attest_key_id") }
        nonmutating set { secure.set(newValue, forKey: "rh_attest_key_id") }
    }

    /// One UUID per install, minted lazily and kept in the Keychain so it
    /// survives reinstalls. Paywall experiments stick to it, and the server
    /// finds the Apple Ads install of a user and of a purchase by it. It names
    /// a device, not a person, and survives `reset()`.
    /// The Keychain items are non-synchronizable and device-only (see
    /// KeychainStore): an iCloud-synced installId would clone one
    /// assignment across a person's devices.
    var installId: String {
        if let existing = secure.get("rh_install_id") { return existing }
        let fresh = UUID().uuidString
        secure.set(fresh, forKey: "rh_install_id")
        return fresh
    }

    /// Per-entitlement paywall answers (see CachedPaywall in Paywall.swift).
    /// Lives in defaults, not the Keychain: it is a config cache, and a
    /// reinstall SHOULD refetch.
    var paywallCache: [String: CachedPaywall] {
        get {
            guard let raw = store.get("rh_paywall_cache")?.data(using: .utf8),
                  let map = try? JSONDecoder().decode([String: CachedPaywall].self, from: raw)
            else { return [:] }
            return map
        }
        nonmutating set {
            if newValue.isEmpty {
                store.set(nil, forKey: "rh_paywall_cache")
                return
            }
            let data = try? JSONEncoder().encode(newValue)
            store.set(data.flatMap { String(data: $0, encoding: .utf8) }, forKey: "rh_paywall_cache")
        }
    }

    /// Enrollment is not retried before this instant (set after the server
    /// says the app is not connected to any org yet).
    var attestBackoffUntil: Date? {
        get {
            store.get("rh_attest_backoff_until")
                .flatMap(Double.init)
                .map(Date.init(timeIntervalSince1970:))
        }
        nonmutating set {
            store.set(
                newValue.map { String($0.timeIntervalSince1970) },
                forKey: "rh_attest_backoff_until"
            )
        }
    }

    /// UTC day ("yyyy-MM-dd") of the last delivered open ping, so the SDK
    /// sends at most one per device per day.
    var lastOpenDay: String? {
        get { store.get("rh_last_open_day") }
        nonmutating set { store.set(newValue, forKey: "rh_last_open_day") }
    }

    /// When the churn survey last appeared on this device. Drives the local
    /// frequency cap (the server cap only knows about answered surveys).
    var churnSurveyShownAt: Date? {
        get { store.get("rh_churn_shown_at").flatMap(Double.init).map(Date.init(timeIntervalSince1970:)) }
        nonmutating set {
            store.set(newValue.map { String($0.timeIntervalSince1970) }, forKey: "rh_churn_shown_at")
        }
    }

    /// Original transaction ids whose auto-renew-off state already triggered
    /// the survey. An id leaves the set when auto-renew comes back on, so
    /// the next time it turns off counts as new.
    var churnSurveyHandled: Set<String> {
        get {
            guard let raw = store.get("rh_churn_handled")?.data(using: .utf8),
                  let ids = try? JSONDecoder().decode([String].self, from: raw)
            else { return [] }
            return Set(ids)
        }
        nonmutating set {
            let data = try? JSONEncoder().encode(newValue.sorted())
            store.set(data.flatMap { String(data: $0, encoding: .utf8) }, forKey: "rh_churn_handled")
        }
    }

    /// Events that were recorded and have neither been delivered nor handed to
    /// the request queue. Persisted so a crash or kill before the next batch
    /// never loses them.
    var eventBuffer: [BufferedEvent] {
        get {
            guard let raw = store.get("rh_event_buffer")?.data(using: .utf8),
                  let events = try? JSONDecoder().decode([BufferedEvent].self, from: raw)
            else { return [] }
            return events
        }
        nonmutating set {
            if newValue.isEmpty {
                store.set(nil, forKey: "rh_event_buffer")
                return
            }
            let data = try? JSONEncoder().encode(newValue)
            store.set(data.flatMap { String(data: $0, encoding: .utf8) }, forKey: "rh_event_buffer")
        }
    }

    /// Set once the server has answered the AdServices request for this
    /// install (delivered, or permanently rejected), so it is sent at most
    /// once per install. Survives `reset()`:
    /// the install, not the user, is what an ad campaign produced.
    var adServicesSent: Bool {
        get { store.get("rh_adservices_sent") == "1" }
        nonmutating set { store.set(newValue ? "1" : nil, forKey: "rh_adservices_sent") }
    }

    /// `RevenueHog.setAutomaticEventsEnabled(_:)`, on until it says otherwise.
    var automaticEventsEnabled: Bool {
        get { store.get("rh_automatic_enabled") != "0" }
        nonmutating set { store.set(newValue ? nil : "0", forKey: "rh_automatic_enabled") }
    }

    /// The names the server switched off, as it last sent them.
    var automaticOff: [String] {
        get { decoded("rh_automatic_off") ?? [] }
        nonmutating set { encode(newValue.isEmpty ? nil : newValue, forKey: "rh_automatic_off") }
    }

    /// How often each automatic event was recorded today.
    var automaticLimits: AutomaticLimits {
        get { decoded("rh_automatic_limits") ?? AutomaticLimits() }
        nonmutating set { encode(newValue, forKey: "rh_automatic_limits") }
    }

    /// The app's own link domains. Belongs to the app and not to a user, so it
    /// stays at `reset()`.
    var linkDomains: LinkDomains? {
        get { decoded("rh_link_domains") }
        nonmutating set { encode(newValue, forKey: "rh_link_domains") }
    }

    /// Session totals the server may not have yet.
    var sessionRecords: [SessionRecord] {
        get { (decoded("rh_sessions") ?? []).filter(\.isPlausible) }
        nonmutating set { encode(newValue.isEmpty ? nil : newValue, forKey: "rh_sessions") }
    }

    /// The status of each permission at the last look, empty before the first.
    var permissionStatuses: [String: String] {
        get { decoded("rh_permission_statuses") ?? [:] }
        nonmutating set { encode(newValue.isEmpty ? nil : newValue, forKey: "rh_permission_statuses") }
    }

    /// Reads and writes in one step. After a second `configure()` two clients
    /// share the store for a moment, and neither may undo what the other has
    /// just written.
    func inOneStep<Result>(_ work: () -> Result) -> Result {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        return work()
    }

    private static let lock = NSLock()

    private func decoded<Value: Decodable>(_ key: String) -> Value? {
        guard let raw = store.get(key)?.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(Value.self, from: raw)
    }

    private func encode<Value: Encodable>(_ value: Value?, forKey key: String) {
        let data = value.flatMap { try? JSONEncoder().encode($0) }
        store.set(data.flatMap { String(data: $0, encoding: .utf8) }, forKey: key)
    }

    /// Forgets who the user is. Enrollment credentials are device-scoped,
    /// not user-scoped, so they survive. So does a login that is not sent yet.
    ///
    /// The app can end between any two of these, and nothing of the old user may
    /// be left once their ID is gone, so that one goes last.
    func resetIdentity(keepsPurchases: Bool = false) {
        if !keepsPurchases { store.set(nil, forKey: "rh_sent_txns") }
        paywallCache = [:]
        guest = nil
        userHash = nil
        earlierIds = []
        // With the old one the server would take the next user for the same
        // person.
        store.set("$anon_" + UUID().uuidString.lowercased(), forKey: "rh_anonymous_id")
        userId = nil
    }
}
