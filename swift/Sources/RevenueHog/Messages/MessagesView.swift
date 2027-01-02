#if canImport(SwiftUI) && !os(tvOS) && !os(watchOS)
import SwiftUI

/// The messages between the person and the team, for your own navigation:
///
/// ```swift
/// NavigationLink("Help") { MessagesView() }
/// ```
///
/// Somebody with several threads gets a list, and everybody else the thread itself
/// with a text field. `RevenueHog.presentMessages()` shows the same as a sheet.
public struct MessagesView: View {
    private let options: MessagesOptions
    @StateObject private var model = MessagesModel()
    @State private var start: Start?

    /// What the screen begins with. It stays while the person is in a thread, and
    /// is looked at again when they come back.
    private enum Start: Equatable {
        case list
        case thread(String?)
    }

    /// The thread asks for itself.
    private struct Asking: Equatable {
        var isOfAll: Bool
        var isActive: Bool
    }

    public init(options: MessagesOptions = MessagesOptions()) {
        self.options = options
    }

    public var body: some View {
        content
            .tinted(options.tint)
            .navigationTitle(options.title ?? MessageStrings.title)
            .inlineTitle()
            .task(id: Asking(isOfAll: start == nil || start == .list, isActive: model.isActive)) {
                guard model.isActive else { return }
                if start == nil || start == .list {
                    await model.keepAsking(about: nil)
                } else if !model.news.isKnown {
                    await model.ask(about: nil)
                }
            }
            .onAppear {
                model.listen()
                look(again: true)
            }
            .onChange(of: model.news.isKnown) { _ in look() }
            .onChange(of: model.failed) { _ in look() }
            .onChange(of: model.news.threads.isEmpty) { isEmpty in
                // Somebody signed out while the list was open.
                guard isEmpty, start == .list else { return }
                start = nil
                look()
            }
    }

    private func look(again: Bool = false) {
        guard again || start == nil else { return }
        let news = model.news
        // Without an answer there is what this device knows. Nobody needs a
        // connection for a first message, which waits.
        guard news.isKnown || (model.failed && (!news.threads.isEmpty || !news.hasWritten)) else { return }
        start = news.threads.count > 1 ? .list : .thread(news.threads.first?.id)
    }

    @ViewBuilder private var content: some View {
        switch start {
        case .list: MessageList(model: model, options: options)
        case .thread(let id): ThreadView(model: model, options: options, threadId: id, beginsAnother: true).id(id)
        case nil:
            if model.failed {
                MessagesNotLoaded { Task { await model.ask(about: nil) } }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }
}

struct MessagesNotLoaded: View {
    let tryAgain: () -> Void

    var body: some View {
        VStack(spacing: 12) {
            Text(MessageStrings.notLoaded)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
            Button(MessageStrings.tryAgain, action: tryAgain)
                .frame(minHeight: 44)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - The list

private struct MessageList: View {
    @ObservedObject var model: MessagesModel
    let options: MessagesOptions

    var body: some View {
        List(model.news.threads) { thread in
            NavigationLink {
                ThreadView(model: model, options: options, threadId: thread.id, beginsAnother: false)
                    .tinted(options.tint)
                    .navigationTitle(options.title ?? MessageStrings.title)
            } label: {
                row(thread)
            }
        }
        .listStyle(.plain)
        .toolbar { NewMessageButton(model: model, options: options, isShown: true) }
    }

    private func row(_ thread: MessageThread) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(thread.last.author == .customer ? MessageStrings.you : MessageStrings.team)
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Text(MessageDates.short(thread.last.date))
                    .font(.footnote)
                    .foregroundColor(.secondary)
                if thread.unread > 0 { UnreadNumber(count: thread.unread) }
            }
            Text(thread.last.text)
                .foregroundColor(thread.unread > 0 ? .primary : .secondary)
                .lineLimit(2)
            if let state = MessageStrings.state(thread.last.state) {
                Text(state).font(.footnote).foregroundColor(.secondary)
            }
        }
        .padding(.vertical, 4)
        .frame(minHeight: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(thread.last.spoken)
        .accessibilityValue(thread.unread > 0 ? MessageStrings.unread(thread.unread) : "")
    }
}

/// Begins another thread.
private struct NewMessageButton: ToolbarContent {
    @ObservedObject var model: MessagesModel
    let options: MessagesOptions
    let isShown: Bool

    var body: some ToolbarContent {
        ToolbarItem(placement: .primaryAction) {
            if isShown, model.news.isOn {
                NavigationLink {
                    ThreadView(model: model, options: options, threadId: nil, beginsAnother: false)
                        .tinted(options.tint)
                        .navigationTitle(MessageStrings.new)
                } label: {
                    Label(MessageStrings.new, systemImage: "square.and.pencil")
                }
            }
        }
    }
}

// MARK: - A thread

private struct ThreadView: View {
    @ObservedObject var model: MessagesModel
    let options: MessagesOptions
    /// Nil until the first message of a new one.
    @State var threadId: String?
    /// Whether the button for another thread is here. The list has it otherwise.
    let beginsAnother: Bool

    @State private var draft = ""
    @State private var kind = FeedbackKind.question
    @State private var isTooLong = false
    /// The messages of the team that are on the screen.
    @State private var visible: Set<Int> = []
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @FocusState private var isWriting: Bool

    private static let end = "end"

    private var messages: [ThreadMessage] { model.messages(in: threadId) }
    private var current: String? { threadId.map(model.current) }

    /// What is fetched next. Another ID, or coming back to the app, asks at once.
    private struct Asking: Equatable {
        var thread: String?
        var isActive: Bool
    }

    private struct Seeing: Equatable {
        var number: Int?
        var isActive: Bool
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if messages.isEmpty, threadId == nil { greeting }
                    if messages.isEmpty, threadId != nil {
                        if model.failed {
                            MessagesNotLoaded { Task { await model.ask(about: current) } }
                        } else {
                            ProgressView().padding(.top, 40)
                        }
                    }
                    ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                        if MessageDates.beginsDay(message.date, after: index > 0 ? messages[index - 1].date : nil) {
                            Text(MessageDates.day(message.date))
                                .font(.footnote)
                                .foregroundColor(.secondary)
                                .padding(.vertical, 12)
                                .accessibilityAddTraits(.isHeader)
                        }
                        MessageRow(message: message, model: model)
                            .onAppear { if let number = message.teamNumber { visible.insert(number) } }
                            .onDisappear { if let number = message.teamNumber { visible.remove(number) } }
                    }
                    if isLargeType { notes.padding(.vertical, 12) }
                    Color.clear.frame(height: 1).id(Self.end)
                }
                .padding(.horizontal)
                .padding(.top, 8)
            }
            .dismissesKeyboard()
            .onAppear { if !messages.isEmpty { proxy.scrollTo(Self.end, anchor: .bottom) } }
            .onChange(of: messages.last?.id) { _ in showEnd(proxy) }
            .onChange(of: isWriting) { _ in if !messages.isEmpty { showEnd(proxy) } }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { bottom }
        .inlineTitle()
        .toolbar {
            NewMessageButton(model: model, options: options, isShown: beginsAnother && threadId != nil)
        }
        .onAppear { draft = model[draft: current] }
        // What is written next begins a new one.
        .onChange(of: model.isGone(threadId)) { if $0 { threadId = nil } }
        // The next person must not see what the last one typed.
        .onChange(of: model.news.person) { _ in draft = "" }
        .onChange(of: draft) { text in
            model[draft: current] = text
            isTooLong = text.utf16.count > MessageRules.mostCharacters
        }
        .onChange(of: messages) { [messages] new in announce(new, after: messages) }
        .task(id: Asking(thread: current, isActive: model.isActive)) {
            guard let current, !OutgoingMessage.isNew(current), model.isActive else { return }
            await model.keepAsking(about: current)
        }
        // Seen is what was on the screen for a second, with the app in front.
        .task(id: Seeing(number: visible.max(), isActive: model.isActive)) {
            guard let current, let number = visible.max(), model.isActive else { return }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            if !Task.isCancelled { model.markSeen(current, upTo: number) }
        }
    }

    private func showEnd(_ proxy: ScrollViewProxy) {
        // After the keyboard and the new message have their room.
        DispatchQueue.main.async {
            withAnimation(reduceMotion ? nil : .default) { proxy.scrollTo(Self.end, anchor: .bottom) }
        }
    }

    /// Tells somebody who cannot see it that the team has written.
    private func announce(_ messages: [ThreadMessage], after before: [ThreadMessage]) {
        guard !before.isEmpty, model.isActive else { return }
        let known = Set(before.map(\.id))
        for message in messages where message.author == .team && !known.contains(message.id) {
            Announcement.post("\(MessageStrings.team), \(message.text)")
        }
    }

    // MARK: Parts

    private var greeting: some View {
        VStack(spacing: 16) {
            Text(options.greeting ?? MessageStrings.greeting)
                .multilineTextAlignment(.center)
            if !model.news.replies { Text(MessageStrings.onlyRead).foregroundColor(.secondary).multilineTextAlignment(.center) }
            if options.asksForKind, model.news.isOn {
                VStack(spacing: 0) {
                    Text(MessageStrings.about)
                        .foregroundColor(.secondary)
                        .multilineTextAlignment(.center)
                        .accessibilityHidden(true)
                    Picker(MessageStrings.about, selection: $kind) {
                        ForEach([FeedbackKind.question, .bug, .idea, .praise], id: \.self) { kind in
                            Text(MessageStrings.about(kind)).tag(kind)
                        }
                    }
                    .pickerStyle(.menu)
                    .labelsHidden()
                    .frame(minHeight: 44)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }

    /// At the largest sizes the notes would leave no room for the messages, so they
    /// scroll with them.
    private var isLargeType: Bool { typeSize.isAccessibilitySize }

    private var notes: some View {
        VStack(spacing: 2) {
            if let note = options.note, model.news.replies { Text(note) }
            Text(MessageStrings.noSecrets)
        }
        .font(.footnote)
        .foregroundColor(.secondary)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
    }

    private var bottom: some View {
        VStack(spacing: 6) {
            if model.news.isOn {
                field
                if isTooLong { Text(MessageStrings.tooLong).font(.footnote).frame(maxWidth: .infinity, alignment: .leading) }
                if !isLargeType { notes }
            } else {
                Text(MessageStrings.off)
                    .foregroundColor(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private var canSend: Bool {
        !isTooLong && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var field: some View {
        HStack(alignment: .bottom, spacing: 4) {
            GrowingField(text: $draft, placeholder: MessageStrings.placeholder)
                .focused($isWriting)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(minHeight: 44)
                .overlay(RoundedRectangle(cornerRadius: 22).strokeBorder(Color.secondary.opacity(0.5)))
                .clipShape(RoundedRectangle(cornerRadius: 22))
            Button(action: send) {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 32))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(canSend ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
            .disabled(!canSend)
            .keyboardShortcut(.return, modifiers: .command)
            .accessibilityLabel(MessageStrings.send)
        }
    }

    private func send() {
        let text = draft
        let person = model.news.person
        draft = ""
        Task {
            if let thread = await model.send(text, in: current, kind: options.asksForKind ? kind : nil) {
                if threadId == nil { threadId = thread }
            } else if draft.isEmpty, person == model.news.person {
                draft = text
            }
        }
    }
}

/// A text field that grows with its text.
private struct GrowingField: View {
    @Binding var text: String
    let placeholder: String

    var body: some View {
        if #available(iOS 16.0, macOS 13.0, *) {
            TextField(placeholder, text: $text, axis: .vertical)
                .textFieldStyle(.plain)
                .lineLimit(1...6)
        } else {
            ZStack(alignment: .topLeading) {
                // Gives the editor its height.
                Text(text + " ")
                    .lineLimit(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .opacity(0)
                    .accessibilityHidden(true)
                // Without the margins that it has around its text.
                TextEditor(text: $text)
                    .padding(.horizontal, -5)
                    .padding(.vertical, -8)
                    .accessibilityLabel(placeholder)
                if text.isEmpty {
                    Text(placeholder)
                        .foregroundColor(.secondary)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: - A message

private struct MessageRow: View {
    let message: ThreadMessage
    let model: MessagesModel

    @Environment(\.openURL) private var openURL

    private var isOwn: Bool { message.author == .customer }

    var body: some View {
        let text = isOwn ? AttributedString(message.text) : Links.found(in: message.text)
        let link = text.runs.lazy.compactMap(\.link).first
        VStack(alignment: isOwn ? .trailing : .leading, spacing: 4) {
            VStack(alignment: isOwn ? .trailing : .leading, spacing: 4) {
                Text(text)
                    .textSelection(.enabled)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background { bubble }
                HStack(spacing: 4) {
                    Text(MessageDates.time(message.date))
                    if let state = MessageStrings.state(message.state) { Text("·"); Text(state) }
                }
                .font(.caption)
                .foregroundColor(.secondary)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(message.spoken)
            .accessibilityValue(MessageStrings.state(message.state) ?? "")
            .opens(link, with: openURL)
            if message.state == .notSent { buttons }
        }
        .padding(isOwn ? .leading : .trailing, 40)
        .frame(maxWidth: .infinity, alignment: isOwn ? .trailing : .leading)
        .padding(.vertical, 4)
    }

    @ViewBuilder private var bubble: some View {
        // Behind the text in its usual color, so that it can be read with any tint.
        if isOwn {
            RoundedRectangle(cornerRadius: 18).fill(.tint).opacity(0.2)
        } else {
            RoundedRectangle(cornerRadius: 18).fill(Color.secondary.opacity(0.15))
        }
    }

    private var buttons: some View {
        HStack(spacing: 20) {
            Button(MessageStrings.tryAgain) { model.sendAnew(message) }
            Button(MessageStrings.delete, role: .destructive) { model.drop(message) }
        }
        .font(.footnote.weight(.semibold))
        .buttonStyle(.borderless)
        .frame(minHeight: 44)
    }
}

/// Addresses in what the team wrote can be opened.
enum Links {
    static func found(in text: String) -> AttributedString {
        var result = AttributedString(text)
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return result }
        for match in detector.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let url = match.url, let range = Range(match.range, in: text),
                  let lower = AttributedString.Index(range.lowerBound, within: result),
                  let upper = AttributedString.Index(range.upperBound, within: result)
            else { continue }
            result[lower..<upper].link = url
            result[lower..<upper].underlineStyle = .single
        }
        return result
    }
}

enum MessageDates {
    static func time(_ date: Date) -> String { date.formatted(date: .omitted, time: .shortened) }

    static func beginsDay(_ date: Date, after before: Date?) -> Bool {
        before.map { !Calendar.current.isDate($0, inSameDayAs: date) } ?? true
    }

    static func day(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.dateStyle = .medium
        formatter.doesRelativeDateFormatting = true
        return formatter.string(from: date)
    }

    /// The time today, and the day before that.
    static func short(_ date: Date) -> String { Calendar.current.isDateInToday(date) ? time(date) : day(date) }
}

extension MessageStrings {
    static func state(_ state: MessageState) -> String? {
        switch state {
        case .sent: return nil
        case .sending: return sending
        case .waiting: return waiting
        case .notSent: return notSent
        }
    }
}

extension ThreadMessage {
    /// Only the team's count as seen or not.
    fileprivate var teamNumber: Int? { author == .team ? number : nil }

    /// "You, 9:41, text".
    var spoken: String {
        "\(author == .customer ? MessageStrings.you : MessageStrings.team), \(MessageDates.short(date)), \(text)"
    }
}

private extension View {
    @ViewBuilder func inlineTitle() -> some View {
        #if os(macOS)
        self
        #else
        navigationBarTitleDisplayMode(.inline)
        #endif
    }

    @ViewBuilder func dismissesKeyboard() -> some View {
        if #available(iOS 16.0, macOS 13.0, *) { scrollDismissesKeyboard(.interactively) } else { self }
    }

    /// For VoiceOver, which reads the message as a whole.
    @ViewBuilder func opens(_ link: URL?, with openURL: OpenURLAction) -> some View {
        if let link { accessibilityAddTraits(.isLink).accessibilityAction { openURL(link) } } else { self }
    }

    /// Nil leaves the color of the view around it.
    @ViewBuilder func tinted(_ color: Color?) -> some View { if let color { tint(color) } else { self } }
}
#endif
