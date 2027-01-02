#if canImport(SwiftUI) && !os(tvOS) && !os(watchOS)
import SwiftUI

/// What the screen knows, and what it asks for. One for the list and all threads
/// that are opened from it.
@MainActor
final class MessagesModel: ObservableObject {
    @Published private(set) var news: MessageNews
    /// The app is in front of somebody.
    @Published private(set) var isActive = true
    /// The last question had no answer, and there is nothing to show.
    @Published private(set) var failed = false
    /// When the last message came or went, or the screen was opened.
    private var lastChange = Date()
    private let hub: MessageHub
    private let client: () async throws -> HogClient
    /// Not tasks of a view: the one that began them disappears behind the thread
    /// that is opened from it.
    private var listening: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []

    init(
        hub: MessageHub = .shared,
        client: @escaping () async throws -> HogClient = { try await RevenueHog.clientForMessages() }
    ) {
        self.hub = hub
        self.client = client
        news = hub.news
    }

    deinit {
        listening?.cancel()
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    /// Goes on as long as the model is there.
    func listen() {
        guard listening == nil else { return }
        hub.use()
        let news = hub.listen()
        listening = Task { [weak self] in for await next in news { self?.learn(next) } }
        // From here on no change is missed, also when the screen comes up with the
        // app.
        on(Lifecycle.didBecomeActive) { $0.appBecameActive() }
        on(Lifecycle.willResignActive) { $0.isActive = false }
        isActive = Lifecycle.isActive()
    }

    private func on(_ name: Notification.Name?, _ work: @escaping @MainActor (MessagesModel) -> Void) {
        guard let name else { return }
        observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { if let self { work(self) } }
        })
    }

    private func learn(_ next: MessageNews) {
        if Self.newest(next) != Self.newest(news) { lastChange = Date() }
        news = next
    }

    private static func newest(_ news: MessageNews) -> [String] { news.threads.map(\.last.id) }

    private func appBecameActive() {
        lastChange = Date()
        isActive = true
    }

    /// The ID that a thread has by now.
    func current(_ threadId: String) -> String { news.renamed.end(of: threadId) }

    /// Whether the thread was deleted, or belongs to somebody who signed out.
    func isGone(_ threadId: String?) -> Bool {
        guard let id = threadId.map(current) else { return false }
        return !news.threads.contains { $0.id == id }
    }

    func messages(in threadId: String?) -> [ThreadMessage] {
        threadId.flatMap { news.messages[current($0)] } ?? []
    }

    // MARK: Asking

    /// Asks as long as the task runs, often at first and then less.
    func keepAsking(about threadId: String?) async {
        lastChange = Date()
        while !Task.isCancelled {
            await ask(about: threadId)
            let pause = MessageRules.pause(quiet: Date().timeIntervalSince(lastChange))
            try? await Task.sleep(nanoseconds: UInt64(pause * 1_000_000_000))
        }
    }

    func ask(about threadId: String?) async {
        do {
            let client = try await client()
            if let threadId {
                try await client.askForMessages(in: threadId)
            } else {
                try await client.askForThreads()
            }
            failed = false
        } catch {
            guard !Task.isCancelled else { return }
            failed = (error as? MessagesError) != .notFound
        }
    }

    // MARK: Doing

    /// Returns the thread as soon as the message is written down. Nil when it could
    /// not be, and then the text belongs back in the field.
    func send(_ text: String, in threadId: String?, kind: FeedbackKind?) async -> String? {
        lastChange = Date()
        guard let client = try? await client(),
              case .success(let message) = await client.writeMessage(text, in: threadId, kind: kind)
        else { return nil }
        Task { await client.sendOutbox() }
        // The view must not look for a thread that it has not heard of.
        learn(hub.news)
        return message.threadId
    }

    func sendAnew(_ message: ThreadMessage) { act { await $0.sendMessageAnew(message.id) } }

    func drop(_ message: ThreadMessage) { act { await $0.dropMessage(message.id) } }

    func markSeen(_ threadId: String, upTo number: Int) { act { await $0.markMessagesSeen(in: threadId, upTo: number) } }

    private func act(_ work: @escaping @Sendable (HogClient) async -> Void) {
        Task { if let client = try? await client() { await work(client) } }
    }

    subscript(draft threadId: String?) -> String {
        get { hub[draft: threadId ?? ""] }
        set { hub[draft: threadId ?? ""] = newValue }
    }
}
#endif
