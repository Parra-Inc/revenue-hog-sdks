/// What the screen with the messages says. Translated like the survey, in
/// `Resources`. The customer never reads "chat", "ticket", "conversation",
/// "thread" or "resolved".
enum MessageStrings {
    static var title: String { text("title", "Messages") }
    static var new: String { text("new", "New message") }
    static var close: String { text("close", "Close") }
    /// In the empty field.
    static var placeholder: String { text("placeholder", "Message") }
    static var send: String { text("send", "Send") }
    /// Above the first message, when the app has no greeting of its own.
    static var greeting: String { text("greeting", "Ask a question, report a problem or share an idea.") }
    /// When nobody can answer here.
    static var onlyRead: String { text("only_read", "The team reads every message.") }
    static var noSecrets: String { text("no_secrets", "Don't send passwords or card numbers.") }
    static var off: String { text("off", "New messages are off.") }
    static var tooLong: String { text("too_long", "This message is too long.") }
    static var notLoaded: String { text("not_loaded", "Your messages couldn't be loaded.") }
    static var tryAgain: String { text("try_again", "Try again") }
    static var delete: String { text("delete", "Delete") }

    // The state of a message.
    static var sending: String { text("sending", "Sending") }
    static var waiting: String { text("waiting", "Waiting to be sent") }
    static var notSent: String { text("not_sent", "Not sent") }

    // Who wrote it, for VoiceOver and in the list.
    static var you: String { text("you", "You") }
    static var team: String { text("team", "Team") }

    /// A number that needs no plural.
    static func unread(_ count: Int) -> String {
        String(format: text("unread", "Unread: %d"), locale: .current, count)
    }

    // What the first message is about, if the app asks.
    static var about: String { text("about", "What is it about?") }

    static func about(_ kind: FeedbackKind) -> String {
        switch kind {
        case .question: return text("about.question", "Question")
        case .bug: return text("about.bug", "Problem")
        case .idea: return text("about.idea", "Idea")
        case .praise: return text("about.praise", "Praise")
        }
    }

    private static func text(_ key: String, _ english: String) -> String {
        ChurnSurveyStrings.localized("messages." + key, english)
    }
}
