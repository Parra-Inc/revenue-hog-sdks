# @revenuehog/react-native

The React Native SDK for [RevenueHog](https://revenuehog.dev). Pure
TypeScript with no native code, so it works in Expo Go. Zero runtime
dependencies.

RevenueHog reads your revenue from App Store Connect and Google Play, so
the live feed, metrics and push alerts work before you install anything.
This SDK adds what the stores cannot tell a server:

- which of your users made each purchase, under the user ID your app
  already uses
- OS version, device model, locale and your own attributes on every
  customer profile
- paywall products you change or A/B test from the dashboard, without an
  app update
- a churn survey, funnel events and in-app feedback

It takes one line at startup. See
[With and without the SDK](#with-and-without-the-sdk) for the full split.

## Install

```sh
npm install @revenuehog/react-native
```

Optional (auto-detected when present, never required):

- `@react-native-async-storage/async-storage` persists the anonymous id
  and offline queue across relaunches (recommended)
- `expo-application` or `react-native-device-info` auto-detects your
  bundle id and device model
- `react-native-iap` enables automatic purchase attribution

## Quickstart

One required line, at app startup (the top of `App.tsx` or your root layout):

```ts
import RevenueHog from '@revenuehog/react-native';

RevenueHog.configure(); // ← the one line, no key needed
```

When you know who the user is:

```ts
await RevenueHog.identify('user_42');
```

Purchases reported before login (under a persisted anonymous id) are
re-attributed to `user_42` automatically.

### How auth works

There is no API key. The server maps requests to your org by bundle id, and
identity data from this SDK is labeled **unverified** in the RevenueHog
dashboard until attestation support lands (integration with
`expo-app-integrity` is planned). One exception: on iOS, purchases attributed
with a StoreKit 2 signed transaction (`jws`, see below) are verified against
Apple's signature, so the purchase link itself is trusted today.

### Attributing purchases

React Native purchases usually flow through `react-native-iap` or
`expo-in-app-purchases`. Two options:

**Automatic**: if `react-native-iap` is installed and `autoAttribution` is
on (the default), the SDK lazily hooks `purchaseUpdatedListener` and
attributes every purchase, including the StoreKit 2 signed transaction when
the installed version exposes it: `jwsRepresentationIos` on react-native-iap
13, the unified `purchaseToken` on iOS with react-native-iap 14 and 15.
Android purchases are linked by their Play purchase token. Nothing to do.

**Manual**: call `attributePurchase` from your own purchase listener:

```ts
// react-native-iap 14/15 (iOS)
import { purchaseUpdatedListener } from 'react-native-iap';

purchaseUpdatedListener((purchase) => {
  RevenueHog.attributePurchase({
    originalTransactionId:
      purchase.originalTransactionIdentifierIOS ?? purchase.transactionId ?? purchase.id,
    productId: purchase.productId,
    // iOS: the Apple-signed transaction. react-native-iap 13 calls it
    // jwsRepresentationIos; 14+ puts it in purchaseToken.
    jws: purchase.purchaseToken ?? undefined,
  });
  // …your finishTransaction logic
});

// expo-in-app-purchases
setPurchaseListener(({ results }) => {
  for (const p of results ?? []) {
    RevenueHog.attributePurchase({
      originalTransactionId: p.originalOrderId ?? p.orderId,
      productId: p.productId,
    });
  }
});
```

### StoreKit `appAccountToken`

Pass the install id as StoreKit's `appAccountToken` so App Store server
notifications for the purchase carry it. It is an uppercase UUID string,
which StoreKit accepts (it must be a UUID):

```ts
import { requestPurchase } from 'react-native-iap';

const appAccountToken = await RevenueHog.getInstallId();
await requestPurchase({
  request: { ios: { sku, appAccountToken } },
  type: 'subs',
});
```

The id survives logout and `reset()`; on React Native it lives in your
storage adapter, so it changes on reinstall.

## API reference

| Call | What it does |
|---|---|
| `RevenueHog.configure(config?)` | Sets up the SDK. Call once at startup. Never throws. |
| `RevenueHog.identify(userId)` | Links the anonymous id (and everything reported under it) to your user id. |
| `RevenueHog.setAttributes(attrs)` | Attaches a flat `Record<string, string>` to the user's profile. |
| `RevenueHog.attributePurchase({ originalTransactionId, productId?, jws? })` | Links a purchase to the current user. `jws` is the StoreKit 2 signed transaction (iOS); when present the server verifies it against Apple's signature and it is sent in the `jws` field of `POST /api/sdk/v1/attribute`. |
| `RevenueHog.reset()` | Forgets the user on logout; issues a fresh anonymous id. Queued requests and unsent events keep the user they were recorded under and still deliver. |
| `RevenueHog.flush()` | Sends buffered events and retries the offline queue, for example when connectivity returns. |
| `RevenueHog.getInstallId()` | Resolves this install's id, an uppercase UUID string, for StoreKit's `appAccountToken`. Rejects before `configure()`. |
| `RevenueHog.track(name, properties?)` | Records a funnel milestone (snake_case name, flat properties). Persisted, sent in batches of up to 50. |
| `RevenueHog.sendFeedback({ kind, message, rating?, data?, metadata? })` | Sends in-app feedback with device context. Resolves `{ status: 'sent', id? }`, `{ status: 'queued' }` or `{ status: 'rejected', reason }`. Never rejects. |
| `RevenueHog.paywall(entitlement, fallback, { forceVariant? }?)` | Resolves the ordered products a paywall should offer, as a `Paywall`. Never rejects: it falls back to the list you pass. |
| `RevenueHog.paywallShown(paywall, rendered)` | Reports that the paywall appeared, with the product IDs that rendered. Does nothing outside an experiment or for a preview. |
| `RevenueHog.sendAdServicesToken(token, { environment?, storefront?, appVersion? }?)` | iOS only: stores the Apple Ads attribution token, once per install (see below). |
| `RevenueHog.presentChurnSurvey({ productId? })` | Shows the churn survey through your `churnSurveyPresenter` (or the built-in sheet when `<ChurnSurveyHost />` is mounted) and records the answer. Resolves `{ type: 'option' \| 'other' \| 'skipped' \| 'notShown' }`. |
| `RevenueHog.autoRenewChanged({ originalTransactionId, productId?, willAutoRenew })` | Reports a subscription's auto-renew state; the survey shows once per cancellation. |

### Config

All fields are optional:

```ts
RevenueHog.configure({
  baseUrl: 'https://…',           // self-hosted or dev (default https://revenuehog.dev)
  bundleId: 'com.your.app',       // pass if not auto-detectable
  autoAttribution: true,          // default, hooks react-native-iap when installed
  storage: myStorageAdapter,      // anything with the AsyncStorage shape
  logLevel: 'warn',               // 'debug' | 'info' | 'warn' | 'error' | 'silent'
  storeEnvironment: 'Sandbox',    // 'Production' | 'Sandbox' | 'Xcode', for paywall experiments
  churnSurveyPresenter: showMine, // your own survey UI (see Churn survey)
  churnSurveyAutoTrigger: true,   // default, Android with react-native-iap
});
```

`StorageAdapter` is just `{ getItem, setItem, removeItem }` returning
promises, so an MMKV wrapper or SecureStore works.

React Native cannot read StoreKit's environment, so pass `storeEnvironment`
when you know it (a TestFlight build config, for example). Unset, a
`__DEV__` build declares `'Xcode'` and a release build declares nothing,
which the server reads as production.

## Paywall products from the dashboard

Ask RevenueHog which products a paywall should offer, in what order. The
answer comes from the dashboard, where you can change it or A/B test it
without an app update:

```ts
const paywall = await RevenueHog.paywall('pro', [
  'com.example.pro.annual',
  'com.example.pro.monthly',
]);
// load paywall.productIds through your IAP library, render in that order
await RevenueHog.paywallShown(paywall, renderedProductIds);
```

`paywall` never rejects. It tries a fresh cache, then a short network
fetch, then a stale cache, then your fallback list. Render in the returned
order, and call `paywallShown` once the paywall is on screen so experiments
count real exposures. `paywall.isFallback` tells you when the compiled-in
list is showing, and `{ forceVariant: 'b' }` previews a named variant in
builds that are not production.

## Events, feedback and Apple Ads

```ts
RevenueHog.track('onboarding_step', { step: 'welcome', index: 0 });
RevenueHog.track('trial_started');

const result = await RevenueHog.sendFeedback({
  kind: 'bug', // 'bug' | 'idea' | 'question' | 'praise'
  message: 'Export crashes on iPad',
  rating: 2,
  data: { screen: 'export' },
});
```

Event names are snake_case, start with a letter, at most 48 characters, and
may not start with `rh_`. A batch goes out when 20 events are waiting, about
10 seconds after the first, on `flush()`, and on the next launch; offline
batches wait in the persistent queue (install async-storage so it survives
relaunches). Feedback adds `osVersion`, `deviceModel`, `locale` and
`appVersion` to `metadata`; `message` is required (max 5000 characters),
`rating` is 1 to 5.

**Apple Ads (AdServices).** This package is pure JS, so it cannot call
`AAAttribution.attributionToken()` itself (the Swift SDK does this
automatically). Read the token in a few lines of native code and hand it
over once at launch. With Expo, a local module (`npx create-expo-module
--local adservices`) whose Swift function is:

```swift
import AdServices

AsyncFunction("attributionToken") { () -> String? in
  if #available(iOS 14.3, *) { return try? AAAttribution.attributionToken() }
  return nil
}
```

Then in JS (iOS only; the call is ignored on Android):

```ts
const token = await AdServices.attributionToken();
if (token) RevenueHog.sendAdServicesToken(token);
```

A bare React Native app can expose the same function through a native
module. The SDK sends the token once per install with the install id and
app version; `environment` defaults from `storeEnvironment` in
`configure()`, else `__DEV__`. The token carries no user identifier and
needs no ATT prompt.

## Churn survey

Ask why someone is leaving, with the options you configure in the
RevenueHog dashboard (Retention, Churn survey). Single choice plus an
optional "Other" text field. Options are shuffled per user when the
dashboard says so, "Other" always stays last, and the order shown is sent
with the answer so position bias can be measured. A survey appears at most
once per user per 90 days (configurable), and the dashboard's sample rate
applies. Skips are recorded too, so response rates are honest. Do not ask
for personal data in the "Other" field.

### Built-in sheet

Mount `<ChurnSurveyHost />` once near the root of your app. It renders a
modal sheet matching the iOS and Android SDKs: the options in the order the
server sent them (shuffled when the dashboard says so), "Other" last with a
text field, and Skip and Send. With no `churnSurveyPresenter` configured,
`presentChurnSurvey()` and the Android auto-renew-off trigger use it.

```tsx
import RevenueHog, { ChurnSurveyHost } from '@revenuehog/react-native';

RevenueHog.configure();

export default function App() {
  return (
    <>
      <Root />
      <ChurnSurveyHost />
    </>
  );
}

// Before opening subscription management:
await RevenueHog.presentChurnSurvey({ productId: 'pro.monthly' });
```

The "Other", "Skip" and "Send" labels ship in 17 locales (en, ar, de, es,
fr, it, ja, ko, nl, pl, pt-BR, pt, ru, sv, tr, zh-Hans, zh-Hant), picked from
the device locale with English as the fallback; the same strings ship in the
Swift and Kotlin SDKs. The survey title, options and placeholder come
localized from the dashboard. Override labels or the locale with
`<ChurnSurveyHost labels={{ send: 'Submit' }} locale="de" />`.
`<ChurnSurveySheet survey={survey} onFinish={...} />` is the same sheet as a
controlled component if you want to drive it yourself.

`react` and `react-native` are optional peer dependencies: they are only
loaded when the sheet renders, so headless use of the SDK is unaffected.

### Custom UI

To render the survey yourself, pass a presenter that shows
`survey.options` in the given order (then "Other" when
`survey.otherEnabled`) and resolves with the answer. A presenter takes
precedence over the built-in sheet. `churnSurveyLabels()` returns the
bundled, localized button labels:

```ts
RevenueHog.configure({
  churnSurveyPresenter: (survey) => showMyChurnSheet(survey), // Promise<ChurnSurveyResult>
});

// Before opening subscription management:
await RevenueHog.presentChurnSurvey({ productId: 'pro.monthly' });
```

On Android with `react-native-iap`, `configure()` reads
`autoRenewingAndroid` and shows the survey on the first launch after
auto-renew turns off. On iOS, call `autoRenewChanged()` with the renewal
state you have.

## Customer opens

`configure()` sends one `POST /api/sdk/v1/open` per device per UTC day with
the current app user id, so every person who opens the app counts as a
customer. The first `identify()` sends the anonymous id so the server merges
the two.

## With and without the SDK

| You want | SDK needed? |
|---|---|
| Revenue feed, MRR, churn, push alerts | No. Your store connection covers it. |
| Know which of your users made a purchase | Yes |
| Device model, OS version and locale on customer profiles | Yes |
| Custom attributes (`plan`, `cohort`) | Yes |
| Change or A/B test paywall products without a release | Yes |
| Churn survey when a subscriber is leaving | Yes |
| Funnel events and in-app feedback | Yes |
| Apple Ads campaign for each install | Yes, with a few lines of native code |
| Users who never pay counted as customers | Yes |

## Behavior notes

- **Never crashes your app.** All methods swallow errors into the debug log
  and resolve normally. Calling anything before `configure` is a logged no-op.
- **Offline-safe.** Failed requests (network, `429`, `5xx`) retry with
  exponential backoff (max 3 attempts), then persist to a queue (cap 100)
  that flushes on the next call, `flush()` or relaunch. A full
  queue drops a new event batch rather than an older request, and a request
  that needs room takes it from the oldest event batch first, so a backlog
  of events never takes a purchase's place in the queue.
- **Idempotent where it can be.** Identify and attribute dedupe
  server-side, and the SDK skips transactions it already reported for the
  current user. Events and feedback are best effort: one whose response was
  lost is stored twice.
- **Private.** No IDFA, no advertising ID, no fingerprinting. What goes
  out: your user ID (or an anonymous UUID); bundle ID, OS version, device
  model, locale and app version; attributes you pass; the events, feedback
  and churn survey answers your app sends; purchase and product IDs, with
  the Apple-signed transaction on iOS or the Play purchase token on
  Android; a per-install ID with the paywall experiment shown; and the
  Apple Ads token if your app passes one. The API contract in the repo's
  README lists every field.
- **Unverified until attested.** Requests carry no credentials, so identity
  data from this SDK is labeled unverified in the dashboard until attestation
  support lands. JWS-carrying purchases are transaction-verified regardless.
- **Works in Expo Go.** No native modules. Without async-storage installed
  it falls back to in-memory storage, so the anonymous ID does not survive
  relaunches. That is fine for development. Install async-storage for
  production.

## Troubleshooting

- **"bundleId not detected" warning**: pass `bundleId` to `configure`, or
  install `expo-application` or `react-native-device-info`.
- **Nothing shows up**: set `logLevel: 'debug'` to watch requests, and check
  the bundle id matches an app in your RevenueHog org.
- **Customer rows labeled unverified**: expected for this SDK today; the
  label clears once attestation support ships.
- **Android purchases are not linked to users**: connect Google Play in
  the RevenueHog dashboard first. With `react-native-iap` the SDK sends the
  Play purchase token for you. In a manual call, pass the token as
  `originalTransactionId`.
- **Self-hosting**: point `baseUrl` at your deployment. The paths are the
  ones listed under "API contract" in the repo's README.

## Tests

```sh
cd react-native && npm install && npm test && npm run build
```

Queueing, payload shapes, retry/backoff, identity aliasing, JWS pass-through,
and never-crash behavior are covered with a mocked `fetch`, no network needed.
