import Foundation

/// FIFO queue of undelivered requests, persisted as a single JSON file.
struct DiskQueue {
    let fileURL: URL
    let maxCount: Int
    private let stopSwitch: StopSwitch

    /// Held from reading to writing. After a second `configure()` two clients
    /// share the file for a moment, and neither may undo what the other has
    /// just written.
    private static let lock = NSLock()

    static let standardDirectory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("revenuehog", isDirectory: true)

    init(directory: URL, maxCount: Int = 100, stopSwitch: StopSwitch = StopSwitch()) {
        self.fileURL = directory.appendingPathComponent("revenuehog-queue.json")
        self.maxCount = maxCount
        self.stopSwitch = stopSwitch
        try? FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: true
        )
    }

    func load() -> [PendingRequest] { read() ?? [] }

    /// Nil when there is a queue that cannot be read now, because the app keeps
    /// its files closed while the device is locked. Writing would replace it.
    private func read() -> [PendingRequest]? {
        guard !stopSwitch.isStopped else { return nil }
        do {
            let data = try Data(contentsOf: fileURL)
            return (try? JSONDecoder().decode([PendingRequest].self, from: data)) ?? []
        } catch {
            return (error as? CocoaError)?.code == .fileReadNoPermission ? nil : []
        }
    }

    /// Writes the queue. Returns whether the write landed: a full disk fails
    /// an atomic write while reads still succeed.
    @discardableResult
    func save(_ items: [PendingRequest]) -> Bool {
        guard let data = try? JSONEncoder().encode(items) else { return false }
        return stopSwitch.unlessStopped { (try? data.write(to: fileURL, options: .atomic)) != nil } ?? false
    }

    /// Appends `item`, keeping the queue to `maxCount`. Event batches and taps on
    /// links make the room, oldest first; only when none is queued does the
    /// oldest request go. They never make room for themselves: a full queue does
    /// not take them.
    /// So a backlog of events can never cost a purchase's attribution or
    /// feedback its place. A login never goes, because one person would be two
    /// users without it. Returns whether `item` was written.
    @discardableResult
    func append(_ item: PendingRequest) -> Bool {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard var items = read() else { return false }
        if items.count >= maxCount, item.isOnlyEvents { return false }
        items.append(item)
        while items.count > maxCount {
            items.remove(at: items.firstIndex(where: \.isOnlyEvents) ?? items.firstIndex { !$0.isLogin } ?? 0)
        }
        return items.contains(item) && save(items)
    }

    /// Removes the head if it is still `item`. A flush only ever delivers the
    /// head and nothing is put in front of it, so a different head means an
    /// append over the cap evicted `item` while it was out for delivery; an
    /// equal copy further back has not been delivered, and stays. Returns
    /// false only when the removal could not be written.
    @discardableResult
    func removeHead(_ item: PendingRequest) -> Bool {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard var items = read() else { return false }
        guard items.first == item else { return true }
        items.removeFirst()
        return save(items)
    }

    /// Changes requests where they are in the queue, or drops the ones
    /// `change` returns nil for.
    func rewrite(_ change: (PendingRequest) -> PendingRequest?) {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard let items = read() else { return }
        let kept = items.compactMap(change)
        if kept != items { save(kept) }
    }

    func clear() {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        try? FileManager.default.removeItem(at: fileURL)
    }
}
