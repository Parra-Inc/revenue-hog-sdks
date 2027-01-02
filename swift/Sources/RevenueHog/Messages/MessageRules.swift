import CryptoKit
import Foundation

/// The keys that open the messages of one person on this device. The server
/// shows a message to whoever has the key it was written with, and a user ID
/// alone opens nothing, because anybody can send one.
struct KeyOwner: Codable, Equatable {
    /// The user ID, or the anonymous one of somebody who has not signed in.
    var id: String
    /// The first one is for what is written next.
    var keys: [String]
    /// When the last message came or went, as far as this device knows.
    var newest: Date?
}

extension Array where Element == KeyOwner {
    /// As many as a request may show.
    static var mostKeys: Int { 5 }
    /// People who wrote on one device. The ones who did so the longest ago go.
    static var mostOwners: Int { 20 }

    subscript(id: String) -> KeyOwner? { first { $0.id == id } }

    mutating func give(_ keys: [String], newest: Date?, to id: String) {
        var owner = self[id] ?? KeyOwner(id: id, keys: [])
        for key in keys where !owner.keys.contains(key) { owner.keys.append(key) }
        // The one that writes stays, and the oldest of the others go.
        if owner.keys.count > Self.mostKeys { owner.keys.removeSubrange(1...(owner.keys.count - Self.mostKeys)) }
        owner.newest = [owner.newest, newest].compactMap { $0 }.max()
        removeAll { $0.id == id }
        append(owner)
        if count > Self.mostOwners { removeFirst(count - Self.mostOwners) }
    }

    /// Somebody has another ID from now on: a guest who signs in. What they wrote
    /// goes with them, next to what the new ID has written here before. Nothing
    /// stays under the old one, which may be the ID that the app gives to
    /// everybody who has not signed in on this device. Except for the keys in
    /// `staying`, which are somebody's who may be another person.
    mutating func hand(from old: String, to new: String, staying: Set<String> = []) {
        guard old != new, let index = firstIndex(where: { $0.id == old }) else { return }
        let owner = self[index]
        let moving = owner.keys.filter { !staying.contains($0) }
        if moving.count == owner.keys.count { remove(at: index) } else { self[index].keys.removeAll(where: moving.contains) }
        if !moving.isEmpty || staying.isEmpty { give(moving, newest: owner.newest, to: new) }
    }
}

enum AccessKey {
    /// 32 random bytes, which are 43 characters.
    static func make() -> String { base64url((0..<32).map { _ in UInt8.random(in: .min ... .max) }) }

    /// Names a key in a file without giving it away.
    static func mark(of key: String) -> String { String(base64url(SHA256.hash(data: Data(key.utf8))).prefix(16)) }

    private static func base64url(_ bytes: some Sequence<UInt8>) -> String {
        Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

/// A message on its way. It is written down before it is sent, and it leaves the
/// file when the server has it.
struct OutgoingMessage: Codable, Equatable, Identifiable {
    /// Made here. The server stores the same one once, however often it arrives.
    var clientId: String
    var body: String
    /// The thread it belongs to. `new:` and the `clientId` of the first message
    /// as long as the server does not know the thread.
    var threadId: String
    /// Who wrote it: the mark of their key (`AccessKey.mark`). The key goes with
    /// them when a guest signs in, and so does the message.
    var person: String
    var kind: String?
    var metadata: [String: String]?
    /// When it was written, by the clock of this device.
    var at: Date
    /// When the sending began, for the week after which it ends.
    var since: Date
    /// How often it failed in this round.
    var tries = 0
    /// The pause between two tries.
    var pausesUntil: Date?
    /// The round is over. The next start of the app begins another one.
    var rests = false
    /// What the server asked for. Nothing makes that shorter.
    var notBefore: Date?
    /// Only the person starts it again.
    var isStopped = false

    var id: String { clientId }

    static func newThread(_ clientId: String) -> String { "new:" + clientId }
    static func isNew(_ threadId: String) -> Bool { threadId.hasPrefix("new:") }
}

/// What a message is for the one who wrote it.
public enum MessageState: String, Sendable {
    /// The team has it.
    case sent
    case sending
    /// It did not arrive yet. The SDK goes on trying when the app is opened.
    case waiting
    /// It did not arrive, and the SDK stopped trying.
    case notSent
}

/// What the three SDKs do alike with messages. Their tests run the same cases
/// (`docs/messages.json`).
enum MessageRules {
    /// The server takes no longer one.
    static let mostCharacters = 5_000
    /// More than these do not wait on the device.
    static let mostOutgoing = 50
    /// Between the tries of one round.
    static let pauses: [TimeInterval] = [2, 10, 60]
    static let triesFor: TimeInterval = 7 * 86_400

    /// What the server said about a message.
    enum Answer: Equatable {
        case stored
        /// Nobody gets to see it, and the writer is not told.
        case accepted
        /// The app takes no messages.
        case off
        /// There is no such thread for this device.
        case gone
        /// Nobody answered, or not now.
        case later(TimeInterval?)
        /// It will never be taken.
        case refused
    }

    static func answer(status: Int?, hasMessage: Bool = false, retryAfter: TimeInterval? = nil) -> Answer {
        switch status {
        case nil: return .later(nil)
        case .some(200..<300): return hasMessage ? .stored : .accepted
        case 403: return .off
        case 410: return .gone
        case 429: return .later(retryAfter)
        case .some(500..<600): return .later(retryAfter)
        default: return .refused
        }
    }

    /// The message after that answer. Nil when it is done.
    static func after(_ answer: Answer, _ message: OutgoingMessage, now: Date) -> OutgoingMessage? {
        var next = message
        next.pausesUntil = nil
        switch answer {
        case .stored, .accepted:
            return nil
        case .gone:
            next.threadId = OutgoingMessage.newThread(message.clientId)
        case .off:
            next.rests = true
        case .refused:
            next.isStopped = true
        case .later(let seconds?):
            next.notBefore = now.addingTimeInterval(seconds)
        case .later(nil):
            next.tries += 1
            if next.tries <= pauses.count {
                next.pausesUntil = now.addingTimeInterval(pauses[next.tries - 1])
            } else {
                next.rests = true
            }
        }
        return next
    }

    /// The app was opened, or the server can be reached again: another round.
    static func again(_ message: OutgoingMessage, now: Date) -> OutgoingMessage {
        guard !message.isStopped else { return message }
        var next = message
        if now.timeIntervalSince(message.since) > triesFor {
            next.isStopped = true
        } else {
            (next.tries, next.rests, next.pausesUntil) = (0, false, nil)
        }
        return next
    }

    /// The person wants it sent after all.
    static func anew(_ message: OutgoingMessage, now: Date) -> OutgoingMessage {
        var next = message
        (next.since, next.isStopped) = (now, false)
        return again(next, now: now)
    }

    static func state(of message: OutgoingMessage, now: Date) -> MessageState {
        if message.isStopped { return .notSent }
        return message.rests || (message.notBefore ?? now) > now ? .waiting : .sending
    }

    /// When it may go out. Nil when nothing but another round brings it back.
    static func due(_ message: OutgoingMessage) -> Date? {
        guard !message.isStopped, !message.rests else { return nil }
        return max(message.pausesUntil ?? .distantPast, message.notBefore ?? .distantPast)
    }

    /// The message of each thread that goes first. Within a thread they keep their
    /// order, and one that was given up holds up nobody.
    static func first(of outbox: [OutgoingMessage]) -> [OutgoingMessage] {
        var threads: Set<String> = []
        return outbox.filter { !$0.isStopped && threads.insert($0.person + "\n" + $0.threadId).inserted }
    }

    /// The message that goes out now.
    static func next(of outbox: [OutgoingMessage], now: Date) -> OutgoingMessage? {
        first(of: outbox).first { due($0).map { $0 <= now } ?? false }
    }

    /// What is there after an answer with news. A message that changed replaces
    /// the one with its number, and the number is the order.
    static func merged(_ known: [ToldMessage], with news: [ToldMessage]) -> [ToldMessage] {
        var bySeq = Dictionary(known.map { ($0.seq, $0) }) { _, later in later }
        for message in news { bySeq[message.seq] = message }
        return bySeq.values.sorted { $0.seq < $1.seq }
    }

    /// The list of threads after an answer. `asked` are the ones that were known when
    /// the question went out. What came since then is newer than the answer, and a
    /// thread that began since then is not missing because it was deleted.
    static func list(_ mine: [ToldThread], with told: [ToldThread], asked: Set<String>) -> [ToldThread] {
        let known = Dictionary(mine.map { ($0.id, $0) }) { first, _ in first }
        let named = Set(told.map(\.id))
        return told.map { thread in
            guard let own = known[thread.id], (own.rev, own.last.seq) > (thread.rev, thread.last.seq) else { return thread }
            return own
        } + mine.filter { !named.contains($0.id) && !asked.contains($0.id) }
    }

    /// How many messages of the team were never on the screen.
    static func unread(in messages: [ToldMessage], seen: Int) -> Int {
        messages.filter { $0.author == .team && !$0.deleted && $0.seq > seen }.count
    }

    /// Seconds until the open screen asks again. `quiet` is how long ago it was
    /// opened, or the last message came or went.
    static func pause(quiet: TimeInterval) -> TimeInterval {
        if quiet < 30 { return 3 }
        return quiet < 120 ? 10 : 30
    }

    static let asksFor: TimeInterval = 60 * 86_400

    /// Whether the start of the app is worth a question: the app shows messages
    /// or their number, and this person has written in the last 60 days, or got
    /// an answer. Everybody else never asks.
    static func asksAtStart(usesMessages: Bool, newest: Date?, now: Date) -> Bool {
        guard usesMessages, let newest else { return false }
        return now.timeIntervalSince(newest) < asksFor
    }
}

/// A message as the server tells it.
struct ToldMessage: Codable, Equatable {
    enum Author: String, Codable { case customer, team }

    var id: String
    /// Its number in the thread.
    var seq: Int
    var author: Author
    var body: String
    var at: Date
    /// The team took it back, and the text is gone.
    var deleted = false
    /// The ID that the device gave it, for its own messages.
    var clientId: String?
}
