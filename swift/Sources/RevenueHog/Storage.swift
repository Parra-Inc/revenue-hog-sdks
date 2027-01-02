import Foundation
#if canImport(Security)
import Security
#endif

/// Tiny key/value seam so tests never touch real UserDefaults or Keychain.
protocol KeyValueStore: Sendable {
    func get(_ key: String) -> String?
    func set(_ value: String?, forKey key: String)

    /// The value under `key`. When there is none, `fresh` becomes it.
    func find(_ key: String, orKeep fresh: String) -> Found

    /// Writes a value that `find` reads. False when that did not work.
    func keep(_ value: String, forKey key: String) -> Bool

    /// Whether no answer for `key` means that there is none.
    func isSure(of key: String) -> Bool
}

/// What a store says about a value that is always there once somebody asked.
enum Found: Equatable {
    case value(String)
    /// Nobody has unlocked the device since it started, and until then nothing
    /// can be read.
    case locked
    /// It cannot be read or kept, for some other reason.
    case unreadable
}

extension KeyValueStore {
    func find(_ key: String, orKeep fresh: String) -> Found {
        if let value = get(key) { return .value(value) }
        set(fresh, forKey: key)
        return get(key).map(Found.value) ?? .unreadable
    }

    func keep(_ value: String, forKey key: String) -> Bool {
        set(value, forKey: key)
        return get(key) == value
    }

    func isSure(of key: String) -> Bool { true }
}

final class DefaultsStore: KeyValueStore, @unchecked Sendable {
    private let defaults: UserDefaults
    private let file: URL?

    /// `file` is where the system keeps them. Tests have another one.
    init(suiteName: String = "dev.revenuehog.sdk", file: URL? = nil) {
        defaults = UserDefaults(suiteName: suiteName) ?? .standard
        self.file = file ?? FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Preferences/\(suiteName).plist")
    }

    /// Before the first unlock the settings look empty, and nothing in their API
    /// says why. Their file does.
    func isSure(of key: String) -> Bool {
        guard get(key) == nil, let file else { return true }
        // Asks for them again, if the device was unlocked since.
        defaults.synchronize()
        guard get(key) == nil else { return true }
        do {
            let saved = try PropertyListSerialization.propertyList(from: Data(contentsOf: file), format: nil)
            return (saved as? [String: Any])?[key] == nil
        } catch {
            return (error as? CocoaError)?.code != .fileReadNoPermission
        }
    }

    func get(_ key: String) -> String? { defaults.string(forKey: key) }

    /// Apps for the Mac that are not in a sandbox have these settings in common.
    static func ownName(_ key: String) -> String {
        #if os(macOS)
        return "\(key).\(Bundle.main.bundleIdentifier ?? ProcessInfo.processInfo.processName)"
        #else
        return key
        #endif
    }

    func set(_ value: String?, forKey key: String) {
        if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
}

#if canImport(Security)
/// Keychain-backed store for the values worth protecting: the device token,
/// the App Attest key id, the install id, and the keys to the messages of the
/// people who use the app. Generic passwords under one
/// service, no access group, `AfterFirstUnlockThisDeviceOnly` and explicitly
/// non-synchronizable: everything here is DEVICE state — App Attest keys are
/// hardware-bound, and a synced or restored installId would clone one
/// experiment assignment across two devices.
final class KeychainStore: KeyValueStore, @unchecked Sendable {
    private let service: String

    init(service: String = "dev.revenuehog.sdk") {
        self.service = service
    }

    func get(_ key: String) -> String? { read(key).value }

    func find(_ key: String, orKeep fresh: String) -> Found {
        var (status, value) = read(key)
        if status == errSecItemNotFound {
            status = add(fresh, forKey: key)
            if status == errSecSuccess { return .value(fresh) }
            // Somebody else was faster.
            if status == errSecDuplicateItem { (status, value) = read(key) }
        }
        if let value { return .value(value) }
        // A build without entitlements has no Keychain at all, for example one
        // for the simulator that nobody signed, or an app for the Mac without a
        // provisioning profile.
        if status == errSecMissingEntitlement {
            return DefaultsStore(suiteName: service).find(DefaultsStore.ownName(key), orKeep: fresh)
        }
        return Self.found(nothingBecauseOf: status)
    }

    /// Why there is no value. Everything in here can be read from the first
    /// unlock on, so on an iPhone "not allowed" means that it is still to come.
    /// A Mac can say the same, and reads its settings all the same.
    static func found(nothingBecauseOf status: OSStatus) -> Found {
        #if !os(macOS) && !targetEnvironment(macCatalyst)
        if status == errSecInteractionNotAllowed { return .locked }
        #endif
        return .unreadable
    }

    private func read(_ key: String) -> (status: OSStatus, value: String?) {
        var query = baseQuery(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return (status, nil) }
        return (status, String(data: data, encoding: .utf8))
    }

    func set(_ value: String?, forKey key: String) {
        guard let value else {
            SecItemDelete(baseQuery(key) as CFDictionary)
            // Where `find` keeps it when there is no Keychain.
            DefaultsStore(suiteName: service).set(nil, forKey: DefaultsStore.ownName(key))
            return
        }
        write(value, forKey: key)
    }

    /// Goes where `find` looks, also when there is no Keychain. `set` does not,
    /// so that no device token ends up in the settings.
    func keep(_ value: String, forKey key: String) -> Bool {
        let status = write(value, forKey: key)
        guard status == errSecMissingEntitlement else { return status == errSecSuccess }
        return DefaultsStore(suiteName: service).keep(value, forKey: DefaultsStore.ownName(key))
    }

    @discardableResult
    private func write(_ value: String, forKey key: String) -> OSStatus {
        let status = add(value, forKey: key)
        guard status == errSecDuplicateItem else { return status }
        return SecItemUpdate(
            baseQuery(key) as CFDictionary,
            [kSecValueData as String: Data(value.utf8)] as CFDictionary
        )
    }

    private func add(_ value: String, forKey key: String) -> OSStatus {
        var new = baseQuery(key)
        new[kSecValueData as String] = Data(value.utf8)
        new[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(new as CFDictionary, nil)
    }

    private func baseQuery(_ key: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecAttrSynchronizable as String: false,
        ]
        #if os(macOS)
        // The Keychain that a Mac takes without this asks the person for a
        // password when another app, or another build of this one, made the item.
        query[kSecUseDataProtectionKeychain as String] = true
        #endif
        return query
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

    /// Everything that `erase` takes. A test holds it against this file.
    static let keys = [
        "rh_anonymous_id", "rh_user_id", "rh_guest", "rh_user_hash", "rh_earlier_ids", "rh_logins", "rh_sent_txns",
        "rh_paywall_cache", "rh_attest_backoff_until", "rh_last_open_day", "rh_churn_shown_at", "rh_churn_handled",
        "rh_event_buffer", "rh_adservices_sent", "rh_automatic_off", "rh_automatic_limits", "rh_link_domains",
        "rh_sessions", "rh_permission_statuses",
    ]
    static let secureKeys = ["rh_device_token", "rh_attest_key_id", "rh_install_id", "rh_message_keys"]
    /// What the app said about automatic events. It is a wish, and says nothing
    /// about who uses the app.
    static let keptKeys = ["rh_automatic_enabled"]

    /// Forgets the install and everybody who used it. The next client starts on
    /// a device that looks new.
    static func erase(store: KeyValueStore, secure: KeyValueStore) {
        for key in secureKeys { secure.set(nil, forKey: key) }
        for key in keys { store.set(nil, forKey: key) }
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
    ///
    /// Nil when the Keychain can neither be read nor keep a new one. An ID made
    /// up for the moment would count the phone as one more install, and no ad
    /// would ever be found behind what was reported with it.
    var installId: String? {
        guard case .value(let id) = install else { return nil }
        return id
    }

    private var install: Found { secure.find("rh_install_id", orKeep: UUID().uuidString) }

    /// The keys to the messages of everybody who wrote on this device. They stay
    /// at `reset()`, each under the ID of its owner. Nil when the Keychain cannot
    /// be read.
    var keyOwners: [KeyOwner]? {
        guard case .value(let text) = secure.find("rh_message_keys", orKeep: "[]") else { return nil }
        return (try? JSONDecoder().decode([KeyOwner].self, from: Data(text.utf8))) ?? []
    }

    /// Returns whether the keys are written down the way `change` left them.
    @discardableResult
    func changeKeyOwners(_ change: (inout [KeyOwner]) -> Void) -> Bool {
        inOneStep {
            guard let before = keyOwners else { return false }
            var owners = before
            change(&owners)
            guard owners != before else { return true }
            guard let data = try? JSONEncoder().encode(owners) else { return false }
            return secure.keep(String(decoding: data, as: UTF8.self), forKey: "rh_message_keys")
        }
    }

    /// False when nobody has unlocked the device since it started. Without a
    /// Keychain the settings decide.
    var isReadable: Bool { install != .locked && settingsAreReadable }

    var settingsAreReadable: Bool { store.isSure(of: "rh_anonymous_id") }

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
