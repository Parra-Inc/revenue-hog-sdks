import Foundation

/// Who told about a sign-in: the system's own sheets, or a call in the app.
enum SignInSource { case system, app }

extension HogClient {
    // MARK: - Sign-ins

    func signInFinished(_ properties: [String: PropertyValue], at: Date, from source: SignInSource) {
        guard gate.allows(AutomaticEvent.signInFinished),
              case .string(let provider) = properties["provider"], case .string(let result) = properties["result"]
        else { return }
        guard !signIns.isEcho(result, about: provider, from: source, at: at) else {
            log.debug("this sign-in is already recorded")
            return
        }
        recordAutomatic(AutomaticEvent.signInFinished, properties, at: at)
    }
}

extension RevenueHog {
    // MARK: - Sign-ins

    /// Who a person signed in with.
    public enum SignInProvider: String, CaseIterable, Sendable {
        case google, apple, facebook, microsoft, github, x, discord
        /// A passkey for the app itself.
        case passkey
        /// Everyone else. It is recorded as "other", whoever it was.
        case other
    }

    /// How a sign-in ended.
    public enum SignInResult: String, CaseIterable, Sendable {
        /// The provider sent the person back.
        case finished
        /// The person closed the sheet.
        case cancelled
        case failed
    }

    /// Records how a sign-in ended. Only for one the SDK cannot see: in another
    /// app, in a web view or in `SFSafariViewController`. It sees Sign in with
    /// Apple, passkeys and `ASWebAuthenticationSession` by itself, and most
    /// sign-in SDKs use one of these. A sign-in it saw in the past 30 seconds
    /// is not counted again.
    public static func signInFinished(_ provider: SignInProvider, _ result: SignInResult) {
        let at = Date()
        inOrder {
            await $0.signInFinished(
                ["provider": .string(provider.rawValue), "result": .string(result.rawValue)], at: at, from: .app
            )
        }
    }
}
