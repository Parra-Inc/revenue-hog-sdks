import Foundation
#if canImport(StoreKit)
import StoreKit
#endif

/// A verified transaction of StoreKit 2, with what the server hears of it.
struct StorePurchase: Equatable, Sendable {
    /// The transaction's own. A renewal, or a second purchase of the same
    /// subscription, has another one.
    var id: UInt64
    var originalId: String
    var productId: String
    /// Signed by Apple, so the server can verify the transaction by itself.
    var jws: String
}

extension StorePurchase {
    /// What the person has: the latest transaction of everything that is theirs
    /// now, and whatever the app has not finished yet. Consumables are only in
    /// the second list. Reading takes nothing away from anybody.
    @Sendable static func all() async -> [StorePurchase] {
        var purchases: [StorePurchase] = []
        #if canImport(StoreKit)
        for await result in Transaction.currentEntitlements { purchases += [StorePurchase(result)].compactMap { $0 } }
        for await result in Transaction.unfinished { purchases += [StorePurchase(result)].compactMap { $0 } }
        #endif
        return purchases
    }

    #if canImport(StoreKit)
    /// Nil when StoreKit could not verify it.
    init?(_ result: VerificationResult<Transaction>) {
        guard case .verified(let transaction) = result else { return nil }
        self.init(
            id: transaction.id,
            originalId: String(transaction.originalID),
            productId: transaction.productID,
            jws: result.jwsRepresentation
        )
    }
    #endif
}

#if canImport(StoreKit)
/// Reports every verified transaction of StoreKit 2. `Transaction.updates`
/// brings what happens outside of the app or comes late: a renewal, an offer
/// code, a purchase that somebody had to approve or finish elsewhere. What the
/// app buys with `product.purchase()` is never in there, because the caller gets
/// it. For that the SDK looks at what the person has, once here and again when
/// the app becomes active (see `Lifecycle`).
enum TransactionObserver {
    static func start(client: HogClient) -> Task<Void, Never> {
        Task.detached(priority: .utility) {
            // Beside the look and not after it, so nothing that arrives
            // meanwhile is missed.
            async let look: Void = client.lookForPurchases()
            for await result in Transaction.updates {
                guard let purchase = StorePurchase(result) else { continue }
                await client.waitForFirstUnlock()
                await client.reportIfThereIsRoom(purchase)
            }
            await look
        }
    }
}
#endif

extension HogClient {
    // MARK: - Purchases of StoreKit 2

    /// Seconds from one look to the next after the app became active, so the last
    /// one comes after 10. Apple's purchase sheet makes the app inactive, and so
    /// does the confirmation, but StoreKit may show the purchase only a moment
    /// after they are gone.
    static let purchaseLookPauses: [TimeInterval] = [0, 3, 7]

    /// The app is active, or a sheet of its own has closed. Asking again begins
    /// the pauses anew.
    func lookForPurchasesSoon(pauses: [TimeInterval] = purchaseLookPauses) {
        nextPurchaseLooks?.cancel()
        guard options.enableAutoAttribution, !isRetired else { return }
        nextPurchaseLooks = Task {
            for pause in pauses {
                if pause > 0 { try? await Task.sleep(nanoseconds: UInt64(pause * 1_000_000_000)) }
                if Task.isCancelled { return }
                await lookForPurchases()
            }
        }
    }

    /// Reports what was bought and nobody has reported yet. Whoever asks during a
    /// look waits for one more, and all of them share it.
    func lookForPurchases() async {
        guard options.enableAutoAttribution else { return }
        looksOnceMore = true
        if purchaseLook == nil {
            purchaseLook = Task {
                while looksOnceMore {
                    looksOnceMore = false
                    await lookOnce()
                }
                purchaseLook = nil
            }
        }
        await purchaseLook?.value
    }

    private func lookOnce() async {
        await waitForFirstUnlock()
        for purchase in await storePurchases() where !purchasesSeen.contains(purchase.id) {
            guard !isRetired, await reportIfThereIsRoom(purchase) else { return }
        }
    }

    /// Somebody can have bought more than the queue holds before the SDK came
    /// into the app. Without a connection they would push each other out, so the
    /// rest waits for another look. False when this one does.
    @discardableResult
    func reportIfThereIsRoom(_ purchase: StorePurchase) async -> Bool {
        if !hasRoomForPurchases {
            await sendLogins()
            await flush()
        }
        guard hasRoomForPurchases else { return false }
        report(purchase)
        return true
    }

    /// Counts what waits with a login too, because all of it comes into the queue
    /// together. Other requests do not count: the server can fail on one of them
    /// for long.
    var hasRoomForPurchases: Bool {
        let waiting = storage.logins.flatMap { $0.next ?? [] } + queue.load()
        return waiting.filter { $0.path == Self.attributePath }.count < queue.maxCount / 2
    }

    /// Reports a transaction, unless it has been. One that could not be written
    /// down is looked at again.
    func report(_ purchase: StorePurchase) {
        let isCertain = post(Self.attributePath) {
            $0.attributionPayload(purchase.originalId, productId: purchase.productId, jws: purchase.jws)
        }
        if isCertain { purchasesSeen.insert(purchase.id) }
    }
}
