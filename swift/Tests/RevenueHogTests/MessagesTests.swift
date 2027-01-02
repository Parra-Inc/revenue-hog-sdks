import XCTest
@testable import RevenueHog

final class MessagesTests: XCTestCase {
    private let clock = Clock(TestSupport.date("2027-01-02T10:00:00Z"))
    private let directory = TestSupport.tempDirectory()
    private let store = MemoryStore()
    private let secure = TestSupport.enrolledSecureStore()

    private var outbox: Outbox { Outbox(directory: directory) }
    private var storage: Storage { Storage(store: store, secure: secure) }

    private func client(
        _ transport: Transport, hub: MessageHub = MessageHub(), isForeground: Bool = true
    ) -> HogClient {
        let clock = clock
        return TestSupport.makeClient(
            transport: transport, store: store, secureStore: secure, queueDirectory: directory,
            now: { clock.value }, isForeground: { isForeground }, messageHub: hub
        )
    }

    private func told(_ seq: Int, _ author: String, _ body: String, clientId: String? = nil, deleted: Bool = false) -> String {
        """
        {"id":"m\(seq)","seq":\(seq),"author":"\(author)","body":"\(body)","at":"2027-01-02T09:0\(seq):00.000Z",
        "deleted":\(deleted),"clientId":\(clientId.map { "\"\($0)\"" } ?? "null")}
        """
    }

    private func threads(_ threads: String..., on: Bool = true) -> MockTransport.Response {
        .json(200, list(threads, on: on))
    }

    private func list(_ threads: String...) -> String { list(threads, on: true) }

    private func list(_ threads: [String], on: Bool) -> String {
        "{\"ok\":true,\"on\":\(on),\"replies\":true,\"team\":\"Acme\",\"threads\":[\(threads.joined(separator: ","))]}"
    }

    private func thread(_ id: String, rev: Int, seen: Int = 0, unread: Int = 0, last: String) -> String {
        "{\"id\":\"\(id)\",\"rev\":\(rev),\"seenSeq\":\(seen),\"unread\":\(unread),\"last\":\(last)}"
    }

    private func news(rev: Int, seen: Int = 0, _ messages: String...) -> MockTransport.Response {
        .json(200, "{\"ok\":true,\"on\":true,\"replies\":true,\"rev\":\(rev),\"seenSeq\":\(seen),\"messages\":[\(messages.joined(separator: ","))]}")
    }

    /// Takes every message, in the thread it names or in a new one.
    private func taking(_ thread: String = "t1") -> HookedServer { HookedServer(thread: thread) }

    #if os(iOS) || os(macOS)
    // MARK: The screen

    @MainActor func testTheScreenKnowsAMessageAtOnce() async throws {
        let server = taking()
        server.isOffline = true
        let hub = MessageHub()
        let client = client(server, hub: hub)
        let model = MessagesModel(hub: hub) { client }
        model.listen()
        let sent = await model.send("Hello", in: nil, kind: nil)
        let thread = try XCTUnwrap(sent)
        XCTAssertEqual(model.messages(in: thread).map(\.text), ["Hello"])
        XCTAssertFalse(model.isGone(thread))
        XCTAssertFalse(model.isGone(nil))
        let refused = await model.send("  ", in: nil, kind: nil)
        XCTAssertNil(refused)
    }

    @MainActor func testTheNextPersonSeesNoDraft() async throws {
        let hub = MessageHub()
        let client = client(taking(), hub: hub)
        let model = MessagesModel(hub: hub) { client }
        model.listen()
        await client.identify(userId: "u1")
        let sent = await model.send("Mine", in: nil, kind: nil)
        let thread = try XCTUnwrap(sent)
        model[draft: thread] = "Not yet sent"
        XCTAssertEqual(MessagesModel(hub: hub) { client }[draft: thread], "Not yet sent")
        XCTAssertEqual(hub.news.person, 0)
        await client.reset()
        XCTAssertEqual(hub.news.person, 1)
        XCTAssertEqual(model[draft: thread], "")
        for _ in 0..<100 where !model.isGone(thread) { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertTrue(model.isGone(thread))
    }
    #endif

    // MARK: Writing

    func testTheFirstMessageBeginsAThread() async throws {
        let server = taking()
        let client = client(server)
        let sent = await client.sendMessage("  It crashes  ", in: nil, kind: .bug)
        XCTAssertEqual(sent, .sent(threadId: "t1"))

        let request = try XCTUnwrap(server.recorded.last)
        XCTAssertEqual(request.url.path, "/api/sdk/v1/messages")
        XCTAssertEqual(request.json["message"] as? String, "It crashes")
        XCTAssertEqual(request.json["kind"] as? String, "bug")
        XCTAssertNil(request.json["threadId"])
        XCTAssertEqual((request.json["metadata"] as? [String: String])?["appVersion"], "2.1.0")
        XCTAssertEqual(request.headers["X-RevenueHog-Access-Key"]?.count, 43)
        XCTAssertTrue(outbox.load().isEmpty)

        // The next one goes into the same thread with the same key.
        let second = await client.sendMessage("Again", in: "t1")
        XCTAssertEqual(second, .sent(threadId: "t1"))
        let next = try XCTUnwrap(server.recorded.last)
        XCTAssertEqual(next.json["threadId"] as? String, "t1")
        XCTAssertNil(next.json["metadata"])
        XCTAssertEqual(next.headers["X-RevenueHog-Access-Key"], request.headers["X-RevenueHog-Access-Key"])
    }

    func testWhatIsNotSent() async {
        let server = taking()
        let client = client(server)
        for text in ["", " \n ", String(repeating: "a", count: 5_001), String(repeating: "👩‍👩‍👧", count: 700)] {
            guard case .rejected = await client.sendMessage(text, in: nil) else { return XCTFail(text) }
        }
        XCTAssertTrue(server.recorded.isEmpty)
        let longest = await client.sendMessage(String(repeating: "a", count: 5_000), in: nil)
        XCTAssertEqual(longest, .sent(threadId: "t1"))
    }

    func testWithoutAConnectionItWaitsAndGoesOutWhenTheAppIsOpened() async {
        let offline = client(MockTransport(script: [.networkError]))
        guard case .queued(let thread) = await offline.sendMessage("Hi", in: nil) else { return XCTFail() }
        XCTAssertTrue(thread.hasPrefix("new:"))
        var news = await offline.messageNews()
        XCTAssertEqual(news.threads.map(\.id), [thread])
        XCTAssertEqual(news.messages[thread]?.map(\.state), [.sending])

        // The app was ended, and starts again a day later.
        clock.value += 86_400
        let server = taking()
        let next = client(server)
        await next.sendOutboxAgain()
        XCTAssertEqual(server.recorded.map { $0.json["message"] as? String }, ["Hi"])
        news = await next.messageNews()
        XCTAssertEqual(news.threads.map(\.id), ["t1"])
        XCTAssertEqual(news.messages["t1"]?.map(\.state), [.sent])
        XCTAssertEqual(news.renamed.end(of: thread), "t1")
    }

    /// Two that were written offline belong together.
    func testTheSecondMessageOfAThreadThatIsNotThereYet() async {
        let hook = taking()
        hook.isOffline = true
        let client = client(hook)
        guard case .queued(let thread) = await client.sendMessage("One", in: nil) else { return XCTFail() }
        _ = await client.sendMessage("Two", in: thread)
        hook.isOffline = false
        await client.sendOutboxAgain()
        XCTAssertEqual(hook.recorded.suffix(2).map { $0.json["message"] as? String }, ["One", "Two"])
        XCTAssertEqual(hook.recorded.suffix(2).map { $0.json["threadId"] as? String }, [nil, "t1"])
        let news = await client.messageNews()
        XCTAssertEqual(news.threads.count, 1)
        XCTAssertEqual(news.messages["t1"]?.map(\.text), ["One", "Two"])
    }

    func testTheServerSaysWhen() async {
        let transport = MockTransport(script: [.wait(429, 3_600)])
        let client = client(transport)
        guard case .queued = await client.sendMessage("Hi", in: nil) else { return XCTFail() }
        await client.sendOutboxAgain()
        XCTAssertEqual(transport.recorded.count, 1)
        let waiting = await client.messageNews()
        XCTAssertEqual(waiting.messages.values.first?.map(\.state), [.waiting])
        clock.value += 3_601
        await client.sendOutboxAgain()
        XCTAssertEqual(transport.recorded.count, 2)
    }

    func testAnAppThatTakesNoMessagesKeepsTheText() async {
        let transport = MockTransport(script: [.json(403, "{\"error\":\"messages_off\",\"reason\":\"messages_off\"}")])
        let client = client(transport)
        guard case .queued = await client.sendMessage("Hi", in: nil) else { return XCTFail() }
        let news = await client.messageNews()
        XCTAssertFalse(news.isOn)
        XCTAssertEqual(news.messages.values.first?.map(\.text), ["Hi"])
        XCTAssertEqual(outbox.load().count, 1)
    }

    func testAThreadThatIsGoneGoesOnAsANewOne() async {
        let server = taking("t2")
        server.gone = ["t1"]
        let client = client(server)
        let sent = await client.sendMessage("Still there?", in: "t1")
        XCTAssertEqual(sent, .sent(threadId: "t2"))
        XCTAssertEqual(server.recorded.map { $0.json["threadId"] as? String }, ["t1", nil])
        let news = await client.messageNews()
        XCTAssertEqual(news.threads.map(\.id), ["t2"])
        XCTAssertEqual(news.renamed.end(of: "t1"), "t2")
    }

    /// A server that keeps saying so must not be asked forever.
    func testAServerThatOnlySaysGone() async {
        let transport = MockTransport(script: Array(repeating: .status(410), count: 50))
        let client = client(transport)
        _ = await client.sendMessage("Hi", in: "t1")
        XCTAssertEqual(transport.recorded.count, 2)
        // The next start of the app is soon enough.
        let next = await client.nextOutboxTry
        XCTAssertNil(next)
    }

    /// With a full disk the message stays in the file after it has arrived.
    func testWhatCannotBeCrossedOutIsNotSentOverAndOver() async throws {
        let server = taking()
        let client = client(server)
        let folder = directory.path
        server.onWrite = { try? FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder) }
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder) }
        _ = await client.sendMessage("Hi", in: nil)
        XCTAssertEqual(outbox.load().count, 1)
        XCTAssertEqual(server.written.count, 1)
        let next = await client.nextOutboxTry
        XCTAssertNil(next)
    }

    /// Nobody could be shown it any more, and nobody could read the answer.
    func testAMessageWithoutItsKeyIsForgotten() async {
        let server = taking()
        server.isOffline = true
        let client = client(server)
        _ = await client.sendMessage("Hi", in: nil)
        secure.set(nil, forKey: "rh_message_keys")
        server.isOffline = false
        let before = server.written.count
        await client.sendOutboxAgain()
        XCTAssertEqual(server.written.count, before)
        XCTAssertTrue(outbox.load().isEmpty)
    }

    /// Blocked people are not told.
    func testWhatIsAcceptedAndNotKeptLooksSent() async {
        let client = client(MockTransport(script: [.json(200, "{\"ok\":true}")]))
        guard case .sent = await client.sendMessage("Hi", in: nil) else { return XCTFail() }
        let news = await client.messageNews()
        XCTAssertEqual(news.messages.values.first?.map(\.state), [.sent])
    }

    /// Such as the page of a company's proxy, with a good status.
    func testAnAnswerThatIsNotOursIsNone() async {
        for body in ["<html>Blocked</html>", "{}", "{\"ok\":false}"] {
            let client = client(MockTransport(script: [.json(200, body)]))
            guard case .queued = await client.sendMessage("Hi", in: nil) else { return XCTFail(body) }
            XCTAssertEqual(outbox.load().map(\.tries), [1])
            _ = outbox.change { $0.removeAll() }
        }
    }

    func testARefusedMessageWaitsForThePerson() async throws {
        let transport = MockTransport(script: [.status(400)])
        let client = client(transport)
        guard case .rejected = await client.sendMessage("Hi", in: nil) else { return XCTFail() }
        await client.sendOutboxAgain()
        XCTAssertEqual(transport.recorded.count, 1)
        let message = try XCTUnwrap(outbox.load().first)
        XCTAssertTrue(message.isStopped)
        await client.sendMessageAnew(message.clientId)
        XCTAssertEqual(transport.recorded.count, 2)
        await client.dropMessage(message.clientId)
        XCTAssertTrue(outbox.load().isEmpty)
    }

    func testOnlySoManyWait() async {
        let client = client(MockTransport(script: [.status(403)]))
        for n in 1...50 {
            guard case .queued = await client.sendMessage("\(n)", in: "t1") else { return XCTFail("\(n)") }
        }
        guard case .rejected = await client.sendMessage("51", in: "t1") else { return XCTFail() }
        XCTAssertEqual(outbox.load().count, 50)
    }

    // MARK: Who

    func testAMessageGoesWithTheGuestWhoSignsIn() async throws {
        let server = taking()
        server.isOffline = true
        let client = client(server)
        _ = await client.sendMessage("As a guest", in: nil)
        let anonymous = await client.appUserId
        await client.identify(userId: "u1")
        let news = await client.messageNews()
        XCTAssertEqual(news.messages.values.first?.map(\.text), ["As a guest"])
        server.isOffline = false
        await client.sendOutboxAgain()
        let request = try XCTUnwrap(server.written.last)
        XCTAssertEqual(request.json["appUserId"] as? String, "u1")
        XCTAssertEqual(request.json["anonymousAppUserId"] as? String, anonymous)
    }

    func testWhatTheLastPersonWroteGoesOutAsTheirsAndIsNotShown() async throws {
        let server = taking()
        server.isOffline = true
        let client = client(server)
        await client.identify(userId: "u1", userHash: String(repeating: "a", count: 64))
        _ = await client.sendMessage("Mine", in: nil)
        await client.reset()
        let news = await client.messageNews()
        XCTAssertTrue(news.threads.isEmpty)
        await client.identify(userId: "u2")
        server.isOffline = false
        await client.sendOutboxAgain()
        let request = try XCTUnwrap(server.written.last)
        XCTAssertEqual(request.json["appUserId"] as? String, "u1")
        XCTAssertNil(request.json["userHash"])
        XCTAssertNil(request.json["anonymousAppUserId"])
        let after = await client.messageNews()
        XCTAssertTrue(after.threads.isEmpty)
    }

    func testAnAnswerForTheLastPersonIsNotShown() async {
        let hook = HookTransport()
        let gate = Gate()
        let client = client(hook)
        _ = await client.keysForWriting()
        hook.onPost = { request in if request.url.path == HogClient.threadsPath { await gate.wait() } }
        let asked = Task { try? await client.askForThreads() }
        while !hook.recorded.contains(where: { $0.url.path == HogClient.threadsPath }) { await Task.yield() }
        await client.reset()
        gate.open()
        await asked.value
        let news = await client.messageNews()
        XCTAssertEqual(news, MessageNews())
    }

    /// An app that gives no `isGuest` and passes the next user's ID at once.
    func testASecondIDInOneGoDoesNotShowWhatTheFirstOneWroteBefore() async throws {
        let server = taking()
        let client = client(server)
        await client.identify(userId: "u1")
        _ = await client.sendMessage("Mine", in: nil)
        await client.reset()
        await client.identify(userId: "u1")
        server.list = list(thread("t1", rev: 1, last: told(1, "customer", "Mine")))
        try await client.askForThreads()
        let first = await client.messageNews()
        XCTAssertEqual(first.threads.map(\.id), ["t1"])
        server.isOffline = true
        await client.identify(userId: "u2")
        let second = await client.messageNews()
        XCTAssertTrue(second.threads.isEmpty)
        let keys = await client.storage.keyOwners?["u2"]?.keys ?? []
        XCTAssertEqual(keys, [])
    }

    // MARK: Reading

    /// The list was asked for, and then the first message arrived.
    func testALateListKeepsWhatWasWrittenMeanwhile() async throws {
        let server = taking()
        let gate = Gate()
        server.list = list()
        server.listGate = gate
        let client = client(server)
        let asked = Task { try await client.askForThreads() }
        while !server.recorded.contains(where: { $0.url.path == HogClient.threadsPath }) { await Task.yield() }
        _ = await client.sendMessage("Hi", in: nil)
        gate.open()
        try await asked.value
        let news = await client.messageNews()
        XCTAssertEqual(news.threads.map(\.id), ["t1"])
        XCTAssertEqual(news.messages["t1"]?.map(\.text), ["Hi"])
        // The next list knows of it. Without it, it was deleted.
        try await client.askForThreads()
        let after = await client.messageNews()
        XCTAssertTrue(after.threads.isEmpty)
    }

    func testReadingAThread() async throws {
        let transport = MockTransport(script: [
            threads(thread("t1", rev: 2, unread: 1, last: told(2, "team", "Which version?"))),
            news(rev: 2, told(1, "customer", "It crashes", clientId: "c1"), told(2, "team", "Which version?")),
            .status(200),
            news(rev: 5, seen: 2, told(2, "team", "", deleted: true), told(3, "team", "What iOS?")),
        ])
        let hub = MessageHub()
        hub.use()
        let client = client(transport, hub: hub)
        try await client.askForThreads()
        XCTAssertEqual(hub.news.unread, 1)
        XCTAssertEqual(hub.news.threads.first?.last.text, "Which version?")
        XCTAssertNil(hub.news.messages["t1"])

        try await client.askForMessages(in: "t1")
        XCTAssertEqual(hub.news.messages["t1"]?.map(\.id), ["c1", "m2"])
        XCTAssertEqual(transport.recorded.last?.json["after"] as? Int, 0)
        XCTAssertEqual(hub.news.unread, 1)

        await client.markMessagesSeen(in: "t1")
        XCTAssertEqual(hub.news.unread, 0)
        XCTAssertEqual(transport.recorded.last?.url.path, "/api/sdk/v1/threads/seen")
        XCTAssertEqual(transport.recorded.last?.json["seq"] as? Int, 2)
        // Once is enough, and it never goes back.
        await client.markMessagesSeen(in: "t1")
        await client.markMessagesSeen(in: "t1", upTo: 1)
        XCTAssertEqual(transport.recorded.count, 3)

        try await client.askForMessages(in: "t1")
        XCTAssertEqual(transport.recorded.last?.json["after"] as? Int, 2)
        XCTAssertEqual(hub.news.messages["t1"]?.map(\.text), ["It crashes", "What iOS?"])
        XCTAssertEqual(hub.news.unread, 1)
    }

    func testAThreadThatWasDeletedLeavesTheList() async throws {
        let transport = MockTransport(script: [
            threads(thread("t1", rev: 1, last: told(1, "customer", "Hi"))), .json(410, "{\"error\":\"gone\"}"),
        ])
        let client = client(transport)
        try await client.askForThreads()
        do {
            try await client.askForMessages(in: "t1")
            XCTFail("found")
        } catch { XCTAssertEqual(error as? MessagesError, .notFound) }
        let news = await client.messageNews()
        XCTAssertTrue(news.threads.isEmpty)
    }

    func testWhatWasSeenWithoutAConnectionIsToldLater() async throws {
        let list = threads(thread("t1", rev: 2, unread: 1, last: told(2, "team", "Hello")))
        let transport = MockTransport(script: [list, .networkError, list, .status(200)])
        let client = client(transport)
        try await client.askForThreads()
        await client.markMessagesSeen(in: "t1")
        try await client.askForThreads()
        XCTAssertEqual(transport.recorded.last?.url.path, "/api/sdk/v1/threads/seen")
        let news = await client.messageNews()
        XCTAssertEqual(news.unread, 0)
    }

    // MARK: When to ask

    func testOnlyAnAppThatShowsMessagesAsksAtStart() async {
        let transport = MockTransport()
        let hub = MessageHub()
        let client = client(transport, hub: hub)
        _ = await client.keysForWriting()
        await client.lookForMessages()
        XCTAssertTrue(transport.recorded.isEmpty)
        await client.startUsingMessages()
        XCTAssertEqual(transport.recorded.map(\.url.path), ["/api/sdk/v1/threads"])
        // The launch and the first "became active" are one.
        await client.lookForMessages()
        XCTAssertEqual(transport.recorded.count, 1)
        clock.value += 3_600
        await client.lookForMessages()
        XCTAssertEqual(transport.recorded.count, 2)
        clock.value += 61 * 86_400
        await client.lookForMessages()
        XCTAssertEqual(transport.recorded.count, 2)
    }

    func testSomebodyWhoNeverWroteCausesNoRequest() async {
        let transport = MockTransport()
        let client = client(transport)
        await client.startUsingMessages()
        await client.identify(userId: "u1")
        await client.startUsingMessages()
        XCTAssertFalse(transport.recorded.contains { $0.url.path.contains("threads") })
    }

    func testALaunchInTheBackgroundDoesNotAsk() async {
        let transport = MockTransport()
        let client = client(transport, isForeground: false)
        _ = await client.keysForWriting()
        await client.startUsingMessages()
        XCTAssertTrue(transport.recorded.isEmpty)
    }

    func testTheUnreadNumberAsAStream() async {
        let hub = MessageHub()
        var numbers = hub.unread().makeAsyncIterator()
        let first = await numbers.next()
        XCTAssertEqual(first, 0)
        let last = ThreadMessage(id: "m1", author: .team, text: "Hi", date: clock.value, state: .sent)
        hub.tell(MessageNews(threads: [MessageThread(id: "t1", unread: 2, last: last)]))
        let second = await numbers.next()
        XCTAssertEqual(second, 2)
    }

    // MARK: Feedback, and leaving

    func testFeedbackCanBeAnswered() async throws {
        let transport = MockTransport(script: [.status(500), .status(500), .status(500), .json(200, "{\"ok\":true,\"id\":\"t1\"}")])
        let client = client(transport)
        let result = await client.sendFeedback(kind: .bug, message: "It crashes", rating: nil, data: nil, metadata: nil)
        XCTAssertEqual(result, .queued)
        let queued = try String(contentsOf: DiskQueue(directory: directory).fileURL, encoding: .utf8)
        let key = try XCTUnwrap(storage.keyOwners?.first?.keys.first)
        XCTAssertFalse(queued.contains(key))
        await client.reset()
        await client.flush()
        let sent = transport.recorded
        XCTAssertEqual(Set(sent.map { $0.headers["X-RevenueHog-Access-Key"] }), [key])
        XCTAssertEqual(Set(sent.map { $0.json["clientId"] as? String }).count, 1)
        XCTAssertEqual((sent[0].json["clientId"] as? String)?.count, 36)
    }

    func testFeedbackWithoutAPlaceForTheKeyArrivesAllTheSame() async {
        let transport = MockTransport()
        let client = TestSupport.makeClient(transport: transport, secureStore: ForgetfulStore())
        let result = await client.sendFeedback(kind: .idea, message: "Dark mode", rating: nil, data: nil, metadata: nil)
        guard case .sent = result else { return XCTFail("\(result)") }
        XCTAssertNil(transport.recorded.last?.headers["X-RevenueHog-Access-Key"])
    }

    func testNothingOfItStaysWithoutTracking() async {
        let client = client(MockTransport(script: [.networkError]))
        _ = await client.sendMessage("Hi", in: nil)
        XCTAssertNotNil(secure.get("rh_message_keys"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: outbox.fileURL.path))
        client.stopSwitch.stop()
        var install = UntrackedInstall(options: Options(logLevel: .silent))
        install.store = store
        install.secureStore = secure
        install.queueDirectory = directory
        install.forgetCapture = {}
        install.erase()
        XCTAssertNil(secure.get("rh_message_keys"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: outbox.fileURL.path))
        guard case .rejected = await client.sendMessage("Hi", in: nil) else { return XCTFail() }
        XCTAssertNil(secure.get("rh_message_keys"))
    }
}

/// Keeps nothing, like a Keychain that refuses.
private final class ForgetfulStore: KeyValueStore {
    func get(_ key: String) -> String? { nil }
    func set(_ value: String?, forKey key: String) {}
}

/// Stores messages like the server.
private final class HookedServer: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var requests: [RecordedRequest] = []
    private var number = 0
    private let thread: String
    var isOffline = false
    var gone: Set<String> = []
    /// What it says about the threads, and what it waits for before it does.
    var list: String?
    var listGate: Gate?
    var onWrite: () -> Void = {}

    init(thread: String) { self.thread = thread }

    var recorded: [RecordedRequest] { lock.withLock { requests } }
    var written: [RecordedRequest] { recorded.filter { $0.url.path == HogClient.writePath } }

    func post(url: URL, body: Data, headers: [String: String]) async throws -> TransportResponse {
        let request = RecordedRequest(url: url, body: body, headers: headers)
        let number = lock.withLock {
            requests.append(request)
            self.number += 1
            return self.number
        }
        if isOffline { throw URLError(.notConnectedToInternet) }
        if url.path == HogClient.threadsPath, let list {
            await listGate?.wait()
            return TransportResponse(status: 200, body: Data(list.utf8))
        }
        guard url.path == HogClient.writePath else { return TransportResponse(status: 200, body: Data()) }
        onWrite()
        let named = request.json["threadId"] as? String
        if let named, gone.contains(named) { return TransportResponse(status: 410, body: Data()) }
        let message: [String: Any] = [
            "id": "m\(number)", "seq": number, "author": "customer", "body": request.json["message"] ?? "",
            "at": "2027-01-02T10:00:00.000Z", "deleted": false, "clientId": request.json["clientId"] ?? "",
        ]
        let answer: [String: Any] = ["ok": true, "threadId": named ?? thread, "replies": true, "message": message]
        return TransportResponse(status: 200, body: try JSONSerialization.data(withJSONObject: answer))
    }

    func get(url: URL, headers: [String: String]) async throws -> TransportResponse {
        TransportResponse(status: 200, body: Data())
    }
}
