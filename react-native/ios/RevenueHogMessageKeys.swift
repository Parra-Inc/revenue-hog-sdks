import Foundation
import Security

/// Where the keys to the messages of a person live. What they say, and whose they
/// are, is the business of JavaScript (src/messageStore.ts). Not in a file, because
/// whoever has such a key can read what its owner wrote.
@objc(RevenueHogMessageKeys)
public final class RevenueHogMessageKeys: NSObject {
    private static let item: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword,
        kSecAttrService: "dev.revenuehog.react-native",
        kSecAttrAccount: "message-keys",
        // Another device could do nothing with them: its people have keys of their own.
        kSecAttrSynchronizable: false,
    ]

    /// Empty when there are none. Throws when nobody can say now, as before the first
    /// unlock.
    @objc public static func read() throws -> String {
        var found: CFTypeRef?
        let query = item.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { $1 }
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecItemNotFound { return "" }
        try check(status)
        return (found as? Data).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }

    /// Replaces them. An empty text removes them.
    @objc(keep:error:) public static func keep(_ text: String) throws {
        if text.isEmpty {
            let status = SecItemDelete(item as CFDictionary)
            return status == errSecItemNotFound ? () : try check(status)
        }
        // Also while the phone is locked again, and never in the backup of another one.
        let value: [CFString: Any] = [
            kSecValueData: Data(text.utf8),
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(item as CFDictionary, value as CFDictionary)
        guard status == errSecItemNotFound else { return try check(status) }
        try check(SecItemAdd(item.merging(value) { $1 } as CFDictionary, nil))
    }

    /// 32 random bytes as base64url without padding, which are 43 characters.
    @objc public static func randomKey() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        try check(SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes))
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func check(_ status: OSStatus) throws {
        guard status != errSecSuccess else { return }
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
}
