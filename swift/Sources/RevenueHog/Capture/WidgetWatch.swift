import Foundation

/// Follows how many of the app's widgets are in use.
struct WidgetWatch: Equatable {
    /// The last number that was believed. Nil before the first look.
    var count: Int?
    /// The last look was the first to say 0.
    var isZeroNew = false

    /// Returns the number to go by. The system says 0 now and then although
    /// the widgets are still there, so that counts when the next look says it
    /// too.
    mutating func looked(_ found: Int) -> Int {
        if found == 0, !isZeroNew, let count, count > 0 {
            isZeroNew = true
            return count
        }
        isZeroNew = false
        count = found
        return found
    }
}

#if os(iOS) && !targetEnvironment(macCatalyst)
import WidgetKit

extension AutomaticCapture {
    // MARK: - Widgets

    /// How long after the first look of a visit the second one comes.
    private static let secondLook: TimeInterval = 60

    /// Whether the app ships a widget extension. Without one nothing is asked.
    private static let hasWidgets: Bool = {
        guard let folder = Bundle.main.builtInPlugInsURL,
              let plugIns = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        else { return false }
        return plugIns.contains {
            let kind = Bundle(url: $0)?.infoDictionary?["NSExtension"] as? [String: Any]
            return kind?["NSExtensionPointIdentifier"] as? String == "com.apple.widgetkit-extension"
        }
    }()

    /// On the queue, when the app has just come to the front.
    func followWidgets() {
        guard wants("rh_widgets"), Self.hasWidgets else { return }
        lookAtWidgets()
        let visit = front.visits
        queue.asyncAfter(deadline: .now() + Self.secondLook) {
            if self.front.isInForeground, self.front.visits == visit { self.lookAtWidgets() }
        }
    }

    private func lookAtWidgets() {
        guard wants("rh_widgets"), #available(iOS 14.0, *) else { return }
        WidgetCenter.shared.getCurrentConfigurations { answer in
            // Without an answer nothing is known, and that is not 0.
            guard case .success(let widgets) = answer else { return }
            let found = widgets.count
            self.queue.async {
                guard self.wants("rh_widgets") else { return }
                var watch = CaptureMemory.widgets
                let count = watch.looked(found)
                CaptureMemory.widgets = watch
                self.note(.widgets(count), for: "rh_widgets", at: Date())
            }
        }
    }
}
#endif
