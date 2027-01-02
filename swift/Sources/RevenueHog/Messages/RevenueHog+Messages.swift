import Foundation

/// Messages between the people who use the app and its team. `presentMessages()`,
/// `MessagesView` and `revenueHogUnreadBadge()` need nothing else. The calls here
/// are for an app with a screen of its own.
extension RevenueHog {
    /// The threads of the person who uses the app, the one with the newest message
    /// first. Asks the server.
    ///
    /// They are the ones that were begun on this device, and with a `userHash`
    /// (see `identify(userId:isGuest:userHash:)`) those of the same user on other
    /// devices.
    public static func messageThreads() async throws -> [MessageThread] {
        let client = try await clientForMessages()
        try await client.askForThreads()
        return await client.messageNews().threads
    }

    /// The messages of a thread, the oldest first, with the ones that are still on
    /// their way. Asks the server for what is new.
    public static func messages(in threadId: String) async throws -> [ThreadMessage] {
        let client = try await clientForMessages()
        try await client.askForMessages(in: threadId)
        let news = await client.messageNews()
        guard let messages = news.messages[news.renamed.end(of: threadId)] else { throw MessagesError.notFound }
        return messages
    }

    /// Sends a message to the team, in a thread or, without one, as the first of a
    /// new one. At most 5,000 characters. `kind` is for the first message only.
    ///
    /// Never throws. What cannot be sent now is written down, and the SDK tries
    /// again after a moment and whenever the app is opened, for a week.
    @discardableResult
    public static func sendMessage(
        _ text: String, in threadId: String? = nil, kind: FeedbackKind? = nil
    ) async -> SendMessageResult {
        guard let client = clientOrWarning() else { return .rejected(reason: "the SDK is not running") }
        guard await settled(client) else { return .rejected(reason: lockedReason) }
        return await client.sendMessage(text, in: threadId, kind: kind)
    }

    /// Says that the person has seen everything in a thread. The unread number goes
    /// down at once, and the team sees how far they have read.
    public static func markSeen(_ threadId: String) async {
        guard let client = try? await clientForMessages() else { return }
        await client.markMessagesSeen(in: threadId)
    }

    /// How many messages of the team were never on the screen: the number now, and
    /// each change of it.
    ///
    /// ```swift
    /// for await count in RevenueHog.unreadMessages { badge = count }
    /// ```
    ///
    /// The SDK asks for news when the app is opened, if this person wrote or got
    /// an answer in the last 60 days, and while `MessagesView` is open. It never
    /// touches the badge on the app's icon.
    public static var unreadMessages: AsyncStream<Int> {
        startUsingMessages()
        return MessageHub.shared.unread()
    }

    static func startUsingMessages() {
        MessageHub.shared.use()
        guard let client = currentClient() else { return }
        Task { await client.startUsingMessages() }
    }

    static func clientForMessages() async throws -> HogClient {
        guard let client = clientOrWarning(), await settled(client) else { throw MessagesError.notRunning }
        return client
    }
}
