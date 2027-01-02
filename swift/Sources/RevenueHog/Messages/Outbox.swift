import Foundation

/// Messages that the server does not have yet, in a file of their own beside the
/// request queue. That one gives up what is old when it is full, and drops what
/// the server refuses. A text that somebody wrote has to stay, and they have to
/// see that it did not arrive.
struct Outbox: Sendable {
    let fileURL: URL
    private let stopSwitch: StopSwitch

    /// Held from reading to writing, as in `DiskQueue`.
    private static let lock = NSLock()

    init(directory: URL, stopSwitch: StopSwitch = StopSwitch()) {
        // Apps for the Mac that are not in a sandbox have the folder in common.
        fileURL = directory.appendingPathComponent(DefaultsStore.ownName("revenuehog-messages") + ".json")
        self.stopSwitch = stopSwitch
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    func load() -> [OutgoingMessage] { read() ?? [] }

    /// Nil when there is a file that cannot be read now. Writing would replace it.
    private func read() -> [OutgoingMessage]? {
        guard !stopSwitch.isStopped else { return nil }
        do {
            let data = try Data(contentsOf: fileURL)
            return (try? JSONDecoder().decode([OutgoingMessage].self, from: data)) ?? []
        } catch {
            return (error as? CocoaError)?.code == .fileReadNoPermission ? nil : []
        }
    }

    /// Returns whether the file holds what `change` left.
    @discardableResult
    func change(_ change: (inout [OutgoingMessage]) -> Void) -> Bool {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard let before = read() else { return false }
        var messages = before
        change(&messages)
        guard messages != before else { return true }
        guard !messages.isEmpty else {
            return stopSwitch.unlessStopped { (try? FileManager.default.removeItem(at: fileURL)) != nil } ?? false
        }
        guard let data = try? JSONEncoder().encode(messages) else { return false }
        return stopSwitch.unlessStopped { (try? data.write(to: fileURL, options: .atomic)) != nil } ?? false
    }

    func clear() {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        try? FileManager.default.removeItem(at: fileURL)
    }
}
