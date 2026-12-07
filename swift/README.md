# RevenueHog Swift SDK

The Swift package for [RevenueHog](https://revenuehog.dev). iOS 15+,
macOS 12+, tvOS 15+ and watchOS 8+, StoreKit 2, zero dependencies.

RevenueHog reads your revenue from App Store Connect, so the live feed,
metrics and push alerts work before you install anything. This SDK adds what
Apple cannot tell a server:

- which of your users made each purchase, under the user ID your app
  already uses
- OS version, device model, locale and your own attributes on every
  customer profile
- paywall products you change or A/B test from the dashboard, without an
  app update
- a churn survey, funnel events, in-app feedback and Apple Ads attribution

It takes one line at launch. See
[With and without the SDK](#with-and-without-the-sdk) for the full split.

## Install

Xcode → File → Add Package Dependencies…

```
https://github.com/Parra-Inc/revenue-hog-sdks
```

Select the `RevenueHog` product. Or in `Package.swift`:

```swift
.package(url: "https://github.com/Parra-Inc/revenue-hog-sdks", from: "0.5.3")
```

Then add the **App Attest capability** to your app target
(Signing & Capabilities → + Capability → App Attest). That's the only
project setting the SDK needs; see "How auth works" below.

## Quickstart

One required line, at launch. No API key:

```swift
import RevenueHog

@main
struct MyApp: App {
    init() {
        RevenueHog.configure() // ← the one line
    }
    var body: some Scene { WindowGroup { ContentView() } }
}
```

That is the whole setup. The SDK listens to StoreKit 2 `Transaction.updates` (plus current
entitlements once at launch) and attributes every verified transaction
automatically. Before anyone logs in, purchases attribute to a persisted
anonymous id.

When you know who the user is:

```swift
RevenueHog.identify(userId: "user_42")
```

Everything reported anonymously is re-attributed to `user_42`.

## How auth works

There is no API key and nothing to copy from a dashboard. On first launch
the SDK enrolls the device with Apple's
[App Attest](https://developer.apple.com/documentation/devicecheck) service:
Apple signs a statement that this is the genuine app with your bundle id
built by your team, the RevenueHog server verifies it and maps the bundle id
to your org (which it already knows from your App Store Connect key), and
the SDK receives an opaque device token. Every request after that carries
the token. It lives in the Keychain, is scoped to one (org, app, device),
is revocable from the dashboard, and is worthless for reading data.

When App Attest is unavailable (simulator, unsupported hardware, enrollment
not finished yet) the SDK still sends data, marked unattested. The server
accepts it but labels it **unverified** in the dashboard and quarantines it
from trusted writes. Attribution calls also carry the Apple-signed StoreKit
transaction (JWS), which the server verifies independently, so the purchase
link itself is trusted even from an unattested session.

**Requirement:** the app target must have the App Attest capability
(the `com.apple.developer.devicecheck.appattest-environment` entitlement).
The SDK checks its own binary at `configure()` on physical devices: DEBUG
builds hit an assertion with instructions if the entitlement is missing;
release builds log once and run unattested. Dev-signed builds attest against
Apple's sandbox automatically, so `production` is always the right value.

## API reference

| Call | What it does |
|---|---|
| `RevenueHog.configure(options:)` | Sets up the SDK and enrolls the device. Call once at launch. Starts the StoreKit 2 listener unless `options.enableAutoAttribution` is `false`. |
| `RevenueHog.identify(userId:)` | Links the anonymous id (and everything reported under it) to your user id. |
| `RevenueHog.setAttributes(_:)` | Attaches a flat `[String: String]` map to the user's profile (plan, cohort, …). |
| `RevenueHog.attributePurchase(originalTransactionId:productId:jws:)` | Manual attribution. Only needed when auto-attribution is off. `jws` is the StoreKit 2 signed transaction, verified server-side. |
| `RevenueHog.track(_:properties:)` | Records a funnel milestone (snake_case name, flat `[String: PropertyValue]` properties). Buffered on disk, sent in batches of up to 50. |
| `await RevenueHog.sendFeedback(kind:message:rating:data:metadata:)` | Sends in-app feedback (`.bug`, `.idea`, `.question`, `.praise`) with device context. Returns `.sent(id:)`, `.queued` (offline, delivered later) or `.rejected(reason:)`. Never throws. |
| `await RevenueHog.flush()` | Sends buffered events and retries the offline queue now. |
| `RevenueHog.reset()` | Forgets the user on logout; issues a fresh anonymous id. Device enrollment survives. Queued requests and unsent events keep the user they were recorded under and still deliver. |
| `await RevenueHog.installId` | This install's id (`UUID().uuidString`, uppercase), kept in the Keychain and unchanged by `reset()`. `nil` before `configure()`. |
| `await RevenueHog.appAccountToken` | The same id as a `UUID`, for StoreKit's `appAccountToken` purchase option. |
| `await RevenueHog.paywall(for:fallback:forceVariant:)` | Returns the ordered products a paywall should offer, as a `Paywall`. Never fails: it falls back to the list you pass. |
| `RevenueHog.paywallShown(_:rendered:)` | Reports that the paywall appeared, with the product IDs that rendered. Does nothing outside an experiment or for a preview. |
| `RevenueHog.presentChurnSurvey(productId:)` | Shows the churn survey sheet now and records the answer. Returns `.option(key, additionalInfo:)`, `.other(text, additionalInfo:)`, `.skipped` or `.notShown`. `additionalInfo` is the optional "Tell us more" text, set only when the survey's Allow additional info setting is on. |

### Options

```swift
RevenueHog.configure(options: Options(
    baseURL: URL(string: "https://hog.internal.example")!, // self-hosted or dev
    enableAutoAttribution: true,                            // default
    logLevel: .debug,                                       // default .warn
    enableChurnSurveyAutoTrigger: true,                     // default
    enableAdServicesAttribution: true                       // default
))
```

### StoreKit `appAccountToken`

Pass the install id with the purchase so App Store server notifications
carry it:

```swift
var options: Set<Product.PurchaseOption> = []
if let token = await RevenueHog.appAccountToken {
    options.insert(.appAccountToken(token))
}
let result = try await product.purchase(options: options)
```

## Events, feedback and Apple Ads

```swift
RevenueHog.track("onboarding_step", properties: ["step": "welcome", "index": 0])
RevenueHog.track("trial_started")

let result = await RevenueHog.sendFeedback(
    kind: .bug, message: "Export crashes on iPad", rating: 2,
    data: ["screen": "export"]
)
```

Event names are snake_case, start with a letter, at most 48 characters, and
may not start with `rh_`; invalid names are dropped with a warning. The
server keeps at most 32 distinct names per app. A batch goes out when 20
events are waiting, about 10 seconds after the first one, on `flush()`, and
on the next launch; offline batches wait in the persistent queue.

Feedback adds `osVersion`, `deviceModel`, `locale` and `appVersion` to
`metadata` (your own keys win). `message` is required (max 5000
characters), `rating` is 1 to 5, and `data`/`metadata` are limited to 8 KB
of JSON each.

**Apple Ads (AdServices).** On the first launch after `configure()` the SDK
reads `AAAttribution.attributionToken()` (iOS 14.3+, macOS 11.1+; skipped
where AdServices is unavailable) and sends it once per install to
`POST /api/sdk/v1/adservices` with the install id, app version, storefront
and environment (`production`, `sandbox` or `debug`). The server resolves
the campaign with Apple later. The token carries no user identifier and
needs no ATT prompt. Turn it off with `enableAdServicesAttribution: false`.

## Paywall products from the dashboard

Ask RevenueHog which products a paywall should offer, in what order. The
answer comes from the dashboard, where you can change it or A/B test it
without an app update:

```swift
let paywall = await RevenueHog.paywall(
    for: "pro", fallback: ["com.example.pro.annual", "com.example.pro.monthly"]
)
let products = try await paywall.products() // loaded and sorted to menu order
// … render …
RevenueHog.paywallShown(paywall, rendered: products.map(\.id))
```

`paywall` never fails. It tries a fresh cache, then a short network fetch,
then a stale cache, then your `fallback` list. Render in the returned
order, and call `paywallShown` once the paywall is on screen so experiments
count real exposures. `paywall.isFallback` tells you when the compiled-in
list is showing, and `forceVariant:` previews a named variant in builds
that are not production.

## Churn survey

Ask why someone is leaving, with the options you configure in the
RevenueHog dashboard (Retention, Churn survey). Single choice plus an
optional "Other" text field. Options are shuffled per user when the
dashboard says so, "Other" always stays last, and the order shown is sent
with the answer so position bias can be measured. A survey appears at most
once per user per 90 days (configurable), and the dashboard's sample rate
applies. Skips are recorded too, so response rates are honest. Do not ask
for personal data in the "Other" field.

It shows on its own on the first launch after StoreKit renewal info says
auto-renew is off (once per cancellation). For your own "Manage
subscription" button, call it first:

```swift
Button("Manage subscription") {
    Task {
        await RevenueHog.presentChurnSurvey(productId: "pro.monthly")
        try? await AppStore.showManageSubscriptions(in: scene)
    }
}
```

The "Other", "Skip" and "Send" labels ship localized in the package bundle
(17 locales, English fallback); the survey title, options and placeholder
come localized from the dashboard.

## Customer opens

`configure()` sends one `POST /api/sdk/v1/open` per device per UTC day with
the current app user id, so every person who opens the app is a customer in
the dashboard, not only subscribers. The first `identify(userId:)` sends the
anonymous id along so the server merges the two.

## With and without the SDK

| You want | SDK needed? |
|---|---|
| Revenue feed, MRR, churn, push alerts | No. Your App Store Connect key covers it. |
| Know which of your users made a purchase | Yes |
| Device model, OS version and locale on customer profiles | Yes |
| Custom attributes (`plan`, `cohort`) | Yes |
| Change or A/B test paywall products without a release | Yes |
| Churn survey when a subscriber turns off auto-renew | Yes |
| Funnel events and in-app feedback | Yes |
| Apple Ads campaign for each install | Yes |
| Users who never pay counted as customers | Yes |

## Behavior notes

- **Never crashes your app.** Every failure is swallowed into the debug log.
  Calling any method before `configure` is a logged no-op.
- **Offline-safe.** Undeliverable requests (network down, `429` rate limits,
  `5xx`) retry with exponential backoff (max 3 attempts), then persist to a
  small on-disk queue (cap 100) that flushes on the next launch/call. A full
  queue drops a new event batch rather than an older request, and a request
  that needs room takes it from the oldest event batch first, so a backlog
  of events never takes a purchase's place in the queue.
- **Startup-safe.** Calls made while enrollment is still in flight wait up
  to 10 seconds for the device token, then go out unattested so a slow first
  launch still delivers data.
- **Idempotent where it can be.** Identify and attribute dedupe server-side,
  and the SDK skips transactions it already reported for the current user.
  Events are best effort: the server keeps no event id, so a batch whose
  response was lost is stored twice, and a full offline queue drops new
  batches first. Feedback whose response was lost is stored twice too.
- **Private.** No IDFA, no fingerprinting. What goes out: your user id (or
  an anonymous UUID); bundle id, OS version, device model, locale and app
  version; attributes you pass; the events, feedback and churn-survey
  answers your app sends; purchase and product ids, with the Apple-signed
  transaction JWS and StoreKit's environment; the App Attest enrollment and
  the device token it earns; a per-install ID (a Keychain UUID that
  survives reinstalls, for experiment assignment and Apple Ads attribution)
  with the paywall experiment shown; and, unless
  `enableAdServicesAttribution` is off, the Apple Ads attribution token with
  the storefront country. The API contract in the repo's README lists every
  field.

## Troubleshooting

- **Nothing shows up**: set `logLevel: .debug` to watch requests, and make
  sure your app's ASC key is connected in the RevenueHog dashboard (the
  server maps your bundle id to your org through it).
- **Customers show as "unverified"**: expected on simulator. On a physical
  device it usually means the App Attest capability is missing from the app
  target; DEBUG builds tell you loudly at launch.
- **Purchases appear but are not linked to users**: call
  `identify(userId:)` after login; earlier purchases re-attribute
  automatically.
- **Sandbox purchases**: attribution works in sandbox too; the dashboard
  hides sandbox data unless you enable it in settings.
- **Self-hosting**: point `Options.baseURL` at your deployment. The paths
  are the ones listed under "API contract" in the repo's README.

## Tests

```sh
swift test   # at the repo root, where Package.swift lives
```

Queue persistence, payload encoding, retry/backoff, identity aliasing, the
App Attest enrollment state machine, and the entitlement self-check are
covered against mocked transport and attest-service seams. No network, no
device, no Keychain needed.
