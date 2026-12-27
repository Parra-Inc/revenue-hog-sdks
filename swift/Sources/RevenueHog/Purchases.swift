import Foundation
#if canImport(StoreKit)
import StoreKit
#endif

/// Recognises news that two sources tell: the SDK saw it by itself, and the app
/// reports it too. Each piece of news answers for one echo.
struct EchoMemory<Source: Equatable> {
    /// How far apart the two can be. The payment queue is read when the sheet
    /// comes up, seconds after the app's own call when the network is slow.
    static var sameNews: TimeInterval { 30 }

    private var news: [(name: String, about: String?, source: Source, at: Date)] = []

    /// Whether the other source has already told this. `about` is the product
    /// or the provider, and nil fits every one.
    mutating func isEcho(_ name: String, about: String?, from source: Source, at: Date) -> Bool {
        echo(of: name, about: about, from: source, at: at) != nil
    }

    /// What the other source has already told, if it did.
    mutating func echo(
        of name: String, about: String?, from source: Source, at: Date
    ) -> (about: String?, at: Date)? {
        news.removeAll { abs(at.timeIntervalSince($0.at)) > Self.sameNews }
        let told = news.indices.filter { news[$0].name == name && news[$0].source != source }
        // The very same one first, and else one that may be the same.
        let twin = told.first { news[$0].about == about }
            ?? told.first { news[$0].about == nil || about == nil }
        guard let twin else {
            news.append((name, about, source, at))
            return nil
        }
        let one = news.remove(at: twin)
        return (one.about, one.at)
    }
}

/// What the client remembers about purchases while it runs.
struct PurchaseMemory {
    /// Who told about a purchase: the payment queue of StoreKit 1, or a call
    /// in the app.
    enum Source { case paymentQueue, app }

    /// A purchase that takes longer has been given up.
    static let startCounts: TimeInterval = 30 * 60

    private var started: (product: String, at: Date)?
    private var echoes = EchoMemory<Source>()

    mutating func noteStart(of product: String?, at: Date) {
        started = product.map { ($0, at) }
    }

    /// The product of the last start, for a call that names none.
    func lastProduct(at: Date) -> String? {
        // Either way around, because the clock may have been set back.
        guard let started, abs(at.timeIntervalSince(started.at)) <= Self.startCounts else { return nil }
        return started.product
    }

    /// An app that reports a StoreKit 1 purchase itself would otherwise count
    /// it twice.
    mutating func isEcho(_ name: String, product: String?, from source: Source, at: Date) -> Bool {
        echoes.isEcho(name, about: product, from: source, at: at)
    }
}

extension HogClient {
    // MARK: - Purchases

    func purchaseStarted(_ product: String?, at: Date, from source: PurchaseMemory.Source) {
        guard gate.allowsPurchases else { return }
        let product = ContextMappers.nonEmpty(product)
        purchases.noteStart(of: product, at: at)
        recordPurchase("rh_purchase_started", product: product, at: at, from: source)
    }

    /// A purchase that did not happen: the person closed the sheet, or it
    /// failed.
    func purchaseEnded(_ problem: PurchaseProblem, product: String?, at: Date, from source: PurchaseMemory.Source) {
        guard gate.allowsPurchases else { return }
        let product = ContextMappers.nonEmpty(product) ?? purchases.lastProduct(at: at)
        switch problem {
        case .cancelled:
            recordPurchase("rh_purchase_cancelled", product: product, at: at, from: source)
        case .failed(let reason):
            recordPurchase("rh_purchase_failed", product: product, ["reason": .string(reason)], at: at, from: source)
        }
    }

    #if canImport(StoreKit)
    func noteQueue(_ finding: PaymentQueueWatch.Finding, at: Date) {
        switch finding {
        case .started(let product):
            purchaseStarted(product, at: at, from: .paymentQueue)
        case .ended(let problem, let product):
            purchaseEnded(problem, product: product, at: at, from: .paymentQueue)
        }
    }
    #endif

    private func recordPurchase(
        _ name: String, product: String?, _ properties: [String: PropertyValue] = [:],
        at: Date, from source: PurchaseMemory.Source
    ) {
        guard !purchases.isEcho(name, product: product, from: source, at: at) else {
            log.debug("\(name) already recorded")
            return
        }
        var properties = properties
        properties["product"] = product.map { .string($0) }
        recordAutomatic(name, properties, at: at)
    }
}

/// Runs a purchase or a restore and tells the client how it went. What `work`
/// returns or throws is passed on untouched, with or without a client.
enum PurchaseHelper {
    #if canImport(StoreKit)
    @MainActor
    static func purchase(
        _ product: String, client: HogClient?,
        _ work: @MainActor () async throws -> Product.PurchaseResult
    ) async throws -> Product.PurchaseResult {
        let start = Date()
        client?.mailbox.post { await client?.purchaseStarted(product, at: start, from: .app) }
        do {
            let result = try await work()
            // A finished purchase is never recorded, the server hears of it
            // from the App Store. One that waits for approval did not fail.
            switch result {
            case .userCancelled: ended(.cancelled, product, client)
            case .success(let verification): StorePurchase(verification).map { bought($0, client) }
            default: break
            }
            return result
        } catch {
            // The app gave up waiting. How the purchase went is not known.
            if !(error is CancellationError) { ended(PurchaseProblem(error), product, client) }
            throw error
        }
    }
    #endif

    static func restore(client: HogClient?, _ work: () async throws -> Void) async throws {
        do {
            try await work()
            restored(true, client)
        } catch {
            restored(false, client)
            throw error
        }
    }

    /// Nobody else tells the SDK of a consumable that the app finishes at once.
    static func bought(_ purchase: StorePurchase, _ client: HogClient?) {
        guard let client, client.options.enableAutoAttribution else { return }
        client.mailbox.post { await client.report(purchase) }
    }

    static func ended(_ problem: PurchaseProblem, _ product: String?, _ client: HogClient?) {
        let at = Date()
        client?.mailbox.post { await client?.purchaseEnded(problem, product: product, at: at, from: .app) }
    }

    static func restored(_ ok: Bool, _ client: HogClient?) {
        let at = Date()
        client?.mailbox.post { await client?.recordAutomatic("rh_restore_finished", ["ok": .bool(ok)], at: at) }
    }
}

extension RevenueHog {
    // MARK: - Purchases

    #if canImport(StoreKit)
    #if !os(visionOS)
    /// Buys `product`, in place of `product.purchase()`, and reports the
    /// purchase at once, a consumable too. On iPhone and iPad it also records
    /// that the purchase was started, and whether it was cancelled or failed,
    /// which StoreKit 2 tells nobody else.
    ///
    /// The result is the one of StoreKit and errors are passed on unchanged.
    /// It always buys, whether the SDK is on or off. Finish the transaction as
    /// you would without this helper.
    @MainActor
    public static func purchase(
        _ product: Product, options: Set<Product.PurchaseOption> = []
    ) async throws -> Product.PurchaseResult {
        try await purchase(product) { try await product.purchase(options: options) }
    }
    #endif

    /// The same for any other way to buy `product`:
    ///
    /// ```swift
    /// let result = try await RevenueHog.purchase(product) {
    ///     try await product.purchase(confirmIn: scene)
    /// }
    /// ```
    @MainActor
    public static func purchase(
        _ product: Product, _ buy: @MainActor () async throws -> Product.PurchaseResult
    ) async throws -> Product.PurchaseResult {
        try await PurchaseHelper.purchase(product.id, client: clientOrWarning(), buy)
    }

    /// Restores purchases, in place of `AppStore.sync()`, and records whether
    /// it worked. An error is passed on unchanged, also when the person did
    /// not sign in.
    public static func restorePurchases() async throws {
        try await PurchaseHelper.restore(client: clientOrWarning()) { try await AppStore.sync() }
    }
    #endif

    /// Records that a purchase is about to start. Only for purchases that
    /// neither `purchase(_:)` nor StoreKit 1 makes, for example ones another
    /// SDK makes. A finished purchase needs no call.
    public static func purchaseStarted(_ productId: String? = nil) {
        let at = Date()
        inOrder { await $0.purchaseStarted(productId, at: at, from: .app) }
    }

    /// Records that the person closed the purchase sheet. Without a product it
    /// means the last one that was started, in the past 30 minutes.
    public static func purchaseCancelled(_ productId: String? = nil) {
        let at = Date()
        inOrder { await $0.purchaseEnded(.cancelled, product: productId, at: at, from: .app) }
    }

    /// Records that a purchase failed. The error is only used to pick one of a
    /// few reasons, and is not sent. When it says that the person cancelled,
    /// a cancelled purchase is recorded.
    public static func purchaseFailed(_ productId: String? = nil, error: Error? = nil) {
        let at = Date()
        let problem = PurchaseProblem(error)
        inOrder { await $0.purchaseEnded(problem, product: productId, at: at, from: .app) }
    }

    /// Records that restoring purchases is over. Only for a restore that
    /// `restorePurchases()` does not make.
    public static func restoreFinished(ok: Bool) {
        let at = Date()
        inOrder { await $0.recordAutomatic("rh_restore_finished", ["ok": .bool(ok)], at: at) }
    }

    /// Records that someone opens the page to manage their subscriptions. Call
    /// it before `manageSubscriptionsSheet`, which the SDK cannot see. Links
    /// to the page are recorded without it.
    public static func manageSubscriptionOpened() {
        let at = Date()
        inOrder { await $0.recordAutomatic("rh_manage_subscription_opened", at: at) }
    }
}
