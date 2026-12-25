import Foundation
import StoreKit
import UIKit
import UserNotifications

/// Device and app context for the daily open ping, read for the
/// `getDeviceContext` method of the `RevenueHogAttest` module. Mirrors the
/// Swift SDK (swift/Sources/RevenueHog/SDKContext.swift). Nothing here is an
/// identifier. Every field is best-effort and left out when unknown.
@objc(RevenueHogContextImpl)
public final class RevenueHogContextImpl: NSObject {
    /// Calls `completion` once, on an arbitrary queue, with string values only.
    @objc public static func read(completion: @escaping ([String: String]) -> Void) {
        Task {
            var out: [String: String] = [:]
            func put(_ key: String, _ value: String?) {
                if let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
                    out[key] = value
                }
            }
            put("buildNumber", Bundle.main.infoDictionary?["CFBundleVersion"] as? String)
            put("appLanguage", Bundle.main.preferredLocalizations.first)
            put("deviceClass", await MainActor.run { deviceClass() })
            put("pushPermission", await pushPermission())
            put("storefront", await storefront())
            put("installSource", installSource(environment: await storeEnvironment()))
            completion(out)
        }
    }

    /// Whether this is the ID of an anonymous Firebase account. Nil when
    /// Firebase does not know it.
    @objc public static func isGuestAccount(_ userId: String) -> NSNumber? {
        GuestAccounts.isGuest(userId).map { NSNumber(value: $0) }
    }

    @MainActor static func deviceClass() -> String? {
        let info = ProcessInfo.processInfo
        if info.isMacCatalystApp { return "mac" }
        if #available(iOS 14.0, *), info.isiOSAppOnMac { return "mac" }
        switch UIDevice.current.userInterfaceIdiom {
        case .phone: return "phone"
        case .pad: return "tablet"
        case .mac: return "mac"
        case .tv: return "tv"
        default:
            if #available(iOS 17.0, *), UIDevice.current.userInterfaceIdiom == .vision {
                return "vision"
            }
            return nil
        }
    }

    /// Reads the authorization without ever prompting.
    static func pushPermission() async -> String? {
        let status: Int = await withCheckedContinuation { continuation in
            UNUserNotificationCenter.current().getNotificationSettings { settings in
                continuation.resume(returning: settings.authorizationStatus.rawValue)
            }
        }
        switch status {
        case 0: return "notDetermined"
        case 1: return "denied"
        case 2: return "authorized"
        case 3: return "provisional"
        case 4: return "ephemeral"
        default: return nil
        }
    }

    static func storefront() async -> String? {
        if #available(iOS 15.0, *) {
            return await Storefront.current?.countryCode
        }
        return SKPaymentQueue.default().storefront?.countryCode
    }

    static func storeEnvironment() async -> String? {
        guard #available(iOS 16.0, *),
              let result = try? await AppTransaction.shared,
              case .verified(let transaction) = result
        else { return nil }
        return transaction.environment.rawValue
    }

    static func installSource(environment: String?) -> String? {
        switch environment {
        case "Production": return "app_store"
        case "Sandbox": return "testflight"
        case "Xcode": return "xcode"
        default: return nil
        }
    }
}
