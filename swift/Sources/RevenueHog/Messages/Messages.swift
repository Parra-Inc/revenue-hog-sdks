import Foundation

/// A thread as the server tells it.
struct ToldThread: Decodable, Equatable {
    var id: String
    /// Goes up with every change in the thread.
    var rev: Int
    var seenSeq: Int
    var unread: Int
    var last: ToldMessage
}

/// What is known of the messages of the person who uses the app. Only in memory:
/// what the team wrote is nowhere on the device but on the screen.
struct MessageBox {
    /// Whose they are (`HogClient.person`).
    var whose: String?
    var isOn = true
    var replies = false
    var isKnown = false
    var threads: [ToldThread] = []
    var told: [String: [ToldMessage]] = [:]
    var revs: [String: Int] = [:]
    /// The last message of each thread that was on the screen.
    var seen: [String: Int] = [:]
    var renamed: [String: String] = [:]
    /// Accepted and not kept. Whoever wrote them is not told.
    var unkept: [OutgoingMessage] = []
    var asked: Date?
    var hadNoAnswer = false

    /// The ID that the thread has by now.
    func current(_ threadId: String) -> String { renamed.end(of: threadId) }
}

extension [String: String] {
    /// Follows a thread that got its ID, and then perhaps was gone and began anew.
    func end(of id: String) -> String {
        var id = id
        for _ in 0...count { id = self[id] ?? id }
        return id
    }
}

extension HogClient {
    // MARK: - Messages

    static let writePath = "/api/sdk/v1/messages"
    static let threadsPath = "/api/sdk/v1/threads"
    static let newsPath = "/api/sdk/v1/threads/messages"
    static let seenPath = "/api/sdk/v1/threads/seen"

    /// Who asks. The fields every request about messages has.
    private struct Asking: Encodable {
        var bundleId: String
        var platform: String
        var appUserId: String
        var userHash: String?
        var threadId: String?
        var after: Int?
        var seq: Int?
    }

    private struct Writing: Encodable {
        var bundleId: String
        var platform: String
        var appUserId: String
        var anonymousAppUserId: String?
        var userHash: String?
        var clientId: String
        var threadId: String?
        var message: String
        var kind: String?
        var metadata: [String: String]?
    }

    private struct Threads: Decodable {
        var on: Bool
        var replies: Bool
        var threads: [ToldThread]
    }

    private struct News: Decodable {
        var on: Bool
        var replies: Bool
        var rev: Int
        var seenSeq: Int
        var messages: [ToldMessage]
    }

    private struct Stored: Decodable {
        var threadId: String?
        var replies: Bool?
        var message: ToldMessage?
    }

    /// What every good answer has. The page that a company's proxy puts in its place has not.
    private struct Taken: Decodable {
        var ok: Bool
    }

    private func asking(_ threadId: String? = nil, after: Int? = nil, seq: Int? = nil) -> Asking {
        Asking(
            bundleId: device.bundleId, platform: device.platform, appUserId: appUserId, userHash: storage.userHash,
            threadId: threadId, after: after, seq: seq
        )
    }

    // MARK: Keys

    private var myKeys: [String] { storage.keyOwners?[appUserId]?.keys ?? [] }

    /// The keys a request shows, for the one who has the key with this mark. That
    /// need not be the one who uses the app now.
    func keysForRequest(_ mark: String) -> [String] { owner(of: mark)?.keys ?? [] }

    private func owner(of mark: String) -> KeyOwner? {
        storage.keyOwners?.first { $0.keys.contains { AccessKey.mark(of: $0) == mark } }
    }

    /// The keys of whoever is about to write, and a new one if there is none yet.
    /// Empty when the device keeps none. Nobody could read the answer then.
    func keysForWriting() -> [String] {
        let user = appUserId
        let isKept = storage.changeKeyOwners {
            $0.give($0[user]?.keys.isEmpty == false ? [] : [AccessKey.make()], newest: now(), to: user)
        }
        return isKept ? myKeys : []
    }

    /// For the question whether an answer may still come.
    private func noteNewest(_ date: Date) {
        let user = appUserId
        storage.changeKeyOwners { $0.give([], newest: date, to: user) }
    }

    // MARK: Who and what

    /// The anonymous ID stays when a guest signs in, and is another one as soon as
    /// somebody else is here. After a second ID in one go it is only a guess that
    /// this is the same person, and no reason to show what the first one wrote.
    private var person: String { "\(storage.anonymousId) \(guesses)" }

    /// Starts over when somebody else may be here.
    private func sortOut() {
        guard messageBox.whose != person else { return }
        if messageBox.whose != nil { messageHub.forgetDrafts() }
        messageBox = MessageBox(whose: person)
    }

    /// After a login or `reset()`: the screen and the number are about somebody
    /// else, or the same person can see more.
    func messagesMayHaveChangedHands() {
        guard usesMessages else { return }
        messageBox.asked = nil
        tellMessages()
        Task { await lookForMessages() }
    }

    func tellMessages() {
        guard usesMessages, !isRetired, !stopSwitch.isStopped else { return }
        messageHub.tell(messageNews())
    }

    func messageNews() -> MessageNews {
        sortOut()
        let at = now()
        let owner = storage.keyOwners?[appUserId]
        let marks = Set((owner?.keys ?? []).map(AccessKey.mark))
        let box = messageBox
        var waiting: [String: [ThreadMessage]] = [:]
        var sentIds = Set(box.told.values.joined().compactMap(\.clientId))
        for (message, state) in box.unkept.map({ ($0, MessageState.sent) })
            + outbox.load().filter({ marks.contains($0.person) }).map({ ($0, MessageRules.state(of: $0, now: at)) })
        where sentIds.insert(message.clientId).inserted {
            waiting[box.current(message.threadId), default: []].append(
                ThreadMessage(id: message.clientId, author: .customer, text: message.body, date: message.at, state: state)
            )
        }
        var news = MessageNews(isOn: box.isOn, replies: box.replies, isKnown: box.isKnown, hasWritten: owner?.newest != nil, renamed: box.renamed)
        for thread in box.threads {
            let own = waiting.removeValue(forKey: thread.id) ?? []
            let seen = max(thread.seenSeq, box.seen[thread.id] ?? 0)
            let told = box.told[thread.id]
            if let told { news.messages[thread.id] = told.filter { !$0.deleted }.map(\.shown) + own }
            // The list can know of more than was fetched.
            let unread = if let told, box.revs[thread.id] ?? 0 >= thread.rev {
                MessageRules.unread(in: told, seen: seen)
            } else {
                seen >= thread.last.seq ? 0 : thread.unread
            }
            news.threads.append(MessageThread(id: thread.id, unread: unread, last: own.last ?? thread.last.shown))
        }
        for (id, own) in waiting {
            guard let last = own.last else { continue }
            news.threads.append(MessageThread(id: id, unread: 0, last: last))
            news.messages[id] = own
        }
        news.threads.sort { ($0.last.date, $0.id) > ($1.last.date, $1.id) }
        return news
    }

    // MARK: Asking

    /// Whether the app shows messages, or how many are unread. An app that does
    /// neither never asks for news.
    private var usesMessages: Bool { messageHub.isUsed }

    /// Somebody begins to listen to `messageHub`.
    func startUsingMessages() async {
        messageHub.use()
        tellMessages()
        await lookForMessages()
    }

    /// The app was opened. What waits goes out, and if there is a chance of an
    /// answer, the SDK asks once. Nobody else causes a request.
    func lookForMessages() async {
        await waitForFirstUnlock()
        await sendOutboxAgain()
        sortOut()
        let at = now()
        // The launch and the first "became active" arrive together.
        if let asked = messageBox.asked, abs(at.timeIntervalSince(asked)) < 10 { return }
        guard MessageRules.asksAtStart(
            usesMessages: usesMessages, newest: storage.keyOwners?[appUserId]?.newest, now: at
        ), await isForeground() else { return }
        try? await askForThreads()
    }

    /// One question, and what to do with what every answer says.
    private func question<Answer: Decodable>(_ path: String, _ asking: Asking) async throws -> Answer {
        sortOut()
        let whose = messageBox.whose
        messageBox.asked = now()
        let keys = myKeys
        let response = await exchange(path: path, keys: keys) { try? Payloads.encoder.encode(asking) }
        // Somebody else may be here by now, and may not see it.
        guard whose == person else { throw MessagesError.noAnswer }
        let hadNoAnswer = messageBox.hadNoAnswer
        messageBox.hadNoAnswer = response == nil
        switch response?.status {
        case .some(200..<300):
            guard let answer = try? Self.messageDecoder.decode(Answer.self, from: response?.body ?? Data()) else {
                throw MessagesError.noAnswer
            }
            // There is a connection again.
            if hadNoAnswer { Task { await sendOutboxAgain() } }
            return answer
        case 403:
            (messageBox.isOn, messageBox.isKnown) = (false, true)
            noteOff(response)
            tellMessages()
            throw MessagesError.notFound
        case 410:
            throw MessagesError.notFound
        default:
            if let status = response?.status { log.warn("\(status) from \(path)") }
            throw MessagesError.noAnswer
        }
    }

    private func noteOff(_ response: TransportResponse?) {
        struct Answer: Decodable { var reason: String? }
        let reason = response.flatMap { try? JSONDecoder().decode(Answer.self, from: $0.body) }?.reason
        log.warn("messages are off for this app: \(reason ?? "no reason given"). They are switched on in the dashboard")
    }

    /// The threads of the person who uses the app.
    func askForThreads() async throws {
        sortOut()
        let asked = Set(messageBox.threads.map(\.id))
        let answer: Threads
        do {
            answer = try await question(Self.threadsPath, asking())
        } catch MessagesError.notFound {
            // Off, and nothing to read.
            return
        }
        (messageBox.isOn, messageBox.replies, messageBox.isKnown) = (answer.on, answer.replies, true)
        messageBox.threads = MessageRules.list(messageBox.threads, with: answer.threads, asked: asked)
        if let newest = answer.threads.map(\.last.at).max() { noteNewest(newest) }
        tellMessages()
        for thread in answer.threads { await repeatSeen(thread.id, server: thread.seenSeq) }
    }

    /// What is new in a thread. Everything, the first time.
    func askForMessages(in threadId: String) async throws {
        let id = messageBox.current(threadId)
        guard !OutgoingMessage.isNew(id) else { return }
        let answer: News
        do {
            answer = try await question(Self.newsPath, asking(id, after: messageBox.revs[id] ?? 0))
        } catch MessagesError.notFound {
            // Deleted, or never theirs.
            if messageBox.isOn {
                messageBox.threads.removeAll { $0.id == id }
                messageBox.told[id] = nil
                messageBox.revs[id] = nil
                tellMessages()
            }
            throw MessagesError.notFound
        }
        (messageBox.isOn, messageBox.replies, messageBox.isKnown) = (answer.on, answer.replies, true)
        learn(answer.messages, in: id, rev: answer.rev, seen: answer.seenSeq)
        messageBox.revs[id] = max(messageBox.revs[id] ?? 0, answer.rev)
        if let newest = answer.messages.last?.at { noteNewest(newest) }
        tellMessages()
        await repeatSeen(id, server: answer.seenSeq)
    }

    /// Puts messages where they belong, and the thread into the list.
    private func learn(_ messages: [ToldMessage], in id: String, rev: Int?, seen: Int?) {
        let told = MessageRules.merged(messageBox.told[id] ?? [], with: messages)
        messageBox.told[id] = told
        guard let last = told.last(where: { !$0.deleted }) else { return }
        let old = messageBox.threads.first { $0.id == id }
        let seen = max(old?.seenSeq ?? 0, seen ?? 0)
        let new = ToldThread(
            id: id, rev: max(old?.rev ?? 0, rev ?? 0), seenSeq: seen,
            unread: MessageRules.unread(in: told, seen: seen), last: last
        )
        messageBox.threads.removeAll { $0.id == id }
        messageBox.threads.append(new)
    }

    /// The person saw the thread up to the message with this number, or up to the
    /// newest one that is known.
    func markMessagesSeen(in threadId: String, upTo number: Int? = nil) async {
        sortOut()
        let id = messageBox.current(threadId)
        let newest = messageBox.told[id]?.last?.seq ?? messageBox.threads.first { $0.id == id }?.last.seq
        guard let seq = number ?? newest, seq > messageBox.seen[id] ?? 0 else { return }
        messageBox.seen[id] = seq
        tellMessages()
        let server = messageBox.threads.first { $0.id == id }?.seenSeq ?? 0
        await repeatSeen(id, server: server)
    }

    /// Tells the server how far the person has read, unless it knows. What does not
    /// get there goes along with the next question.
    private func repeatSeen(_ id: String, server: Int) async {
        guard let seq = messageBox.seen[id], seq > server else { return }
        let asking = asking(id, seq: seq)
        let whose = messageBox.whose
        let response = await exchange(path: Self.seenPath, keys: myKeys) { try? Payloads.encoder.encode(asking) }
        guard let status = response?.status, (200..<300).contains(status), whose == messageBox.whose,
              let index = messageBox.threads.firstIndex(where: { $0.id == id })
        else { return }
        messageBox.threads[index].seenSeq = max(messageBox.threads[index].seenSeq, seq)
    }

    // MARK: Writing

    /// Writes a message down and tries to send it. Nil as `threadId` begins a new
    /// thread.
    func sendMessage(_ text: String, in threadId: String?, kind: FeedbackKind? = nil) async -> SendMessageResult {
        let message: OutgoingMessage
        switch writeMessage(text, in: threadId, kind: kind) {
        case .success(let written): message = written
        case .failure(let refusal): return .rejected(reason: refusal.reason)
        }
        await sendOutbox()
        guard let left = outbox.load().first(where: { $0.clientId == message.clientId }) else {
            return .sent(threadId: messageBox.current(message.threadId))
        }
        return left.isStopped ? .rejected(reason: "the server does not take it") : .queued(threadId: left.threadId)
    }

    struct Refusal: Error { var reason: String }

    /// The first half of `sendMessage`. It waits for nothing, and from here on the
    /// message is on the screen.
    func writeMessage(
        _ text: String, in threadId: String?, kind: FeedbackKind?
    ) -> Result<OutgoingMessage, Refusal> {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return refuse("the message is empty") }
        // The server counts like this, and an emoji is more than one.
        guard body.utf16.count <= MessageRules.mostCharacters else {
            return refuse("the message is too long (max \(MessageRules.mostCharacters))")
        }
        sortOut()
        guard let key = keysForWriting().first else { return refuse("the device keeps no key for the answer") }
        let clientId = UUID().uuidString.lowercased()
        let message = OutgoingMessage(
            clientId: clientId, body: body,
            threadId: threadId.map(messageBox.current) ?? OutgoingMessage.newThread(clientId),
            person: AccessKey.mark(of: key), kind: kind?.rawValue, metadata: deviceContext, at: now(), since: now()
        )
        var hasRoom = true
        let isKept = outbox.change { messages in
            hasRoom = messages.filter { $0.person == message.person }.count < MessageRules.mostOutgoing
            if hasRoom { messages.append(message) }
        }
        guard isKept, hasRoom else {
            return refuse(hasRoom ? "the message could not be written down" : "too many messages are waiting")
        }
        tellMessages()
        return .success(message)
    }

    private func refuse(_ reason: String) -> Result<OutgoingMessage, Refusal> {
        log.warn("sendMessage: \(reason)")
        return .failure(Refusal(reason: reason))
    }

    /// The same as with feedback, for the one who answers.
    private var deviceContext: [String: String] {
        [
            "osVersion": device.osVersion, "deviceModel": device.deviceModel, "locale": device.locale,
            "appVersion": device.appVersion,
        ].compactMapValues { $0 }
    }

    /// The person tapped on a message that did not arrive.
    func sendMessageAnew(_ clientId: String) async {
        changeOutgoing { $0.clientId == clientId ? MessageRules.anew($0, now: self.now()) : $0 }
        tellMessages()
        await sendOutbox()
    }

    /// The person gave up a message that did not arrive.
    func dropMessage(_ clientId: String) {
        outbox.change { $0.removeAll { $0.clientId == clientId } }
        tellMessages()
    }

    private func changeOutgoing(_ change: (OutgoingMessage) -> OutgoingMessage) {
        outbox.change { $0 = $0.map(change) }
    }

    /// Another round for everything that waits, whoever wrote it.
    func sendOutboxAgain() async {
        let at = now()
        guard isUnlocked(), !outbox.load().isEmpty else { return }
        changeOutgoing { MessageRules.again($0, now: at) }
        tellMessages()
        await sendOutbox()
    }

    /// Sends what is due. Whoever comes while that is under way waits for it, and
    /// for another pass that has what they wrote.
    func sendOutbox() async {
        if let running = outboxTask {
            sendsOnceMore = true
            return await running.value
        }
        let task = Task {
            repeat {
                sendsOnceMore = false
                await passOutbox()
            } while sendsOnceMore
            outboxTask = nil
        }
        outboxTask = task
        await task.value
    }

    private func passOutbox() async {
        nextOutboxTry?.cancel()
        nextOutboxTry = nil
        var tries: [String: Int] = [:]
        while !isRetired, !stopSwitch.isStopped, let message = MessageRules.next(of: outbox.load(), now: now()) {
            // A thread that is gone costs a second try. Anything beyond is an
            // error, and so is a file that does not change. The same message
            // would go out forever, so it waits for the next start of the app.
            tries[message.clientId, default: 0] += 1
            guard tries[message.clientId, default: 0] <= 2, await sendOut(message) else { return tellMessages() }
            tellMessages()
        }
        tellMessages()
        tryOutboxLater()
    }

    private func tryOutboxLater() {
        guard !isRetired, let due = MessageRules.first(of: outbox.load()).compactMap(MessageRules.due).min() else { return }
        let seconds = min(max(due.timeIntervalSince(now()), 0.5), 3_600)
        nextOutboxTry = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            guard !Task.isCancelled else { return }
            await self?.sendOutbox()
        }
    }

    /// Returns false when the outbox could not be changed after that, and the same
    /// message would be next again.
    private func sendOut(_ message: OutgoingMessage) async -> Bool {
        guard let owner = owner(of: message.person) else {
            guard storage.keyOwners != nil else {
                // The Keychain cannot be read now.
                return outbox.change { messages in
                    for index in messages.indices where messages[index].person == message.person {
                        messages[index].rests = true
                    }
                }
            }
            // The key is lost, as on a phone that was set up from a backup. So nobody
            // would see the message again, or the answer.
            log.warn("a message is dropped, because its key is not there any more")
            return outbox.change { $0.removeAll { $0.person == message.person } }
        }
        let isHere = owner.id == appUserId
        let isNew = OutgoingMessage.isNew(message.threadId)
        let writing = Writing(
            bundleId: device.bundleId, platform: device.platform, appUserId: owner.id,
            anonymousAppUserId: isHere ? proof : nil, userHash: isHere ? storage.userHash : nil,
            clientId: message.clientId, threadId: isNew ? nil : message.threadId, message: message.body,
            kind: isNew ? message.kind : nil, metadata: isNew ? message.metadata : nil
        )
        requestTookOff()
        let response = await exchange(path: Self.writePath, keys: owner.keys) { try? Payloads.encoder.encode(writing) }
        requestLanded()
        let stored = response.flatMap { try? Self.messageDecoder.decode(Stored.self, from: $0.body) }
        let isOurs = response.flatMap { try? Self.messageDecoder.decode(Taken.self, from: $0.body) }?.ok == true
        // Without a word of ours nobody has it, whatever the status says.
        let status = response.flatMap { (200..<300).contains($0.status) && !isOurs ? nil : $0.status }
        let answer = MessageRules.answer(
            status: status, hasMessage: stored?.message != nil, retryAfter: response?.retryAfter
        )
        let at = now()
        let isWritten = outbox.change { messages in
            guard let index = messages.firstIndex(where: { $0.clientId == message.clientId }) else { return }
            if let next = MessageRules.after(answer, messages[index], now: at) {
                messages[index] = next
            } else {
                messages.remove(at: index)
            }
            for index in messages.indices where messages[index].person == message.person {
                switch answer {
                case .off: messages[index].rests = true
                // All of them go on together in the new one.
                case .gone where messages[index].threadId == message.threadId:
                    messages[index].threadId = OutgoingMessage.newThread(message.clientId)
                case .stored where messages[index].threadId == message.threadId:
                    messages[index].threadId = stored?.threadId ?? message.threadId
                default: break
                }
            }
        }
        sortOut()
        if isHere, owner.id == appUserId { learn(from: answer, stored, about: message) }
        switch answer {
        case .stored, .accepted: log.debug("a message arrived")
        case .off: noteOff(response)
        case .gone: log.info("the thread of a message is gone, so it begins a new one")
        case .later: log.debug("a message waits: \(response.map { String($0.status) } ?? "no connection")")
        case .refused: log.error("\(response?.status ?? 0) from \(Self.writePath), a message was not taken")
        }
        return isWritten
    }

    private func learn(from answer: MessageRules.Answer, _ stored: Stored?, about message: OutgoingMessage) {
        switch answer {
        case .stored:
            guard let id = stored?.threadId, let told = stored?.message else { return }
            messageBox.isOn = true
            messageBox.replies = stored?.replies ?? messageBox.replies
            if id != message.threadId { messageBox.renamed[message.threadId] = id }
            // The rest of a thread that was not opened yet is still to be asked
            // for, so its `rev` stays behind.
            if messageBox.told[id] != nil || OutgoingMessage.isNew(message.threadId) {
                learn([told], in: id, rev: nil, seen: nil)
            } else if let index = messageBox.threads.firstIndex(where: { $0.id == id }) {
                messageBox.threads[index].last = told
            }
        case .accepted:
            messageBox.unkept.append(message)
        case .off:
            (messageBox.isOn, messageBox.isKnown) = (false, true)
        case .gone:
            messageBox.threads.removeAll { $0.id == message.threadId }
            messageBox.told[message.threadId] = nil
            messageBox.renamed[message.threadId] = OutgoingMessage.newThread(message.clientId)
        case .later, .refused:
            break
        }
    }

    static let messageDecoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let text = try decoder.singleValueContainer().decode(String.self)
            for options in [[.withInternetDateTime, .withFractionalSeconds], [.withInternetDateTime]] as [ISO8601DateFormatter.Options] {
                let formatter = ISO8601DateFormatter()
                formatter.formatOptions = options
                if let date = formatter.date(from: text) { return date }
            }
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "no date"))
        }
        return decoder
    }()
}

extension ToldMessage {
    var shown: ThreadMessage {
        ThreadMessage(
            id: clientId ?? id, author: author == .customer ? .customer : .team, text: body, date: at, state: .sent,
            number: seq
        )
    }
}
