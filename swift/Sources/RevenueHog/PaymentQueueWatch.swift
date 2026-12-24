#if canImport(StoreKit)
import Foundation
import StoreKit
#if canImport(UIKit)
import UIKit
#endif

/// Follows the purchases an app makes with the older StoreKit 1, by reading
/// its payment queue when the purchase sheet comes up and after it is gone.
///
/// The SDK does not join the queue as an observer. The queue hands an
/// unfinished purchase over only once per launch, to whoever observes it at
/// that moment. An app that takes its observer away for a while would never
/// get a purchase that came in between if the SDK had stayed behind, and the
/// SDK cannot tell when the app's observer goes. Reading takes nothing away.
///
/// Everything in here is used on the main thread only.
final class PaymentQueueWatch: @unchecked Sendable {
    enum Finding: Equatable, Sendable {
        case started(product: String)
        case ended(PurchaseProblem, product: String)
    }

    static let shared = PaymentQueueWatch()

    /// When to look again after the sheet is gone. The queue learns the result
    /// a moment after the app is active.
    static let looksAgain: [TimeInterval] = [0.25, 1, 3, 10, 30]

    private let payments: () -> [SKPaymentTransaction]
    /// Purchases without a result. The system keeps these objects up to date,
    /// also after the app has finished them.
    private var open: [SKPaymentTransaction] = []
    private var observers: [NSObjectProtocol] = []
    private var report: (@Sendable (Finding, Date) -> Void)?

    init(payments: @escaping () -> [SKPaymentTransaction] = PaymentQueueWatch.queued) {
        self.payments = payments
    }

    /// Without an observer the app does not use this queue.
    static func queued() -> [SKPaymentTransaction] {
        let queue = SKPaymentQueue.default()
        return queue.transactionObservers.isEmpty ? [] : queue.transactions
    }

    /// The purchase sheet makes the app inactive, so that is when a purchase
    /// has started, and when the app is active again it may be over.
    func start(_ report: @escaping @Sendable (Finding, Date) -> Void) {
        DispatchQueue.main.async {
            self.report = report
            #if os(iOS)
            guard self.observers.isEmpty else { return }
            func on(_ name: Notification.Name, _ work: @escaping @Sendable () -> Void) {
                self.observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { _ in work() })
            }
            on(UIApplication.willResignActiveNotification) { self.look() }
            on(UIApplication.didBecomeActiveNotification) { self.lookUntilOver() }
            #endif
        }
    }

    func stop() {
        DispatchQueue.main.async {
            self.observers.forEach(NotificationCenter.default.removeObserver)
            self.observers = []
            self.open = []
            self.report = nil
        }
    }

    /// Reports what began or ended since the last look. Returns whether a
    /// purchase is still open.
    @discardableResult
    func look(at: Date = Date()) -> Bool {
        guard let report else { return false }
        for payment in payments() where payment.transactionState == .purchasing {
            guard !open.contains(where: { $0 === payment }) else { continue }
            open.append(payment)
            report(.started(product: payment.payment.productIdentifier), at)
        }
        open.removeAll { payment in
            switch payment.transactionState {
            case .purchasing:
                return false
            case .failed:
                report(.ended(PurchaseProblem(payment.error), product: payment.payment.productIdentifier), at)
                return true
            // Bought, restored, or waiting for approval.
            default:
                return true
            }
        }
        return !open.isEmpty
    }

    private func lookUntilOver() {
        guard look() else { return }
        for delay in Self.looksAgain {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { self.look() }
        }
    }
}
#endif
