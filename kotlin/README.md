# RevenueHog Android SDK

`com.revenuehog:revenuehog-android`, the Android SDK for
[RevenueHog](https://revenuehog.dev). Kotlin, minSdk 24, zero dependencies:
it uses `HttpURLConnection` and `org.json`, which ship with the platform.

RevenueHog reads your Google Play revenue from Google, so the live feed,
metrics and push alerts work before you install anything. This SDK adds
what Google cannot tell a server:

- which of your users made each purchase, under the user ID your app
  already uses, and the same ID as on iOS
- OS version, device model, locale and your own attributes on every
  customer profile
- paywall products you change or A/B test from the dashboard, without an
  app update
- a churn survey, funnel events and in-app feedback

It takes one line in `Application.onCreate()`. See
[With and without the SDK](#with-and-without-the-sdk) for the full split.

## Install

The artifact is not on Maven Central yet. Publish it to your local Maven
repository from a checkout of this repo:

```sh
git clone https://github.com/Parra-Inc/revenue-hog-sdks
cd revenue-hog-sdks/kotlin
./gradlew :revenuehog-android:publishToMavenLocal
```

Then add `mavenLocal()` to your repositories and depend on it:

```kotlin
// build.gradle.kts
dependencies {
    implementation("com.revenuehog:revenuehog-android:0.5.3")
}
```

You can also include the module from source.

## Quickstart

One required line, in `Application.onCreate()`:

```kotlin
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        RevenueHog.configure(this) // ← the one line, no key needed
    }
}
```

When you know who the user is:

```kotlin
RevenueHog.identify("user_42")
```

Anything reported before login (under a persisted anonymous id) is
re-attributed to `user_42`.

### How auth works

There is no API key. The server maps requests to your org by package name,
looking first for a connected Google Play app and then for an App Store app
with the same ID. Identity data from this SDK is labeled **unverified** in
the RevenueHog dashboard until attestation support lands (Play Integrity is
planned).

### Attributing purchases

Linking a Play purchase to the current user takes the purchase token, which
every Play event for that subscription carries. Either wrap your Play
Billing listener:

```kotlin
val listener = RevenueHog.billingListener(myListener) as PurchasesUpdatedListener
val billingClient = BillingClient.newBuilder(context)
    .setListener(listener)
    .enablePendingPurchases()
    .build()
```

Or call `attributePurchase` yourself from your `PurchasesUpdatedListener`:

```kotlin
override fun onPurchasesUpdated(result: BillingResult, purchases: List<Purchase>?) {
    purchases?.forEach { purchase ->
        RevenueHog.attributePurchase(
            purchaseToken = purchase.purchaseToken,
            productId = purchase.products.firstOrNull(),
        )
    }
}
```

`billingListener` is built with reflection, so the SDK itself never depends
on Play Billing. If the billing library is not on the classpath it hands
back your delegate untouched.

## API reference

| Call | What it does |
|---|---|
| `RevenueHog.configure(context, options = Options())` | Sets up the SDK. Call once in `Application.onCreate()`. Never throws. |
| `RevenueHog.identify(userId)` | Links the anonymous id (and prior reports) to your user id. |
| `RevenueHog.setAttributes(map)` | Attaches flat string key/values to the user's profile. |
| `RevenueHog.attributePurchase(purchaseToken, productId?)` | Links a Play purchase to the current user. |
| `RevenueHog.billingListener(delegate?)` | Reflection-based `PurchasesUpdatedListener` wrapper (see above). |
| `RevenueHog.reset()` | Forgets the user on logout; issues a fresh anonymous id. Queued requests and unsent events keep the user they were recorded under and still deliver. |
| `RevenueHog.flush()` | Sends buffered events and retries the offline queue. |
| `RevenueHog.installId` | This install's id, an uppercase UUID string, unchanged by `reset()`. `null` before `configure()`. |
| `RevenueHog.track(name, properties?)` | Records a funnel milestone (snake_case name, flat map of strings, numbers, booleans). Persisted, sent in batches of up to 50. |
| `RevenueHog.sendFeedback(kind, message, rating?, data?, metadata?, onResult?)` | Sends in-app feedback (`FeedbackKind.BUG`, `IDEA`, `QUESTION`, `PRAISE`) with device context. `onResult` (SDK thread) gets `FeedbackResult.Sent(id)`, `Queued` or `Rejected(reason)`. |
| `RevenueHog.paywall(entitlement, fallback, forceVariant?, onResult)` | Fetches the ordered products a paywall should offer, as a `Paywall`. Never fails: it falls back to the list you pass. `onResult` runs on the SDK thread. |
| `RevenueHog.paywallShown(paywall, rendered)` | Reports that the paywall appeared, with the product IDs that rendered. Does nothing outside an experiment or for a preview. |
| `RevenueHog.presentChurnSurvey(activity, productId?, onResult?)` | Shows the churn survey dialog now and records the answer. |
| `RevenueHog.checkPurchasesForChurn(activity, purchases)` | Pass Play Billing purchases; shows the survey once when a subscription's auto-renew turns off. |
| `RevenueHog.autoRenewChanged(activity, purchaseToken, willAutoRenew, productId?)` | Same, for apps that track renewal state themselves. |

### Options

```kotlin
RevenueHog.configure(this, Options(
    baseUrl = "https://hog.internal.example", // self-hosted or dev
    logLevel = LogLevel.DEBUG,                // default WARN
    enableChurnSurveyAutoTrigger = true,      // default
))
```

### Install id

`RevenueHog.installId` is the same per-install UUID the iOS SDK hands to
StoreKit as `appAccountToken`. Play Billing has no `appAccountToken`; if you
want a per-install key on Play purchases, pass it to
`BillingFlowParams.Builder.setObfuscatedAccountId(...)` (64 characters max,
which a UUID fits).

## Paywall products from the dashboard

Ask RevenueHog which products a paywall should offer, in what order. The
answer comes from the dashboard, where you can change it or A/B test it
without an app update:

```kotlin
RevenueHog.paywall("pro", listOf("com.example.pro.annual")) { paywall ->
    // load paywall.productIds through Play Billing, render in that order
    RevenueHog.paywallShown(paywall, renderedProductIds)
}
```

`paywall` never fails. It tries a fresh cache, then a short network fetch,
then a stale cache, then your fallback list. The callback runs on the SDK's
background thread, so hop to the main thread before touching views. Render
in the returned order, and call `paywallShown` once the paywall is on
screen so experiments count real exposures. `paywall.isFallback` tells you
when the compiled-in list is showing, and `forceVariant` previews a named
variant in debuggable builds.

## Events and feedback

```kotlin
RevenueHog.track("onboarding_step", mapOf("step" to "welcome", "index" to 0))
RevenueHog.sendFeedback(FeedbackKind.BUG, "Export crashes", rating = 2) { result -> }
```

Same rules as the other SDKs: snake_case event names (max 48 characters,
no `rh_` prefix), batches of up to 50 sent when 20 are waiting, about 10
seconds after the first, on `flush()` and on the next launch. Feedback adds
`osVersion`, `deviceModel`, `locale` and `appVersion` to `metadata`; offline
feedback is queued and delivered later.

**Apple Ads (AdServices) does not apply on Android.** It is an Apple-only
attribution framework, so there is no `sendAdServicesToken` here. Use Play
Install Referrer or your ad network's SDK for Android install attribution.

## Churn survey

Ask why someone is leaving, with the options you configure in the
RevenueHog dashboard (Retention, Churn survey). Single choice plus an
optional "Other" text field. Options are shuffled per user when the
dashboard says so, "Other" always stays last, and the order shown is sent
with the answer so position bias can be measured. A survey appears at most
once per user per 90 days (configurable), and the dashboard's sample rate
applies. Skips are recorded too, so response rates are honest. Do not ask
for personal data in the "Other" field.

The SDK ships a platform `AlertDialog`, so there is nothing to build:

```kotlin
// Before opening subscription management:
RevenueHog.presentChurnSurvey(activity, productId = "pro_monthly") { result -> openPlaySubscriptions() }

// After queryPurchasesAsync, for the automatic trigger:
RevenueHog.checkPurchasesForChurn(activity, purchases)
```

The "Other", "Skip" and "Send" labels ship as `res/values-xx` strings
(17 locales, English fallback); override any of them in your app with the
same resource names (`revenuehog_churn_survey_other`, `_skip`, `_send`).
The survey title, options and placeholder come localized from the dashboard.

## Customer opens

`configure()` sends one `POST /api/sdk/v1/open` per device per UTC day with
the current app user id, so every person who opens the app counts as a
customer. The first `identify()` sends the anonymous id so the server merges
the two.

## With and without the SDK

| You want | SDK needed? |
|---|---|
| Revenue feed, MRR, churn, push alerts | No. Your Google Play connection covers it. |
| Know which of your users made a purchase | Yes |
| The same user ID on your iOS and Android apps | Yes |
| Device model, OS version and locale on customer profiles | Yes |
| Custom attributes (`plan`, `cohort`) | Yes |
| Change or A/B test paywall products without a release | Yes |
| Churn survey when a subscriber turns off auto-renew | Yes |
| Funnel events and in-app feedback | Yes |
| Users who never pay counted as customers | Yes |

## Behavior notes

- **Never crashes your app.** Every public call is fire-and-forget onto a
  single background daemon thread; every failure is swallowed into
  `Log.d("RevenueHog", …)`. Calling anything before `configure` is a no-op.
- **Offline-safe.** Failed requests (network, `429`, `5xx`) retry with
  exponential backoff (max 3 attempts), then persist to a SharedPreferences
  queue (cap 100) that flushes on the next call or launch. A full
  queue drops a new event batch rather than an older request, and a request
  that needs room takes it from the oldest event batch first, so a backlog
  of events never takes a purchase's place in the queue.
- **Idempotent where it can be.** Identify and attribute dedupe
  server-side, and the SDK skips purchases it already reported for the
  current user. Events and feedback are best effort: one whose response was
  lost is stored twice.
- **Private.** No advertising ID, no fingerprinting. What goes out: your
  user ID (or an anonymous UUID); package name, OS version, device model,
  locale and app version; attributes you pass; the events, feedback and
  churn survey answers your app sends; Play purchase tokens and product
  IDs; and a per-install ID with the paywall experiment shown. The API
  contract in the repo's README lists every field.
- **Unverified until attested.** Requests carry no credentials, so identity
  data from this SDK is labeled unverified in the dashboard until attestation
  support (Play Integrity) lands.
- Requires the `INTERNET` permission (which your app almost certainly
  already declares).

## Troubleshooting

- **Nothing in logcat**: filter by tag `RevenueHog`; pass
  `Options(logLevel = LogLevel.DEBUG)` to watch requests.
- **Customer rows labeled unverified**: expected for this SDK today; the
  label clears once attestation support ships.
- **Purchases are not linked to users**: connect Google Play in the
  RevenueHog dashboard, and check that the package name there matches your
  app. Then call `identify` after login. Earlier purchases move to the real
  user automatically.
- **Self-hosting**: point `Options.baseUrl` at your deployment. The paths
  are the ones listed under "API contract" in the repo's README.

## Tests

```sh
cd kotlin && ./gradlew test
```

Plain JVM unit tests (no Robolectric, no emulator): payload building, queue
persistence, retry/backoff, identity aliasing, all against a fake transport
and in-memory store.
