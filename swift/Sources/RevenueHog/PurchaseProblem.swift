import Foundation
#if canImport(StoreKit)
import StoreKit
#endif

/// How a purchase went wrong, in the words of docs/automatic-events.md.
enum PurchaseProblem: Equatable {
    case cancelled
    /// `network`, `not_allowed`, `product_unavailable`, `offer`,
    /// `store_problem`, `app_setup` or `unknown`. `already_owned` exists on
    /// Android only: the App Store has no such error.
    case failed(reason: String)

    /// Looks through the errors of StoreKit 1, StoreKit 2 and the network, and
    /// through the ones another SDK wrapped around them.
    init(_ error: Error?) {
        var next = error.map { $0 as NSError }
        // An error can name itself as its cause.
        for _ in 0..<5 {
            guard let error = next else { break }
            if let problem = Self.read(error) {
                self = problem
                return
            }
            next = error.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        self = .failed(reason: "unknown")
    }

    /// Nil when this error says nothing by itself.
    private static func read(_ error: NSError) -> PurchaseProblem? {
        // A request that was cancelled is nobody's decision about buying.
        if error.domain == NSURLErrorDomain, error.code != NSURLErrorCancelled { return .failed(reason: "network") }
        #if canImport(StoreKit)
        if error.domain == SKErrorDomain { return older(code: error.code) }
        switch error as Error {
        case StoreKitError.userCancelled: return .cancelled
        case StoreKitError.networkError: return .failed(reason: "network")
        case StoreKitError.notAvailableInStorefront: return .failed(reason: "product_unavailable")
        case StoreKitError.systemError(let cause):
            // The store's own trouble, unless the cause knows better.
            let problem = PurchaseProblem(cause)
            return problem == .failed(reason: "unknown") ? .failed(reason: "store_problem") : problem
        case let error as Product.PurchaseError: return newer(error)
        default: break
        }
        if #available(iOS 15.4, macOS 12.3, tvOS 15.4, watchOS 8.5, *),
           case StoreKitError.notEntitled = error as Error {
            return .failed(reason: "app_setup")
        }
        #endif
        return nil
    }

    #if canImport(StoreKit)
    private static func newer(_ error: Product.PurchaseError) -> PurchaseProblem? {
        switch error {
        case .productUnavailable: return .failed(reason: "product_unavailable")
        case .purchaseNotAllowed: return .failed(reason: "not_allowed")
        case .ineligibleForOffer, .invalidOfferIdentifier, .invalidOfferPrice, .invalidOfferSignature,
             .missingOfferParameters:
            return .failed(reason: "offer")
        case .invalidQuantity: return .failed(reason: "app_setup")
        default: return nil
        }
    }

    /// StoreKit 1. By number, because newer codes have no name in an older
    /// Xcode.
    private static func older(code: Int) -> PurchaseProblem? {
        switch code {
        case 2: return .cancelled
        // Not allowed to buy, or the person has yet to agree to something.
        case 1, 4, 6, 8, 9: return .failed(reason: "not_allowed")
        // An invalid product ID, or a missing entitlement.
        case 3, 10: return .failed(reason: "app_setup")
        case 5: return .failed(reason: "product_unavailable")
        case 7: return .failed(reason: "network")
        case 11...14, 18: return .failed(reason: "offer")
        // 0 stands for anything. The cause may know more.
        default: return nil
        }
    }
    #endif
}
