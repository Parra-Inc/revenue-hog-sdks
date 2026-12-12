import CryptoKit
import DeviceCheck
import Foundation

/// The App Attest calls behind the `RevenueHogAttest` module. Kept free of
/// React so it compiles on its own; `DCError` codes are mapped to stable
/// strings so the TypeScript state machine reacts as the Swift SDK does.
@objc(RevenueHogAttestImpl)
public final class RevenueHogAttestImpl: NSObject {
    /// Called once with `(value, nil, nil)` or `(nil, code, message)`.
    public typealias Completion = (String?, String?, String?) -> Void

    @objc public static var isSimulator: Bool {
        #if targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }

    @objc public static var isSupported: Bool {
        if #available(iOS 14.0, *) {
            return DCAppAttestService.shared.isSupported
        }
        return false
    }

    @objc public static func generateKey(completion: @escaping Completion) {
        guard #available(iOS 14.0, *) else {
            completion(nil, "unsupported", "App Attest needs iOS 14.")
            return
        }
        DCAppAttestService.shared.generateKey { keyId, error in
            if let keyId = keyId {
                completion(keyId, nil, nil)
            } else {
                fail(error, completion)
            }
        }
    }

    /// `challenge` is the server's base64url string. App Attest signs over
    /// the SHA-256 of its bytes; the attestation object comes back as
    /// standard base64.
    @objc public static func attestKey(
        _ keyId: String, challenge: String, completion: @escaping Completion
    ) {
        guard #available(iOS 14.0, *) else {
            completion(nil, "unsupported", "App Attest needs iOS 14.")
            return
        }
        guard let bytes = decodeBase64URL(challenge) else {
            completion(nil, "failed", "The challenge is not base64url.")
            return
        }
        let clientDataHash = Data(SHA256.hash(data: bytes))
        DCAppAttestService.shared.attestKey(keyId, clientDataHash: clientDataHash) { attestation, error in
            if let attestation = attestation {
                completion(attestation.base64EncodedString(), nil, nil)
            } else {
                fail(error, completion)
            }
        }
    }

    /// RFC 4648 section 5, with or without padding.
    static func decodeBase64URL(_ string: String) -> Data? {
        var base64 = string
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while base64.count % 4 != 0 { base64 += "=" }
        return Data(base64Encoded: base64)
    }

    private static func fail(_ error: Error?, _ completion: Completion) {
        let code: String
        switch (error as? DCError)?.code {
        // Apple's attestation service is temporarily down. Retry, same key.
        case .serverUnavailable: code = "server_unavailable"
        // The key was rejected. Discard it and generate a fresh one, once.
        case .invalidKey: code = "invalid_key"
        default: code = "failed"
        }
        completion(nil, code, error?.localizedDescription ?? "App Attest failed.")
    }
}
