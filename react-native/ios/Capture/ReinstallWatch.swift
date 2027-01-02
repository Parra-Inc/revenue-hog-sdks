import Foundation

/// Finds out whether the app was deleted and is back. Deleting an app takes
/// its files and settings, but not what it keeps in the Keychain.
struct ReinstallWatch {
    /// Something of the SDK's own that tells that the app was here. `isThere`
    /// says nil when it cannot be known.
    struct Mark {
        var isThere: () -> Bool?
        var leave: () -> Void
        var remove: () -> Void = {}
    }

    /// Outlives the app.
    var item: Mark
    /// Go with it. There are two, because a single one could be missing for
    /// some other reason.
    var marks: [Mark]

    /// Looks, and leaves what is missing for the next time. Returns whether
    /// the app was deleted before.
    func look() -> Bool {
        guard let wasHere = item.isThere() else { return false }
        let before = marks.map { $0.isThere() }
        guard !before.contains(nil) else { return false }
        for (mark, isThere) in zip(marks, before) where isThere == false { mark.leave() }
        // With an item and no marks every launch would look like a new start.
        guard marks.allSatisfy({ $0.isThere() == true }) else { return false }
        if !wasHere { item.leave() }
        return wasHere && !before.contains(true)
    }

    /// Takes the marks away. The one that outlives the app goes first: alone it
    /// would say that the app was deleted.
    func forget() {
        item.remove()
        guard item.isThere() == false else { return }
        marks.forEach { $0.remove() }
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import Security

extension ReinstallWatch {
    static let ofThisApp = ReinstallWatch(item: keychain, marks: [settings, file])

    /// Named after the app, so another one that shares its Keychain has its
    /// own. Tied to this device, so a new one starts without it.
    private static let keychain: Mark = {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: CaptureMemory.name,
            kSecAttrAccount: Bundle.main.bundleIdentifier ?? "",
            kSecAttrSynchronizable: false,
        ]
        return Mark(
            isThere: {
                switch SecItemCopyMatching(query as CFDictionary, nil) {
                case errSecSuccess: return true
                case errSecItemNotFound: return false
                default: return nil
                }
            },
            leave: {
                let new: [CFString: Any] = [
                    kSecValueData: Data("1".utf8),
                    kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                ]
                SecItemAdd(query.merging(new) { _, new in new } as CFDictionary, nil)
            },
            remove: { SecItemDelete(query as CFDictionary) }
        )
    }()

    private static let settings = Mark(
        isThere: { CaptureMemory.isMarked }, leave: { CaptureMemory.isMarked = true },
        remove: { CaptureMemory.isMarked = false }
    )

    private static let file: Mark = {
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent(CaptureMemory.name, isDirectory: true)
        let file = folder?.appendingPathComponent("installed")
        return Mark(
            isThere: { file.map { FileManager.default.fileExists(atPath: $0.path) } },
            leave: {
                guard let folder, let file else { return }
                try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                try? Data().write(to: file)
            },
            remove: { if let file { try? FileManager.default.removeItem(at: file) } }
        )
    }()
}

/// What has to outlast the process. In settings of its own, because the
/// capture knows nothing of the SDK around it.
enum CaptureMemory {
    static let name = "dev.revenuehog.capture"
    private static let settings = UserDefaults(suiteName: name)

    static var isMarked: Bool {
        get { settings?.bool(forKey: "installed") ?? false }
        set { settings?.set(newValue, forKey: "installed") }
    }

    static var widgets: WidgetWatch {
        get {
            WidgetWatch(
                count: settings?.object(forKey: "widgets") as? Int, isZeroNew: settings?.bool(forKey: "no_widgets") ?? false
            )
        }
        set {
            settings?.set(newValue.count, forKey: "widgets")
            settings?.set(newValue.isZeroNew ? true : nil, forKey: "no_widgets")
        }
    }
}

extension AutomaticCapture {
    /// Takes what the capture keeps off the device.
    static func forgetEverything() {
        ReinstallWatch.ofThisApp.forget()
        CaptureMemory.widgets = WidgetWatch()
    }

    // MARK: - Reinstalls

    /// On the queue, once per process and while the app is on screen: before
    /// that the device may still be locked. An App Clip is deleted by the
    /// system and comes back often, which is nobody's doing.
    func lookForReinstall() {
        guard wants("rh_app_reinstalled"), Bundle.main.object(forInfoDictionaryKey: "NSAppClip") == nil else { return }
        let at = Date()
        if ReinstallWatch.ofThisApp.look() { tell("rh_app_reinstalled", at: at) }
    }
}
#endif
