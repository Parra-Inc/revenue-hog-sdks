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
  set (`plan`, `cohort`). The daily open adds the app's build number, time
  zone, App Store country (iOS), UI language, notification permission,
  device class and install source, for the dashboard's audience
  breakdowns. None of these is an identifier.
- **Paywall products from the dashboard.** Change which products a paywall
  offers and in what order, or A/B test them, without an app update.
- **A churn survey.** Ask a leaving subscriber why, with options you edit in
  the dashboard.
- **Automatic events.** Without a line of code: whether the rating prompt
  really appeared, how often and how long people use the app, how they answer
  permission questions, and why purchases were cancelled or failed.
- **Funnel events and in-app feedback.** `track` records onboarding and
  trial milestones. `sendFeedback` sends bug reports and ideas with device
  context attached.
- **Apple Ads attribution.** On iOS the SDK sends the AdServices token once
  per install, and the install ID with every purchase, so RevenueHog can tie an
  install and what it paid to its campaign.
- **Every user, not only payers.** One open ping per device per day makes
  each person who opens the app a user in the dashboard, and counts the day
  toward daily, weekly and monthly active users.

Revenue numbers never depend on the SDK. If it is offline or missing, your
revenue data is unaffected and customers stay anonymous. The SDKs do not
read the IDFA or the Android advertising ID, and they do no fingerprinting.
The Swift and React Native packages ship an Apple privacy manifest that
declares what they collect. Every request names the SDK and its version in an
`X-RevenueHog-SDK` header (`swift/0.8.0`, `android/0.8.0`,
`react-native/0.8.0`), so the dashboard can tell which release an app runs.

## Guides

Each SDK has its own guide with install steps, a quickstart, the full API
reference and troubleshooting.

| Guide | Package | Platform | Install |
|---|---|---|---|
| [Swift](swift/README.md) | `RevenueHog` | iOS 15+, macOS 12+, tvOS 15+, watchOS 8+ | Swift Package Manager, from this repo's URL |
| [React Native](react-native/README.md) | `@revenuehog/react-native` | React Native 0.74+ and Expo (works in Expo Go) | npm |
| [Android](kotlin/README.md) | `com.revenuehog:revenuehog-android` | Android, minSdk 24 | Local Maven publish (not on Maven Central yet) |

The wire format the SDKs share is in the
[API contract](docs/api-contract.md), for anyone calling the HTTP API
directly or self-hosting. What the SDKs record by themselves is in
[automatic events](docs/automatic-events.md). Longer walkthroughs are at
[docs.revenuehog.dev/sdks](https://docs.revenuehog.dev/sdks).

Using Claude Code? The
[RevenueHog plugin](https://github.com/Parra-Inc/revenue-hog-skills) has a
skill that adds the SDK to your app for you, plus skills for moving paywall
products to the dashboard, running paywall experiments and querying revenue.

```
/plugin marketplace add Parra-Inc/revenue-hog-skills
/plugin install revenuehog@revenuehog
```

Setup is one line at app launch on every platform, and there is no API key.
Each install proves which app is calling, once, with App Attest on iOS and
Play Integrity on Android. An install that cannot (a simulator, an
emulator, a debug Android build, Expo Go) still works: its calls are
matched to your app by bundle ID or package name and labeled unverified in
the dashboard.

## Feature parity

| Feature | Swift | React Native | Android |
|---|---|---|---|
| `configure` (one line) | Yes | Yes | Yes |
| `startWithoutTracking` (no ID, no events, one anonymous count) | Yes | Yes | Yes |
| `identify`, `setAttributes`, `reset` | Yes | Yes | Yes |
| `setUserProperties` (string, number, bool, string list; null clears) | Yes | Yes | Yes |
| `attributePurchase` | Yes (`jws` optional) | Yes (`jws` optional) | Yes (Play token) |
| Automatic purchase attribution | StoreKit 2 listener | `expo-iap` and `react-native-iap` hooks | `billingListener` wrapper |
| Install ID | `installId`, `appAccountToken` | `getInstallId()` | `installId` |
| `flush` | Yes | Yes | Yes |
| `paywall`, `paywallShown` | Yes | Yes | Yes (callback) |
| `presentChurnSurvey` | Yes, on iOS and tvOS | Yes | Yes |
| Survey when auto-renew turns off | Automatic at launch | Automatic on Android with `react-native-iap`, `autoRenewChanged` on iOS | The app calls `checkPurchasesForChurn` or `autoRenewChanged` |
| Daily open ping | Automatic | Automatic | Automatic |
| `track` (events) | Yes | Yes | Yes |
| [Automatic events](docs/automatic-events.md) | On iPhone and iPad | Yes, partly in Expo Go | Yes, without shares and screenshots |
| `sendFeedback` | Yes | Yes | Yes (callback) |
| [Messages](swift/README.md#messages) with your team, in the app | Screen on iOS and macOS, calls everywhere | [Yes](react-native/README.md#messages) | [Yes](kotlin/README.md#messages) (callback) |
| Apple Ads AdServices token | Automatic | `sendAdServicesToken(token)`, the app supplies the token | Not applicable |
| Device verification | App Attest | App Attest on iOS, Play Integrity on Android | Play Integrity |
| Off in tests by default (`enableInTests` turns it on) | Unit tests, UI tests, Detox, previews | Jest, Vitest, UI tests on both platforms, Detox, Firebase Test Lab | Instrumented tests, Robolectric, Firebase Test Lab, monkey |

Why the platforms differ:

- Swift reads StoreKit renewal info itself. React Native has no StoreKit
  access, and Play Billing needs an activity, so those take renewal state
  from the app.
- AdServices is Apple-only, and the React Native package's native code does not
  call `AAAttribution`, so the app supplies the token.
- Android tells no app about shares and screenshots, and about the rating
  prompt only after the app says that it asks for it.
- Swift and Android ship native survey UI. React Native ships a sheet
  component you mount, `<ChurnSurveyHost />`, or takes your own UI through
  the `churnSurveyPresenter` option.

All three share one version number. The only third-party dependency is
Google's Play Integrity library on Android, which device verification
needs. Changes on `main` that are not in a release yet are listed
under "Unreleased" in the [changelog](CHANGELOG.md).

## Repo layout

```
swift/           Swift package "RevenueHog"          swift test (at the repo root)
react-native/    @revenuehog/react-native            npm test && npm run build
kotlin/          com.revenuehog:revenuehog-android   ./gradlew test
docs/            the API contract and the contract for automatic events
scripts/         version check, and the copy of the capture code for React Native
```

`Package.swift` lives at the repo root so the repo URL installs with Swift
Package Manager.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). In short: no runtime
dependencies beyond Play Integrity, never crash the host app, keep it
small, bring tests.

## License

[MIT](LICENSE) © Parra LLC
