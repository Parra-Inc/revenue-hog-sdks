#if canImport(SwiftUI)
import SwiftUI

extension View {
    /// Puts the number of unread messages on a button, and nothing when there are
    /// none.
    ///
    /// ```swift
    /// Button("Help") { RevenueHog.presentMessages() }.revenueHogUnreadBadge()
    /// ```
    public func revenueHogUnreadBadge() -> some View { modifier(UnreadBadge()) }
}

private struct UnreadBadge: ViewModifier {
    @State private var count = 0

    func body(content: Content) -> some View {
        content
            .accessibilityValue(count > 0 ? MessageStrings.unread(count) : "")
            .overlay(alignment: .topTrailing) {
                if count > 0 {
                    // Mostly outside, so that it does not cover the last letter.
                    UnreadNumber(count: count).padding(.trailing, -15).padding(.top, -8)
                }
            }
            .task { for await next in RevenueHog.unreadMessages { count = next } }
    }
}

struct UnreadNumber: View {
    let count: Int

    var body: some View {
        Text(count > 99 ? "99+" : "\(count)")
            .font(.caption2.weight(.bold))
            .monospacedDigit()
            .foregroundColor(.white)
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 18)
            .background(Capsule().fill(Color.red))
            .fixedSize()
            .accessibilityHidden(true)
    }
}
#endif
