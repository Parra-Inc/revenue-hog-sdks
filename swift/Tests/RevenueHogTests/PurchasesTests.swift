import StoreKit
import XCTest
@testable import RevenueHog

final class PurchaseProblemTests: XCTestCase {
    private func reason(_ error: Error?) -> String {
        switch PurchaseProblem(error) {
        case .cancelled: return "cancelled"
        case .failed(let reason): return reason
        }
    }

    private func wrapped(_ error: Error) -> NSError {
        NSError(domain: "com.example.billing", code: 1, userInfo: [NSUnderlyingErrorKey: error])
    }

    func testStoreKit2() {
        XCTAssertEqual(reason(StoreKitError.userCancelled), "cancelled")
        XCTAssertEqual(reason(StoreKitError.networkError(URLError(.timedOut))), "network")
        XCTAssertEqual(reason(StoreKitError.notAvailableInStorefront), "product_unavailable")
        XCTAssertEqual(reason(StoreKitError.unknown), "unknown")
        XCTAssertEqual(reason(StoreKitError.systemError(NSError(domain: "x", code: 7))), "store_problem")
        XCTAssertEqual(reason(StoreKitError.systemError(URLError(.notConnectedToInternet))), "network")
        if #available(macOS 12.3, *) {
            XCTAssertEqual(reason(StoreKitError.notEntitled), "app_setup")
        }

        XCTAssertEqual(reason(Product.PurchaseError.productUnavailable), "product_unavailable")
        XCTAssertEqual(reason(Product.PurchaseError.purchaseNotAllowed), "not_allowed")
        XCTAssertEqual(reason(Product.PurchaseError.invalidQuantity), "app_setup")
        XCTAssertEqual(reason(Product.PurchaseError.ineligibleForOffer), "offer")
        XCTAssertEqual(reason(Product.PurchaseError.invalidOfferIdentifier), "offer")
        XCTAssertEqual(reason(Product.PurchaseError.invalidOfferPrice), "offer")
        XCTAssertEqual(reason(Product.PurchaseError.invalidOfferSignature), "offer")
        XCTAssertEqual(reason(Product.PurchaseError.missingOfferParameters), "offer")
    }

    func testStoreKit1() {
        let expected: [Int: String] = [
            0: "unknown", 1: "not_allowed", 2: "cancelled", 3: "app_setup", 4: "not_allowed",
            5: "product_unavailable", 6: "not_allowed", 7: "network", 8: "not_allowed", 9: "not_allowed",
            10: "app_setup", 11: "offer", 12: "offer", 13: "offer", 14: "offer", 15: "unknown", 18: "offer",
            99: "unknown",
        ]
        for (code, word) in expected {
            XCTAssertEqual(reason(NSError(domain: SKErrorDomain, code: code)), word, "code \(code)")
        }
        XCTAssertEqual(reason(SKError(.paymentCancelled)), "cancelled")
        // An unknown error with a cause that says more.
        XCTAssertEqual(
            reason(NSError(domain: SKErrorDomain, code: 0, userInfo: [NSUnderlyingErrorKey: URLError(.timedOut)])),
            "network"
        )
    }

    /// Another SDK that sells the app's products has errors of its own.
    func testErrorsAroundTheRealOne() {
        XCTAssertEqual(reason(wrapped(StoreKitError.userCancelled)), "cancelled")
        XCTAssertEqual(reason(wrapped(wrapped(NSError(domain: SKErrorDomain, code: 2)))), "cancelled")
        XCTAssertEqual(reason(wrapped(Product.PurchaseError.productUnavailable)), "product_unavailable")
        XCTAssertEqual(reason(URLError(.networkConnectionLost)), "network")
    }

    func testWhatSaysNothingIsUnknown() {
        struct Mystery: Error {}
        XCTAssertEqual(reason(nil), "unknown")
        XCTAssertEqual(reason(Mystery()), "unknown")
        XCTAssertEqual(reason(NSError(domain: "com.example.billing", code: 2)), "unknown")
        // The app gave up on a request, which is nobody's decision.
        XCTAssertEqual(reason(URLError(.cancelled)), "unknown")
    }

    func testAnEndlessChainOfErrorsEnds() {
        let deep = (0..<100).reduce(NSError(domain: SKErrorDomain, code: 2)) { inner, _ in wrapped(inner) }
        XCTAssertEqual(reason(deep), "unknown")
    }

    /// Every word the server knows, and no other.
    func testTheWordsAreTheOnesOfTheContract() {
        let words: Set<String> = [
            "network", "not_allowed", "product_unavailable", "already_owned",
            "offer", "store_problem", "app_setup", "unknown", "cancelled",
        ]
        for code in -5...40 {
            XCTAssertTrue(words.contains(reason(NSError(domain: SKErrorDomain, code: code))))
        }
    }
}

final class PurchasesTests: XCTestCase {
    private var directory: URL!
    private var store = MemoryStore()
    private var client: HogClient!
    private let now = TestSupport.date("2026-12-24T10:00:00Z")

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
        store = MemoryStore()
        client = TestSupport.makeClient(
            transport: MockTransport(), store: store, queueDirectory: directory,
            isForeground: { false }, recordsAutomaticEvents: true
        )
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    /// What was recorded, as `name key=value`.
    private var recorded: [String] {
        Storage(store: store, secure: MemoryStore()).eventBuffer.map { event in
            let properties = (event.properties ?? [:]).sorted { $0.key < $1.key }.map { key, value -> String in
                switch value {
                case .string(let value): return " \(key)=\(value)"
                case .bool(let value): return " \(key)=\(value)"
                default: return " \(key)=?"
                }
            }
            return event.name + properties.joined()
        }
    }

    // MARK: - The helpers

    func testACancelledPurchaseIsRecordedAndReturned() async throws {
        let result = try await PurchaseHelper.purchase("pro_yearly", client: client) { .userCancelled }
        guard case .userCancelled = result else { return XCTFail("the result changed") }
        await client.mailbox.settle()
        XCTAssertEqual(recorded, ["rh_purchase_started product=pro_yearly", "rh_purchase_cancelled product=pro_yearly"])
    }

    /// Ask to Buy.
    func testAPurchaseThatWaitsForApprovalDidNotFail() async throws {
        let result = try await PurchaseHelper.purchase("pro_yearly", client: client) { .pending }
        guard case .pending = result else { return XCTFail("the result changed") }
        await client.mailbox.settle()
        XCTAssertEqual(recorded, ["rh_purchase_started product=pro_yearly"])
    }

    func testAnErrorComesBackAsItWas() async {
        final class Mine: Error {}
        let mine = Mine()
        do {
            _ = try await PurchaseHelper.purchase("pro_yearly", client: client) { throw mine }
            XCTFail("did not throw")
        } catch {
            XCTAssertTrue((error as? Mine) === mine)
        }
        await client.mailbox.settle()
        XCTAssertEqual(recorded, ["rh_purchase_started product=pro_yearly", "rh_purchase_failed product=pro_yearly reason=unknown"])
    }

    func testAStoreKitErrorComesBackAsItWas() async {
        do {
            _ = try await PurchaseHelper.purchase("pro_yearly", client: client) { throw Product.PurchaseError.productUnavailable }
            XCTFail("did not throw")
        } catch Product.PurchaseError.productUnavailable {
        } catch {
            XCTFail("the error changed: \(error)")
        }
        await client.mailbox.settle()
        XCTAssertEqual(recorded.last, "rh_purchase_failed product=pro_yearly reason=product_unavailable")
    }

    /// The app's task was cancelled. How the purchase went is not known.
    func testATaskThatWasCancelledIsNoFailure() async {
        do {
            _ = try await PurchaseHelper.purchase("pro_yearly", client: client) { throw CancellationError() }
            XCTFail("did not throw")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
        await client.mailbox.settle()
        XCTAssertEqual(recorded, ["rh_purchase_started product=pro_yearly"])
    }

    func testRestoring() async {
        try? await PurchaseHelper.restore(client: client) {}
        do {
            try await PurchaseHelper.restore(client: client) { throw StoreKitError.userCancelled }
            XCTFail("did not throw")
        } catch StoreKitError.userCancelled {
        } catch {
            XCTFail("the error changed: \(error)")
        }
        await client.mailbox.settle()
        XCTAssertEqual(recorded, ["rh_restore_finished ok=true", "rh_restore_finished ok=false"])
    }

    /// Never configured, or turned off in a test: the purchase still happens.
    func testTheHelpersWorkWithoutTheSDK() async throws {
        let result = try await PurchaseHelper.purchase("pro_yearly", client: nil) { .userCancelled }
        guard case .userCancelled = result else { return XCTFail("the result changed") }
        var ran = false
        try await PurchaseHelper.restore(client: nil) { ran = true }
        XCTAssertTrue(ran)
    }

    func testTheHelpersWorkWithAutomaticEventsOff() async throws {
        let off = TestSupport.makeClient(
            transport: MockTransport(), store: store, queueDirectory: directory,
            options: Options(logLevel: .silent, enableAutomaticEvents: false), recordsAutomaticEvents: true
        )
        let result = try await PurchaseHelper.purchase("pro_yearly", client: off) { .userCancelled }
        guard case .userCancelled = result else { return XCTFail("the result changed") }
        await off.mailbox.settle()
        XCTAssertEqual(recorded, [])
    }

    // MARK: - The product that is not named

    func testTheLastStartedProductIsFilledIn() async {
        await client.purchaseStarted("pro_yearly", at: now, from: .app)
        await client.purchaseEnded(.cancelled, product: nil, at: now + 1_800, from: .app)
        await client.purchaseEnded(.failed(reason: "network"), product: "other", at: now + 1_800, from: .app)
        await client.purchaseEnded(.failed(reason: "network"), product: nil, at: now + 1_801, from: .app)
        XCTAssertEqual(recorded, [
            "rh_purchase_started product=pro_yearly",
            "rh_purchase_cancelled product=pro_yearly",
            "rh_purchase_failed product=other reason=network",
            "rh_purchase_failed reason=network",
        ])
    }

    func testAClockThatWasSetBackKnowsNoLastProduct() async {
        await client.purchaseStarted("pro_yearly", at: now, from: .app)
        await client.purchaseEnded(.cancelled, product: nil, at: now - 7_200, from: .app)
        XCTAssertEqual(recorded, ["rh_purchase_started product=pro_yearly", "rh_purchase_cancelled"])
    }

    /// Whatever came before is not the product of this one.
    func testAStartWithoutAProductForgetsTheOneBefore() async {
        await client.purchaseStarted("pro_yearly", at: now, from: .app)
        await client.purchaseStarted(nil, at: now + 5, from: .app)
        await client.purchaseEnded(.cancelled, product: "  ", at: now + 8, from: .app)
        XCTAssertEqual(recorded, ["rh_purchase_started product=pro_yearly", "rh_purchase_started", "rh_purchase_cancelled"])
    }

    // MARK: - StoreKit 1

    /// The app reports a purchase that the SDK saw in the payment queue too.
    func testAPurchaseBothSourcesTellOfCountsOnce() async {
        await client.purchaseStarted("pro_yearly", at: now, from: .app)
        await client.noteQueue(.started(product: "pro_yearly"), at: now + 2)
        await client.noteQueue(.ended(.cancelled, product: "pro_yearly"), at: now + 6)
        await client.purchaseEnded(.cancelled, product: nil, at: now + 6.1, from: .app)
        // Straight away once more.
        await client.purchaseStarted("pro_yearly", at: now + 8, from: .app)
        await client.noteQueue(.started(product: "pro_yearly"), at: now + 9)
        XCTAssertEqual(recorded, [
            "rh_purchase_started product=pro_yearly", "rh_purchase_cancelled product=pro_yearly",
            "rh_purchase_started product=pro_yearly",
        ])
    }

    func testTwoPurchasesFromOneSourceCountTwice() async {
        for second in [0.0, 5, 10] {
            await client.noteQueue(.started(product: "coins"), at: now + second)
            await client.noteQueue(.ended(.cancelled, product: "coins"), at: now + second + 2)
        }
        XCTAssertEqual(recorded.count, 6)
    }

    func testAnotherProductIsAnotherPurchase() async {
        await client.purchaseStarted("pro_yearly", at: now, from: .app)
        await client.noteQueue(.started(product: "coins"), at: now + 2)
        XCTAssertEqual(recorded, ["rh_purchase_started product=pro_yearly", "rh_purchase_started product=coins"])
    }

    func testLaterItIsAnotherPurchase() async {
        await client.purchaseStarted("coins", at: now, from: .app)
        await client.noteQueue(.started(product: "coins"), at: now + 31)
        XCTAssertEqual(recorded.count, 2)
    }
}

final class PaymentQueueWatchTests: XCTestCase {
    /// A transaction as the queue would hold it.
    private final class Payment: SKPaymentTransaction, @unchecked Sendable {
        var state = SKPaymentTransactionState.purchasing
        var failure: Error?
        private let bought: SKMutablePayment

        init(_ product: String) {
            bought = SKMutablePayment()
            bought.productIdentifier = product
            super.init()
        }

        override var transactionState: SKPaymentTransactionState { state }
        override var payment: SKPayment { bought }
        override var error: Error? { failure }
    }

    private final class Queue: @unchecked Sendable {
        var payments: [SKPaymentTransaction] = []
        var found: [PaymentQueueWatch.Finding] = []
    }

    private let queue = Queue()
    private var watch: PaymentQueueWatch!

    override func setUp() async throws {
        let queue = queue
        queue.payments = []
        queue.found = []
        watch = PaymentQueueWatch { queue.payments }
        watch.start { finding, _ in queue.found.append(finding) }
        await onMain()
    }

    /// `start` and `stop` do their work on the main queue.
    private func onMain() async {
        await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
    }

    @MainActor
    func testAPurchaseThatIsCancelled() {
        XCTAssertFalse(watch.look())
        let payment = Payment("coins")
        queue.payments = [payment]
        XCTAssertTrue(watch.look())
        XCTAssertTrue(watch.look())
        XCTAssertEqual(queue.found, [.started(product: "coins")])

        payment.state = .failed
        payment.failure = SKError(.paymentCancelled)
        // The app has finished it already, so the queue is empty again.
        queue.payments = []
        XCTAssertFalse(watch.look())
        XCTAssertFalse(watch.look())
        XCTAssertEqual(queue.found, [.started(product: "coins"), .ended(.cancelled, product: "coins")])
    }

    @MainActor
    func testAPurchaseThatFails() {
        let payment = Payment("coins")
        queue.payments = [payment]
        watch.look()
        payment.state = .failed
        payment.failure = SKError(.storeProductNotAvailable)
        watch.look()
        XCTAssertEqual(queue.found.last, .ended(.failed(reason: "product_unavailable"), product: "coins"))
    }

    /// The server hears of the first from the App Store, and the last waits
    /// for a parent.
    @MainActor
    func testWhatIsBoughtOrWaitsIsNoNews() {
        for state in [SKPaymentTransactionState.purchased, .restored, .deferred] {
            let payment = Payment("coins")
            queue.found = []
            queue.payments = [payment]
            watch.look()
            payment.state = state
            XCTAssertFalse(watch.look())
            // A refusal that comes later belongs to another day.
            payment.state = .failed
            watch.look()
            XCTAssertEqual(queue.found, [.started(product: "coins")])
        }
    }

    /// Unfinished purchases of an earlier launch wait in the queue too.
    @MainActor
    func testWhatWasThereBeforeIsNoNews() {
        queue.payments = [SKPaymentTransactionState.purchased, .failed, .restored, .deferred].map {
            let payment = Payment("coins")
            payment.state = $0
            return payment
        }
        XCTAssertFalse(watch.look())
        XCTAssertEqual(queue.found, [])
    }

    @MainActor
    func testTwoAtOnce() {
        let coins = Payment("coins"), monthly = Payment("monthly")
        queue.payments = [coins, monthly]
        watch.look()
        coins.state = .failed
        coins.failure = SKError(.paymentCancelled)
        XCTAssertTrue(watch.look())
        monthly.state = .purchased
        XCTAssertFalse(watch.look())
        XCTAssertEqual(queue.found, [
            .started(product: "coins"), .started(product: "monthly"), .ended(.cancelled, product: "coins"),
        ])
    }

    func testNothingIsReadOnceItIsStopped() async {
        watch.stop()
        await onMain()
        queue.payments = [Payment("coins")]
        let isOpen = await MainActor.run { watch.look() }
        XCTAssertFalse(isOpen)
        XCTAssertEqual(queue.found, [])
    }
}
