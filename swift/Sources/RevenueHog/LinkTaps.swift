import Foundation

/// The domains whose links open this app, as the server named them last.
struct LinkDomains: Codable, Equatable {
    var at: Date
    var domains: [String]

    /// Short links on a new domain count a day later at the latest.
    static let lasts: TimeInterval = 86_400

    func isFresh(at now: Date) -> Bool { abs(now.timeIntervalSince(at)) < Self.lasts }
}

/// The answer to `GET /api/sdk/v1/links`.
struct LinkDomainsAnswer: Decodable {
    var domains: [String]
}

/// Body for `POST /api/sdk/v1/links/open`. It does not say who it was.
struct LinkTapPayload: Encodable {
    var bundleId: String
    var platform: String
    var host: String
    var key: String
    /// The server counts a tap once, however often it hears of it.
    var id: String
    var openedAt: String
    var clickId: String?
    var environment: String?
    var installSource: String?
    var deviceModel: String?
}

/// Taps on the app's own short links. The system opens the app for them without
/// asking the browser, so the server only hears of them from here.
extension HogClient {
    static let linkDomainsPath = "/api/sdk/v1/links"
    static let linkTapPath = "/api/sdk/v1/links/open"

    /// A link opened the app. What names a short link is taken out of the event
    /// and only goes to the server when the link is on one of the app's own link
    /// domains.
    @discardableResult
    func openedFromLink(_ seen: [String: PropertyValue], at: Date) -> Task<Void, Never>? {
        var properties = seen
        let key = properties.removeValue(forKey: OpenedLink.keyName)
        let clickId = properties.removeValue(forKey: OpenedLink.clickName)
        guard recordAutomatic(AutomaticEvent.openedFromLink, properties, at: at),
              case .string(let host)? = properties["host"], case .string(let key)? = key
        else { return nil }
        return Task {
            guard await linkDomains().contains(host) else { return }
            // Like the open ping, it waits a moment for StoreKit, and it can
            // come first.
            startStoreEnvironmentResolution()
            await awaitStoreEnvironment(upTo: Self.storeEnvironmentWait)
            guard gate.allows(AutomaticEvent.openedFromLink) else { return }
            var tap = LinkTapPayload(
                bundleId: device.bundleId,
                platform: device.platform,
                host: host,
                key: key,
                id: UUID().uuidString.lowercased(),
                openedAt: ISO8601DateFormatter().string(from: at),
                environment: storeEnvironment,
                installSource: ContextMappers.installSource(environment: storeEnvironment),
                deviceModel: device.deviceModel
            )
            if case .string(let id)? = clickId { tap.clickId = id }
            guard let body = try? Payloads.encoder.encode(tap) else { return }
            let request = PendingRequest(path: Self.linkTapPath, body: body)
            guard queue.append(request) else { return await sendUnwritten(request) }
            await flush()
        }
    }

    /// Asked for when a web link opened the app, at most once a day, so an app
    /// without such links never asks. Without an answer the last one counts.
    private func linkDomains() async -> [String] {
        let known = storage.linkDomains
        if let known, known.isFresh(at: now()) { return known.domains }
        guard let answer: LinkDomainsAnswer = await ask(Self.linkDomainsPath) else { return known?.domains ?? [] }
        storage.linkDomains = LinkDomains(at: now(), domains: answer.domains)
        return answer.domains
    }
}
