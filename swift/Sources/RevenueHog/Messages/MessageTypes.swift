import Foundation
#if canImport(SwiftUI)
import SwiftUI
#endif

/// One subject between the person and the team. A person can have several.
public struct MessageThread: Identifiable, Equatable, Sendable {
    /// Begins with `new:` until the first message has arrived.
    public var id: String
    /// How many messages of the team were never on the screen.
    public var unread: Int
    /// The newest message. The server sends the first 300 characters of it.
    public var last: ThreadMessage
}

/// A message of the person or of the team.
public struct ThreadMessage: Identifiable, Equatable, Sendable {
    public enum Author: String, Sendable {
        /// The person who uses the app.
        case customer
        case team
    }

    /// Stays the same while the message is being sent.
    public var id: String
    public var author: Author
    public var text: String
    public var date: Date
    /// `.sent` for what the team wrote.
    public var state: MessageState
    /// Its place in the thread, once the server has it.
    var number: Int?
}

/// What the app decides about `MessagesView` and `presentMessages(options:)`.
public struct MessagesOptions: Equatable, Sendable {
    /// Above the screen. "Messages" in the person's language if left out.
    public var title: String?
    /// Above the first message.
    public var greeting: String?
    /// One sentence under the text field, such as "We usually answer within a day."
    /// Left out while nobody can answer in the app.
    public var note: String?
    /// Lets the person say whether the first message is a question, a problem, an
    /// idea or praise.
    public var asksForKind: Bool
    #if canImport(SwiftUI)
    /// The color of the buttons and of the person's own messages. `MessagesView` has
    /// the one of the view around it, and the sheet the one of your app's window. A
    /// `.tint` inside your SwiftUI views does not reach a sheet.
    public var tint: Color?
    #endif

    public init(title: String? = nil, greeting: String? = nil, note: String? = nil, asksForKind: Bool = false) {
        self.title = title
        self.greeting = greeting
        self.note = note
        self.asksForKind = asksForKind
    }
}

/// Outcome of `RevenueHog.sendMessage`. Never thrown, always returned.
public enum SendMessageResult: Equatable, Sendable {
    /// The team has it.
    case sent(threadId: String)
    /// It is written down, and the SDK goes on trying.
    case queued(threadId: String)
    /// It will not arrive. Nothing is tried again by itself.
    case rejected(reason: String)
}

public enum MessagesError: Error, Equatable, Sendable {
    /// The SDK is not configured, or off for this launch, or the device was not
    /// unlocked yet.
    case notRunning
    /// The server did not answer.
    case noAnswer
    /// This person has no such thread.
    case notFound
}

/// What the app shows of the messages, and all it has to know.
struct MessageNews: Equatable, Sendable {
    /// The app takes new messages.
    var isOn = true
    /// Somebody can answer in the thread.
    var replies = false
    /// The server has answered since the app was started.
    var isKnown = false
    /// This person has written from this device, or got an answer.
    var hasWritten = false
    /// The one with the newest message first.
    var threads: [MessageThread] = []
    /// By thread, as far as they were asked for.
    var messages: [String: [ThreadMessage]] = [:]
    /// Threads that have another ID since their first message arrived.
    var renamed: [String: String] = [:]
    /// Another number means that somebody else may be here, so a screen begins anew.
    var person = 0

    var unread: Int { threads.reduce(0) { $0 + $1.unread } }
}

/// Tells everybody who listens what is new. It outlives the client, because an
/// app may call `configure()` again while a screen is open.
final class MessageHub: @unchecked Sendable {
    static let shared = MessageHub()

    private let lock = NSLock()
    private var latest = MessageNews()
    private var listeners: [UUID: AsyncStream<MessageNews>.Continuation] = [:]
    private var used = false
    private var drafts: [String: String] = [:]
    private var person = 0

    /// What somebody has typed and not sent, by thread, for when the screen is
    /// opened again. Gone with the person and with the app.
    subscript(draft thread: String) -> String {
        get { lock.withLock { drafts[thread] ?? "" } }
        set { lock.withLock { drafts[thread] = newValue.isEmpty ? nil : newValue } }
    }

    /// Somebody else may be here. The next news says so.
    func startOver() {
        lock.withLock {
            drafts = [:]
            person += 1
        }
    }

    /// Whether the app has shown messages, or their number, since it was started.
    var isUsed: Bool { lock.withLock { used } }

    func use() { lock.withLock { used = true } }

    var news: MessageNews { lock.withLock { latest } }

    func tell(_ news: MessageNews) {
        lock.withLock {
            var news = news
            news.person = person
            guard news != latest else { return }
            latest = news
            for listener in listeners.values { listener.yield(news) }
        }
    }

    /// Begins with what is known now.
    func listen() -> AsyncStream<MessageNews> {
        let (stream, listener) = AsyncStream.makeStream(of: MessageNews.self, bufferingPolicy: .bufferingNewest(1))
        let id = UUID()
        listener.onTermination = { [weak self] _ in self?.forget(id) }
        lock.withLock {
            listeners[id] = listener
            listener.yield(latest)
        }
        return stream
    }

    private func forget(_ id: UUID) { _ = lock.withLock { listeners.removeValue(forKey: id) } }

    /// The unread number, now and each time it changes.
    func unread() -> AsyncStream<Int> {
        let news = listen()
        return AsyncStream(bufferingPolicy: .bufferingNewest(1)) { listener in
            let task = Task {
                var told: Int?
                for await one in news where one.unread != told {
                    told = one.unread
                    listener.yield(one.unread)
                }
                listener.finish()
            }
            listener.onTermination = { _ in task.cancel() }
        }
    }
}
