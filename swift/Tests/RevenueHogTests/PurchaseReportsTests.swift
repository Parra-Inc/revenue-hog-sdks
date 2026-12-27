import XCTest
@testable import RevenueHog

/// How the SDK hears of a purchase that the app makes with StoreKit 2 itself.
final class PurchaseReportsTests: XCTestCase {
    /// What StoreKit would answer, and how often it was asked.
    private final class Shop: @unchecked Sendable {
        private let lock = NSLock()
        private var purchases: [StorePurchase] = []
        private var asked = 0
        /// The first look waits here.
        var gate: Gate?

        var looks: Int { lock.lock(); defer { lock.unlock() }; return asked }

        /// A purchase, or a renewal of `original`.
        func sells(_ id: UInt64, original: UInt64? = nil) {
            lock.lock(); defer { lock.unlock() }
            purchases.append(StorePurchase(id: id, originalId: "\(original ?? id)", productId: "pro", jws: "jws\(id)"))
        }

        func read() async -> [StorePurchase] {
            let (count, gate) = note()
            if count == 1 { await gate?.wait() }
            return all
        }

        private var all: [StorePurchase] { lock.lock(); defer { lock.unlock() }; return purchases }

        private func note() -> (Int, Gate?) {
            lock.lock(); defer { lock.unlock() }
            asked += 1
            return (asked, gate)
        }
    }

    private let shop = Shop()
    private var directory: URL!

    override func setUp() {
        super.setUp()
        directory = TestSupport.tempDirectory()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    private func makeClient(
        _ transport: Transport, store: KeyValueStore = MemoryStore(), options: Options? = nil
    ) -> HogClient {
        TestSupport.makeClient(
            transport: transport, store: store, queueDirectory: directory,
            options: options ?? Options(baseURL: URL(string: "https://example.test")!, logLevel: .silent),
            storePurchases: { [shop] in await shop.read() }
        )
    }

    /// The purchases that went out, each as "transaction user".
    private func reports(_ requests: [RecordedRequest]) -> [String] {
        requests.filter { $0.url.path == HogClient.attributePath }
            .map { "\($0.json["originalTransactionId"] ?? "") \($0.json["appUserId"] ?? "")" }
    }

    private func isDelivered(_ client: HogClient) async {
        while await !client.queue.load().isEmpty { await client.flush() }
    }

    func testAPurchaseIsReportedOnceWithWhatAppleSigned() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        await client.identify(userId: "u1")
        await client.lookForPurchases()
        shop.sells(1)
        for _ in 0..<3 { await client.lookForPurchases() }
        await isDelivered(client)

        let sent = transport.recorded.filter { $0.url.path == HogClient.attributePath }
        XCTAssertEqual(reports(sent), ["1 u1"])
        XCTAssertEqual(sent.first?.json["jws"] as? String, "jws1")
        XCTAssertEqual(sent.first?.json["productId"] as? String, "pro")
        let id = await client.installId
        XCTAssertNotNil(id)
        XCTAssertEqual(sent.first?.json["installId"] as? String, id)
    }

    /// The next launch has an empty memory and the same storage.
    func testAnotherLaunchReportsNothingAgain() async {
        let store = MemoryStore()
        shop.sells(1)
        shop.sells(2)
        let first = makeClient(MockTransport(), store: store)
        await first.identify(userId: "u1")
        await first.lookForPurchases()
        await isDelivered(first)

        let transport = MockTransport()
        shop.sells(3, original: 1) // renewed meanwhile
        let second = makeClient(transport, store: store)
        await second.lookForPurchases()
        await isDelivered(second)
        XCTAssertEqual(reports(transport.recorded), [])
    }

    func testAPurchaseWithoutAConnectionWaitsAndIsNotReportedTwice() async {
        let transport = HookTransport()
        transport.onPost = { _ in throw URLError(.notConnectedToInternet) }
        let store = MemoryStore()
        let client = makeClient(transport, store: store)
        shop.sells(1)
        await client.lookForPurchases()
        await client.lookForPurchases()
        await client.flush()
        let waiting = await client.queue.load()
        XCTAssertEqual(waiting.count, 1)

        let next = MockTransport()
        let relaunched = makeClient(next, store: store)
        await relaunched.lookForPurchases()
        await isDelivered(relaunched)
        XCTAssertEqual(reports(next.recorded).count, 1)
    }

    /// Neither the queue nor the settings take it, and the server cannot be
    /// reached either.
    func testAPurchaseThatIsWrittenNowhereIsTriedAgain() async {
        let transport = HookTransport()
        transport.onPost = { _ in throw URLError(.notConnectedToInternet) }
        let client = makeClient(transport)
        shop.sells(1)
        try? FileManager.default.removeItem(at: directory)
        FileManager.default.createFile(atPath: directory.path, contents: nil)
        await client.lookForPurchases()
        while transport.recorded.count < 3 { await Task.yield() }
        let seen = await client.purchasesSeen
        XCTAssertEqual(seen, [])

        transport.onPost = { _ in }
        await client.lookForPurchases()
        while await client.storage.sentTransactions.isEmpty { await Task.yield() }
        await client.lookForPurchases()
        XCTAssertEqual(transport.recorded.count, 4)
        try? FileManager.default.removeItem(at: directory)
    }

    func testALoginDuringALookTakesThePurchasesAlong() async {
        shop.gate = Gate()
        shop.sells(1)
        let transport = MockTransport()
        let client = makeClient(transport)
        let look = Task { await client.lookForPurchases() }
        while shop.looks == 0 { await Task.yield() }
        await client.identify(userId: "u1")
        shop.gate?.open()
        await look.value
        await isDelivered(client)
        XCTAssertEqual(reports(transport.recorded), ["1 u1"])
    }

    /// Who comes after a logout did not buy what is on the device.
    func testALogoutKeepsThePurchasesWhereTheyAre() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        shop.sells(1)
        await client.identify(userId: "u1")
        await client.lookForPurchases()
        await client.reset()
        await client.lookForPurchases()
        await isDelivered(client)
        XCTAssertEqual(reports(transport.recorded), ["1 u1"])

        // The same subscription, bought again by the next user.
        await client.identify(userId: "u2")
        shop.sells(2, original: 1)
        await client.lookForPurchases()
        await isDelivered(client)
        XCTAssertEqual(reports(transport.recorded), ["1 u1", "1 u2"])
    }

    func testLooksDoNotPileUp() async {
        shop.gate = Gate()
        let client = makeClient(MockTransport())
        let looks = (0..<50).map { _ in Task { await client.lookForPurchases() } }
        while shop.looks == 0 { await Task.yield() }
        // Bought after the first look had read everything.
        shop.gate?.open()
        for look in looks { await look.value }
        XCTAssertLessThanOrEqual(shop.looks, 3)
    }

    /// Whoever asks during a look gets an answer that is newer than the question.
    func testAPurchaseDuringALookIsNotMissed() async {
        shop.gate = Gate()
        let transport = MockTransport()
        let client = makeClient(transport)
        let first = Task { await client.lookForPurchases() }
        while shop.looks == 0 { await Task.yield() }
        let second = Task { await client.lookForPurchases() }
        while await !client.looksOnceMore { await Task.yield() }
        shop.gate?.open()
        shop.sells(1)
        await second.value
        await first.value
        await isDelivered(client)
        XCTAssertEqual(reports(transport.recorded).count, 1)
        XCTAssertEqual(shop.looks, 2)
    }

    /// Being active again, twice in a row, does not add up.
    func testTheLaterLooksStartAnew() async throws {
        let client = makeClient(MockTransport())
        await client.lookForPurchasesSoon(pauses: [0.05, 0.05])
        await client.lookForPurchasesSoon(pauses: [0.05, 0.05])
        await client.nextPurchaseLooks?.value
        XCTAssertEqual(shop.looks, 2)

        await client.lookForPurchasesSoon(pauses: [0.05])
        await client.retire()
        await client.nextPurchaseLooks?.value
        await client.lookForPurchasesSoon(pauses: [0])
        await client.nextPurchaseLooks?.value
        XCTAssertEqual(shop.looks, 2)
    }

    /// More than the queue holds, on a phone without a connection.
    func testManyOldPurchasesDoNotPushEachOtherOut() async {
        for id in 1...150 { shop.sells(UInt64(id)) }
        let transport = HookTransport()
        transport.onPost = { _ in throw URLError(.notConnectedToInternet) }
        let store = MemoryStore()
        let client = makeClient(transport, store: store)
        for _ in 0..<5 { await client.lookForPurchases() }
        let waiting = await client.queue.load()
        XCTAssertEqual(waiting.count, 50)
        let marked = await client.storage.sentTransactions
        XCTAssertEqual(marked.count, waiting.count)

        transport.onPost = { _ in }
        for _ in 0..<2 { await client.lookForPurchases() }
        await isDelivered(client)
        let delivered = Set(transport.recorded.compactMap { $0.json["originalTransactionId"] as? String })
        XCTAssertEqual(delivered.count, 150)
        let markedInTheEnd = await client.storage.sentTransactions
        XCTAssertEqual(markedInTheEnd.count, 150)
    }

    /// While a login is under way they wait with it, and not in the queue.
    func testManyOldPurchasesDoNotPushEachOtherOutDuringALogin() async {
        for id in 1...150 { shop.sells(UInt64(id)) }
        let transport = HookTransport()
        let answer = Gate()
        transport.onPost = { if $0.url.path == HogClient.identifyPath { await answer.wait() } }
        let client = makeClient(transport)
        let login = Task { await client.identify(userId: "u1") }
        while transport.recorded.isEmpty { await Task.yield() }
        let look = Task { await client.lookForPurchases() }
        while (await client.storage.logins.first?.next ?? []).count < 50 { await Task.yield() }
        answer.open()
        await login.value
        await look.value
        await isDelivered(client)
        XCTAssertEqual(Set(reports(transport.recorded)).count, 150)
        let marked = await client.storage.sentTransactions
        XCTAssertEqual(marked.count, 150)
    }

    /// All of them are reported again, for the account that the person made.
    func testALoginWithoutAConnectionTakesManyPurchasesAlong() async {
        for id in 1...150 { shop.sells(UInt64(id)) }
        let store = MemoryStore()
        let first = makeClient(MockTransport(), store: store)
        await first.lookForPurchases()
        await isDelivered(first)

        let transport = HookTransport()
        transport.onPost = { _ in throw URLError(.notConnectedToInternet) }
        let offline = makeClient(transport, store: store)
        await offline.identify(userId: "u1")
        await offline.lookForPurchases()
        await offline.flush()

        let next = MockTransport()
        let relaunched = makeClient(next, store: store)
        await relaunched.start()
        await relaunched.lookForPurchases()
        await isDelivered(relaunched)
        XCTAssertEqual(Set(reports(next.recorded).filter { $0.hasSuffix(" u1") }).count, 150)
    }

    /// The first request in the queue can fail for a long time.
    func testOtherRequestsThatWaitDoNotHoldUpAPurchase() async {
        let transport = HookTransport()
        transport.onPost = { if $0.url.path == HogClient.identifyPath { throw HookTransport.Status(code: 500) } }
        let client = makeClient(transport)
        for age in 1...60 { await client.setAttributes(["age": "\(age)"]) }
        shop.sells(1)
        await client.lookForPurchases()
        let last = await client.queue.load().last
        XCTAssertEqual(last?.path, HogClient.attributePath)
    }

    func testAnAppThatReportsByItselfIsLeftAlone() async {
        shop.sells(1)
        let transport = MockTransport()
        let options = Options(
            baseURL: URL(string: "https://example.test")!, enableAutoAttribution: false, logLevel: .silent
        )
        let client = makeClient(transport, options: options)
        await client.lookForPurchases()
        await client.lookForPurchasesSoon(pauses: [0])
        await client.nextPurchaseLooks?.value
        PurchaseHelper.bought(StorePurchase(id: 1, originalId: "1", productId: "pro", jws: "jws"), client)
        await client.mailbox.settle()
        XCTAssertEqual(shop.looks, 0)
        XCTAssertEqual(transport.recorded.count, 0)
    }

    /// `RevenueHog.purchase` reports a consumable that no look ever finds, and
    /// what a look finds as well only once.
    func testAPurchaseThroughTheHelperIsReportedAtOnce() async {
        let transport = MockTransport()
        let client = makeClient(transport)
        PurchaseHelper.bought(StorePurchase(id: 7, originalId: "7", productId: "coins", jws: "jws7"), client)
        await client.mailbox.settle()
        shop.sells(7)
        await client.lookForPurchases()
        await isDelivered(client)
        XCTAssertEqual(reports(transport.recorded).count, 1)
        XCTAssertEqual(transport.recorded.first?.json["productId"] as? String, "coins")
        PurchaseHelper.bought(StorePurchase(id: 8, originalId: "8", productId: "coins", jws: "jws8"), nil)
    }
}
