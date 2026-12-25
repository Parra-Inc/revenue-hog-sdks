import Foundation

/// Who told about a sign-in: the system's own sheets, or a call in the app.
enum SignInSource { case system, app }

extension HogClient {
    // MARK: - Sign-ins

    func signInFinished(_ properties: [String: PropertyValue], at: Date, from source: SignInSource) {
        guard gate.allows(AutomaticEvent.signInFinished),
              case .string(let provider) = properties["provider"], case .string(let result) = properties["result"]
        else { return }
        // The page of a sign-in service, for example, which then asks someone.
        let who = provider == Self.unknownProvider ? nil : provider
        guard let told = signIns.echo(of: result, about: who, from: source, at: at) else {
            recordAutomatic(AutomaticEvent.signInFinished, properties, at: at)
            return
        }
        log.debug("this sign-in is already recorded")
        // The app knows who that was.
        if source == .app, told.about == nil, let who { nameSignIn(at: told.at, who) }
    }

    /// Only one that is still waiting. Once it is sent, it stays as it is.
    private func nameSignIn(at: Date, _ provider: String) {
        let moment = Int64(at.timeIntervalSince1970 * 1000)
        storage.inOneStep {
            var waiting = storage.eventBuffer
            guard let one = waiting.lastIndex(where: { $0.name == AutomaticEvent.signInFinished && $0.at == moment })
            else { return }
            waiting[one].properties?["provider"] = .string(provider)
            storage.eventBuffer = waiting
        }
    }

    private static let unknownProvider = RevenueHog.SignInProvider.other.rawValue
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
    /// is not counted again. When it could not tell with whom, it takes
    /// `provider` from here.
    public static func signInFinished(_ provider: SignInProvider, _ result: SignInResult) {
        let at = Date()
        inOrder {
            await $0.signInFinished(
                ["provider": .string(provider.rawValue), "result": .string(result.rawValue)], at: at, from: .app
            )
        }
    }
}
