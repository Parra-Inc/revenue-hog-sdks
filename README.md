# RevenueHog SDKs

Client SDKs for [RevenueHog](https://revenuehog.dev) in Swift, React Native
and Kotlin.

RevenueHog reads revenue from the stores themselves: your App Store Connect
key, your Google Play service account or your Stripe connection. The live
feed, MRR and churn metrics, customers and push alerts all work from that,
so you can start without touching your app. The SDKs add what a store cannot
tell a server: who your users are, and what your paywall shows them.

## What the SDKs add

- **Your user IDs on purchases.** Without an SDK a customer is a handle
  derived from the store transaction, like `customer_8f3c`. With one, each
  purchase is linked to the user ID your app already uses.
- **Device details and custom attributes.** OS version, device model and
  locale on every customer profile, plus any flat key and value pairs you
  set (`plan`, `cohort`).
- **Paywall products from the dashboard.** Change which products a paywall
  offers and in what order, or A/B test them, without an app update.
- **A churn survey.** Ask a leaving subscriber why, with options you edit in
  the dashboard.
- **Funnel events and in-app feedback.** `track` records onboarding and
  trial milestones. `sendFeedback` sends bug reports and ideas with device
  context attached.
- **Apple Ads attribution.** On iOS the SDK sends the AdServices token once
  per install, so RevenueHog can tie an install to its campaign.
- **Every user, not only payers.** One open ping per device per day makes
  each person who opens the app a customer in the dashboard.

Revenue numbers never depend on the SDK. If it is offline or missing, your
revenue data is unaffected and customers stay anonymous. The SDKs do not
read the IDFA or the Android advertising ID, and they do no fingerprinting.

## The SDKs

| | Package | Platform | Install | Purchases |
|---|---|---|---|---|
| [`swift/`](swift/) | `RevenueHog` | iOS 15+, macOS 12+, tvOS 15+, watchOS 8+ | Swift Package Manager, from this repo's URL | Automatic through StoreKit 2 |
| [`react-native/`](react-native/) | `@revenuehog/react-native` | React Native and Expo (pure JS, works in Expo Go) | npm | Automatic through `react-native-iap` when installed, or one manual call |
| [`kotlin/`](kotlin/) | `com.revenuehog:revenuehog-android` | Android, minSdk 24 | Local Maven publish (not on Maven Central yet) | Play Billing listener wrapper, or one manual call |

All three have zero runtime dependencies and share one version number.

What they have in common:

- **One required line** at app launch. Everything else is optional.
- **No API key.** iOS proves which app is calling with App Attest. See
  [No API key](#no-api-key).
- **Anonymous first.** A persisted anonymous ID means purchases attribute
  before login, and `identify(userId)` moves them to the real user.
- **Safe offline.** A failed request retries with exponential backoff, at
  most 3 attempts, then waits in a persistent queue that flushes later.
  Identify and attribute are idempotent. Events and feedback are not, so
  one whose response was lost is stored twice.
- **Never crashes the host app.** Every failure ends up in a debug log.

## Quickstart

**Swift** (app `init` or `didFinishLaunching`):

```swift
RevenueHog.configure()
```

**React Native** (top of your root component or layout):

```ts
RevenueHog.configure();
```

**Android** (`Application.onCreate`):

```kotlin
RevenueHog.configure(this)
```

Then, when a user logs in. The call is the same everywhere, spelled the
platform's way:

```
identify("user_42")
```

## No API key

There is no key to copy, ship in your binary or rotate. On iOS the SDK
enrolls each install with App Attest: Apple vouches that the caller is your
genuine app, RevenueHog matches it to your account through the App Store
Connect data it already has, and the device gets a private token. Add the
App Attest capability to your app target and you are done.

Calls without attestation (the simulator, and React Native and Android
today) still work. RevenueHog matches them to your app by bundle ID or
package name and labels the data unverified in the dashboard.

Self-hosting or developing locally? Every SDK takes a base URL override in
its configure options.

## Server-driven paywall SKUs

The RevenueHog dashboard can decide which products your paywall offers, and
A/B test the offer set, without an app update. Your app keeps its paywall
UI. The SDK answers with an ordered SKU list and never comes back empty: it
tries a fresh cache, then a short network fetch, then a stale cache, then
the compiled-in fallback you pass at the call site.

**Swift**:

```swift
let paywall = await RevenueHog.paywall(
    for: "pro", fallback: ["com.example.pro.annual", "com.example.pro.monthly"]
)
let products = try await paywall.products() // loaded and sorted to menu order
// … render …
RevenueHog.paywallShown(paywall, rendered: products.map(\.id))
```

**React Native**:

```ts
const paywall = await RevenueHog.paywall('pro', ['com.example.pro.annual']);
// load paywall.productIds through your IAP library, render in that order
await RevenueHog.paywallShown(paywall, renderedProductIds);
```

**Android** (the callback runs on the SDK thread, so hop to main before
rendering):

```kotlin
RevenueHog.paywall("pro", listOf("com.example.pro.annual")) { paywall ->
    // load paywall.productIds through Play Billing, render in that order
    RevenueHog.paywallShown(paywall, renderedProductIds)
}
```

Three rules make an experiment measurable:

1. Render in the returned order. StoreKit's `Product.products(for:)` comes
   back unordered, and the order is part of what gets tested.
2. Call `paywallShown` when the paywall is on screen, after products load,
   so experiments count real exposures.
3. Keep attributing purchases. Attribution is how a purchase is credited to
   a variant.

The cache clears itself on `identify` and `reset`. QA can preview a variant
with the `forceVariant` option. The server honors it only for traffic that
is not production, and never records it.

## Churn survey and customer opens

`presentChurnSurvey` asks a leaving subscriber why, with options you
configure in the dashboard. Options are shuffled, "Other" stays last, and
the order shown is recorded. A user sees it at most once per 90 days, and
the dashboard's sample rate applies. It also shows on its own on the first
launch after auto-renew turns off. iOS reads StoreKit renewal info itself.
Android and React Native take the store's purchases or renewal state from
the app.

`configure()` also sends one open ping per device per UTC day, so everyone
who opens the app counts as a customer, not only subscribers. The first
`identify` carries the anonymous ID so the server merges that customer into
the real user.

## Feature parity

| Feature | Swift | React Native | Kotlin |
|---|---|---|---|
| `configure` (one line) | Yes | Yes | Yes |
| `identify`, `setAttributes`, `reset` | Yes | Yes | Yes |
| `attributePurchase` | Yes (`jws` optional) | Yes (`jws` optional) | Yes (Play token) |
| Automatic purchase attribution | StoreKit 2 listener | `react-native-iap` hook | `billingListener` wrapper |
| `flush` | Yes (`async`) | Yes (`Promise`) | Yes |
| `paywall`, `paywallShown` | Yes | Yes | Yes (callback) |
| `presentChurnSurvey` | Yes | Yes | Yes |
| Auto-renew-off survey trigger | Automatic (StoreKit renewal info) | Automatic on Android, `autoRenewChanged` on iOS | `checkPurchasesForChurn` or `autoRenewChanged` |
| Daily open ping | Automatic | Automatic | Automatic |
| `track` (events) | Yes | Yes | Yes |
| `sendFeedback` | Yes (`async`) | Yes (`Promise`) | Yes (callback) |
| Apple Ads AdServices token | Automatic, once per install | `sendAdServicesToken(token)` (the app supplies the token) | Not applicable |
| App Attest device auth | Yes | No (unattested) | No (unattested) |

Why the platforms differ:

- Swift reads StoreKit renewal info, so it needs no `autoRenewChanged`.
  React Native has no StoreKit access and takes renewal state from the app.
- AdServices is Apple-only, and a pure JS package cannot call
  `AAAttribution`. React Native takes the token from the app, and Kotlin has
  no equivalent.
- React Native exports `churnSurveyPresenter`, `<ChurnSurveyHost />` and
  `churnSurveyLabels` because it has no native UI of its own. Swift and
  Kotlin ship native survey UI.
- Only iOS can attest today.

## API contract

All three SDKs speak the same endpoints:

```
POST /api/sdk/v1/attest/challenge   {} -> { challenge }            (iOS enrollment)
POST /api/sdk/v1/attest             { keyId, attestation, challenge, bundleId } -> { deviceToken }
POST /api/sdk/v1/identify   { appUserId, anonymousAppUserId?, bundleId, platform, osVersion?, deviceModel?, locale?, attributes? }
POST /api/sdk/v1/attribute  { appUserId, bundleId, originalTransactionId, productId?, jws? }
POST /api/sdk/v1/paywall    { appUserId, bundleId, installId, entitlement, platform, environment?, forceVariant? }
                            -> { entitlement, skus: [{ productId, kind }], experimentId?, variantKey?, ttlSeconds }
POST /api/sdk/v1/paywall/impression { bundleId, installId, experimentId, renderedSkus, platform }
POST /api/sdk/v1/open       { appUserId, bundleId, platform, osVersion?, deviceModel?, locale? }
GET  /api/sdk/v1/churn-survey?bundleId&platform&appUserId&locale
                            -> { survey: { version, title, options, other, randomize, allowAdditionalInfo, trigger, sampleRate } | null, show, reason? }
POST /api/sdk/v1/churn-survey/response { bundleId, platform, appUserId, responseId, optionKey | otherText | skipped,
                            additionalInfo? (only when allowAdditionalInfo), surveyVersion, shownOrder, productId?, store?, environment?, occurredAt }
POST /api/sdk/v1/events    { bundleId, platform, events: [{ name, properties?, at, appUserId }] }   (max 50 per batch)
POST /api/sdk/v1/feedback  { bundleId, platform, appUserId, kind, message, rating?, data?, metadata? } -> { ok, id }
POST /api/sdk/v1/adservices { bundleId, platform, installId, token, environment, appVersion?, storefront? }  (iOS)
Authorization: Bearer dt_…          (enrolled iOS; omitted when unattested)
```

Notes on the contract:

- Identify and attribute are idempotent. Events and feedback are not: the
  server keeps no ID for them, so one whose response was lost is stored
  twice.
- `401` means a bad device token, and the SDK re-enrolls once. `429` means
  rate limited, and the SDK backs off and queues.
- On iOS, `jws` carries the StoreKit 2 signed transaction, so the purchase
  link verifies even from an unattested session.
- `installId` is a per-install UUID the SDK creates and persists, so
  experiment assignment sticks to the device. On iOS it is a Keychain item
  that does not sync and survives reinstalls.
- An empty `skus` answer means "render your compiled-in fallback".
- On iOS the SDK also sends StoreKit's AppTransaction environment, so
  TestFlight traffic is visible in experiment results.

## Repo layout

```
swift/           Swift package "RevenueHog"          swift test (at the repo root)
react-native/    @revenuehog/react-native            npm test && npm run build
kotlin/          com.revenuehog:revenuehog-android   ./gradlew test
```

`Package.swift` lives at the repo root so the repo URL installs with Swift
Package Manager.

Each directory has its own README with install steps, the full API
reference, a table of what works with and without the SDK, and
troubleshooting. Longer guides are at
[docs.revenuehog.dev/sdks](https://docs.revenuehog.dev/sdks).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). In short: zero runtime
dependencies, never crash the host app, keep it small, bring tests.

## License

[MIT](LICENSE) © Parra, Inc.
