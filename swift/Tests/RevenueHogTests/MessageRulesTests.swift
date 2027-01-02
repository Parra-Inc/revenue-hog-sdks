import XCTest
@testable import RevenueHog

/// The cases every SDK runs (`docs/messages.json`).
final class MessageRulesTests: XCTestCase {
    private struct Cases: Decodable {
        struct Limits: Decodable {
            var characters, outgoing, keys: Int
            var pauses: [TimeInterval]
            var triesFor, asksFor: TimeInterval
        }
        struct Keys: Decodable {
            struct Step: Decodable {
                var `do`: String
                var id: String?
                var isGuest: Bool?
                var after: TimeInterval?
                var keys: [String]
            }
            var `case`: String
            var steps: [Step]
        }
        struct Sending: Decodable {
            struct Step: Decodable {
                var at: TimeInterval
                var status: Int?
                var message: Bool?
                var retryAfter: TimeInterval?
                var opened, tapped, opensNew: Bool?
                var state: String?
                var next: TimeInterval?
            }
            var `case`: String
            var steps: [Step]
        }
        struct Order: Decodable {
            struct Waiting: Decodable {
                var id, thread: String
                var person: String?
                var rests, stopped: Bool?
            }
            var `case`: String
            var outbox: [Waiting]
            var next: String?
        }
        struct News: Decodable {
            struct Told: Decodable {
                var seq: Int
                var author: ToldMessage.Author
                var body: String
                var deleted: Bool?

                var message: ToldMessage {
                    ToldMessage(
                        id: "m\(seq)", seq: seq, author: author, body: body, at: Date(timeIntervalSince1970: 0),
                        deleted: deleted ?? false
                    )
                }
            }
            var `case`: String
            var known, news: [Told]
            var shown: [String]
            var seen, unread: Int
        }
        struct Pause: Decodable { var quiet, pause: TimeInterval }
        struct Asks: Decodable {
            var `case`: String
            var uses: Bool
            var newest: TimeInterval?
            var asks: Bool
        }

        var limits: Limits
        var keys: [Keys]
        var outbox: [Sending]
        var order: [Order]
        var news: [News]
        var pauses: [Pause]
        var asksAtStart: [Asks]
    }

    private let start = TestSupport.date("2027-01-02T10:00:00Z")

    private func cases() throws -> Cases {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../docs/messages.json").standardizedFileURL
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: file))
    }

    private func message(_ id: String = "a", thread: String = "t1", person: String = "u1") -> OutgoingMessage {
        OutgoingMessage(clientId: id, body: "Hi", threadId: thread, person: person, at: start, since: start)
    }

    func testTheLimits() throws {
        let limits = try cases().limits
        XCTAssertEqual(MessageRules.mostCharacters, limits.characters)
        XCTAssertEqual(MessageRules.mostOutgoing, limits.outgoing)
        XCTAssertEqual([KeyOwner].mostKeys, limits.keys)
        XCTAssertEqual(MessageRules.pauses, limits.pauses)
        XCTAssertEqual(MessageRules.triesFor, limits.triesFor)
        XCTAssertEqual(MessageRules.asksFor, limits.asksFor)
    }

    /// Runs them through the real logins, which decide who somebody is.
    func testWhoseKeysARequestShows() async throws {
        let cases = try cases().keys
        XCTAssertGreaterThan(cases.count, 6)
        for one in cases {
            let clock = Clock(start)
            let client = TestSupport.makeClient(transport: MockTransport(), now: { clock.value })
            var names: [String: String] = [:]
            for (index, step) in one.steps.enumerated() {
                clock.value += step.after ?? 0
                switch step.do {
                case "write": _ = await client.keysForWriting()
                case "reset": await client.reset()
                case "login":
                    _ = await client.logIn(
                        try XCTUnwrap(step.id), guest: step.isGuest.map(Guest.init), at: clock.value
                    )
                default: XCTFail("\(one.case): \(step.do)")
                }
                let user = await client.appUserId
                let keys = await client.storage.keyOwners?[user]?.keys ?? []
                for key in keys where names[key] == nil { names[key] = "k\(names.count + 1)" }
                XCTAssertEqual(keys.map { names[$0] }, step.keys, "\(one.case), step \(index + 1)")
            }
        }
    }

    func testSending() throws {
        let cases = try cases().outbox
        XCTAssertGreaterThan(cases.count, 8)
        for one in cases {
            var message: OutgoingMessage? = message()
            for (index, step) in one.steps.enumerated() {
                let name = "\(one.case), step \(index + 1)"
                let now = start.addingTimeInterval(step.at)
                let before = try XCTUnwrap(message, name)
                if step.opened == true {
                    message = MessageRules.again(before, now: now)
                } else if step.tapped == true {
                    message = MessageRules.anew(before, now: now)
                } else {
                    XCTAssertLessThanOrEqual(try XCTUnwrap(MessageRules.due(before), name), now, name)
                    let answer = MessageRules.answer(
                        status: step.status, hasMessage: step.message ?? false, retryAfter: step.retryAfter
                    )
                    message = MessageRules.after(answer, before, now: now)
                }
                XCTAssertEqual(message.map { MessageRules.state(of: $0, now: now).rawValue }, step.state, name)
                XCTAssertEqual(message?.threadId == "new:a", step.opensNew == true || (message != nil && before.threadId == "new:a"), name)
                // "At once" is any time that is over.
                let due = message.flatMap(MessageRules.due).map { max($0, now).timeIntervalSince(start) }
                XCTAssertEqual(due, step.next, name)
            }
        }
    }

    func testTheOrder() throws {
        let cases = try cases().order
        XCTAssertGreaterThan(cases.count, 5)
        for one in cases {
            let outbox = one.outbox.map { waiting in
                var message = message(waiting.id, thread: waiting.thread, person: waiting.person ?? "u1")
                message.rests = waiting.rests ?? false
                message.isStopped = waiting.stopped ?? false
                return message
            }
            XCTAssertEqual(MessageRules.next(of: outbox, now: start)?.clientId, one.next, one.case)
        }
    }

    func testNews() throws {
        let cases = try cases().news
        XCTAssertGreaterThan(cases.count, 3)
        for one in cases {
            let all = MessageRules.merged(one.known.map(\.message), with: one.news.map(\.message))
            XCTAssertEqual(all.filter { !$0.deleted }.map(\.body), one.shown, one.case)
            XCTAssertEqual(MessageRules.unread(in: all, seen: one.seen), one.unread, one.case)
        }
    }

    func testHowOftenTheScreenAsks() throws {
        let cases = try cases().pauses
        XCTAssertGreaterThan(cases.count, 5)
        for one in cases { XCTAssertEqual(MessageRules.pause(quiet: one.quiet), one.pause, "\(one.quiet)") }
    }

    func testWhetherTheStartOfTheAppAsks() throws {
        let cases = try cases().asksAtStart
        XCTAssertGreaterThan(cases.count, 4)
        for one in cases {
            XCTAssertEqual(
                MessageRules.asksAtStart(
                    usesMessages: one.uses, newest: one.newest.map(start.addingTimeInterval), now: start
                ),
                one.asks, one.case
            )
        }
    }

    func testAKeyIs32RandomBytes() {
        let keys = (0..<50).map { _ in AccessKey.make() }
        XCTAssertEqual(Set(keys).count, 50)
        for key in keys {
            XCTAssertNotNil(key.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression), key)
            XCTAssertEqual(AccessKey.mark(of: key).count, 16)
            XCTAssertFalse(key.contains(AccessKey.mark(of: key)))
        }
    }

    func testOnlySoManyPeopleAndKeysAreKept() {
        var owners: [KeyOwner] = []
        for n in 1...25 { owners.give(["k\(n)"], newest: nil, to: "u\(n)") }
        XCTAssertEqual(owners.map(\.id), (6...25).map { "u\($0)" })
        owners.give((1...9).map { "x\($0)" }, newest: nil, to: "u25")
        XCTAssertEqual(owners["u25"]?.keys, ["k25", "x1", "x2", "x3", "x4"])
    }
}
