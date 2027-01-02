package com.revenuehog.android

import java.util.Date

/** One subject between the person and the team. A person can have several. */
data class MessageThread(
    /** Begins with `new:` until the first message has arrived. */
    val id: String,
    /** How many messages of the team were never on the screen. */
    val unread: Int,
    /** The newest message. The server sends the first 300 characters of it. */
    val last: ThreadMessage,
)

/** A message of the person or of the team. */
data class ThreadMessage(
    /** Stays the same while the message is being sent. */
    val id: String,
    val author: Author,
    val text: String,
    val date: Date,
    /** [MessageState.SENT] for what the team wrote. */
    val state: MessageState,
) {
    enum class Author {
        /** The person who uses the app. */
        CUSTOMER,
        TEAM,
    }
}

/** What a message is for the one who wrote it. */
enum class MessageState {
    /** The team has it. */
    SENT,
    SENDING,

    /** It did not arrive yet. The SDK goes on trying when the app is opened. */
    WAITING,

    /** It did not arrive, and the SDK stopped trying. */
    NOT_SENT,
}

/**
 * What the app decides about [MessagesView] and [RevenueHog.presentMessages].
 * [title], [greeting] and [note] are shown as they are, so translate them
 * yourself.
 *
 * @property title above the screen. "Messages" in the person's language if left
 *   out. [MessagesView] shows it only when it is set, because your own screen
 *   has a title already.
 * @property greeting above the first message.
 * @property note one sentence under the text field, such as "We usually answer
 *   within a day." Left out while nobody can answer in the app.
 * @property asksForKind lets the person say whether the first message is a
 *   question, a problem, an idea or praise.
 * @property tint the color of the buttons and of the person's own messages, as
 *   in `0xFF6750A4.toInt()`. Without it, it is the `colorAccent` of your theme.
 *   Colors that only exist in Compose do not get here by themselves.
 * @property isDark whether the screen is dark. Without it, the setting of the
 *   phone decides. Set it if your app has a setting of its own, or only one look.
 */
data class MessagesOptions @JvmOverloads constructor(
    val title: String? = null,
    val greeting: String? = null,
    val note: String? = null,
    val asksForKind: Boolean = false,
    val tint: Int? = null,
    val isDark: Boolean? = null,
)

/** Outcome of [RevenueHog.sendMessage]. Never thrown, always delivered to the callback. */
sealed class SendMessageResult {
    /** The team has it. */
    data class Sent(val threadId: String) : SendMessageResult()

    /** It is written down, and the SDK goes on trying. */
    data class Queued(val threadId: String) : SendMessageResult()

    /** It will not arrive. Nothing is tried again by itself. */
    data class Rejected(val reason: String) : SendMessageResult()
}

/** What [RevenueHog.messageThreads] and [RevenueHog.messages] found. */
sealed class MessagesResult<out T> {
    data class Success<out T>(val value: T) : MessagesResult<T>()

    data class Failure(val error: MessagesError) : MessagesResult<Nothing>()

    /** Null after a failure. */
    fun getOrNull(): T? = (this as? Success)?.value
}

enum class MessagesError {
    /** The SDK is not configured, or off for this launch. */
    NOT_RUNNING,

    /** The server did not answer. */
    NO_ANSWER,

    /** This person has no such thread. */
    NOT_FOUND,
}
