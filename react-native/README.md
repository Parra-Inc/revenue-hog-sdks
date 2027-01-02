# @revenuehog/react-native

The React Native SDK for [RevenueHog](https://revenuehog.dev). TypeScript,
plus a small native module that proves each install is your real app (App
Attest on iOS, Play Integrity on Android) and sees what JavaScript cannot,
such as the rating prompt. It still runs in Expo Go, where that module is
missing and the SDK does everything else. Zero npm runtime dependencies.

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
- sessions, opens from notifications and links, sign-ins, cancelled
  purchases, answers to permission questions and the rating prompt,
  [recorded for you](#automatic-events)

It takes one line at startup. See
[With and without the SDK](#with-and-without-the-sdk) for the full split,
and the [other SDKs](https://github.com/Parra-Inc/revenue-hog-sdks#guides)
for Swift and Android.

## Install

```sh
npm install @revenuehog/react-native
```

The package ships native code, which autolinking picks up. Rebuild the app
once after installing:

- **Expo (development build or EAS):** `npx expo prebuild`, then build as
  usual. No config plugin is needed.
- **Bare React Native:** `cd ios && pod install`, then rebuild both apps.
- **iOS:** add the **App Attest** capability to the app target (Signing &
  Capabilities, + Capability, App Attest). With Expo, set
  `ios.entitlements` in `app.json` to
  `{ "com.apple.developer.devicecheck.appattest-environment": "production" }`.
- **Android:** nothing to do. The module brings in
  `com.google.android.play:integrity`, which needs `minSdkVersion` 23.

It needs React Native 0.74 or later and works on both the new and the
legacy architecture. In **Expo Go** there is no native module, so the SDK
skips attestation (see [Verification](#verification)) and some of the
[automatic events](#automatic-events). Everything else works as before.

This guide describes `main`. Anything listed under "Unreleased" in the
[changelog](https://github.com/Parra-Inc/revenue-hog-sdks/blob/main/CHANGELOG.md)
is not in the latest npm release yet.

Optional packages, detected when present and never required:

- `@react-native-async-storage/async-storage` keeps the SDK's state across
  relaunches. Install it for production (see [Storage](#storage)).
- `expo-application` supplies your bundle ID and app version.
- `react-native-device-info` supplies the bundle ID, app version and
  device model.
- `expo-device` supplies the device model when `react-native-device-info` is
  not installed (0.16.0 and later).
- `react-native-iap` or `expo-iap` enables automatic purchase attribution,
  records cancelled and failed purchases, and brings the Android churn
  survey trigger.
- `expo-notifications` tells when a notification opened the app.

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

Purchases reported before login (under a persisted anonymous ID) are
re-attributed to `user_42` automatically.

If your app gives guests an ID of its own, say so, and they stay one user when
they sign in:

```ts
await RevenueHog.identify(guestId, { isGuest: true });
```

More under [Guests and logins](#guests-and-logins).

### Guests and logins

RevenueHog counts one person per user ID. When an app passes a second ID, the
SDK has to know whether that is the same person:

| What happened | What the SDK makes of it |
|---|---|
| A guest signs in | The same person. Everything the guest did moves to the new ID. |
| A second ID comes within ten seconds | The same person. Some apps pass the ID of a library first and their own right after it. |
| Another ID | Another user. The SDK writes a warning to the console. |
| A guest comes after an account | Another user, as after `reset()`. |

It knows that an ID is a guest's when one of these is true:

- You pass `isGuest: true`, for example with Supabase:
  `RevenueHog.identify(user.id, { isGuest: user.is_anonymous })`.
- Firebase Authentication knows the ID as an anonymous account, and your app uses
  the native SDK (`@react-native-firebase/auth`). With the JavaScript SDK
  (`firebase/auth`) pass `isGuest: user.isAnonymous`.
- The ID starts with `$RCAnonymousID:` (RevenueCat) or `$SuperwallAlias:`
  (Superwall).

`isGuest: false` says that the ID is an account's, whatever else the SDK finds.

- **Do not call `reset()` when a guest signs in.** It starts a new user. Call it
  when somebody signs out.
- **The account keeps the ID of the guest?** Call `identify` again
  after the sign-in, without `isGuest`. With the native Firebase SDK this SDK
  notices by itself.
- **One ID per person.** Pass the same ID at every launch and on every device.
- Guests can be merged if RevenueHog first heard of them after
  December 25, 2026, and only on the install they came from.

### How auth works

There is no API key. The server maps requests to your org by bundle ID or
Android package name. On its first launch the SDK enrolls the install with
the platform's own attestation service and receives a device token, which
it sends as `Authorization: Bearer dt_...` on every later request. See
[Verification](#verification) for the details and for what happens when an
install cannot enroll.

Separately, on iOS, purchases attributed with a StoreKit 2 signed
transaction (`jws`, see below) are verified against Apple's signature, so
the purchase link is trusted even from an install that is not enrolled.

### Verification

Enrollment happens once per install, started by `configure()`:

- **iOS** uses [App Attest](https://developer.apple.com/documentation/devicecheck).
  The SDK asks the server for a challenge, has Apple attest a key over it,
  and trades the attestation for the device token.
- **Android** uses [Play Integrity](https://developer.android.com/google/play/integrity).
  The SDK asks the server for a challenge, has Google Play turn it into an
  integrity token, and trades that for the device token.

The device token is kept in the SDK's [storage](#storage). `reset()` keeps
it, because it identifies the install and not the user.

A request made while enrollment is under way waits for it, until 10
seconds after enrollment started, and then goes out without a token. `paywall` never waits. If the
server stops accepting the token (`401`), the SDK clears it, enrolls again
once in that session and resends the request. After a second `401` it runs
without a token until the next launch.

An install that cannot enroll still works. Its requests say why in an
`X-RevenueHog-Unattested` header, and the dashboard labels their identity
data **unverified**:

| Reason | When |
|---|---|
| `pending` | Enrollment had not finished when the request went out. |
| `simulator` | The app is running on an iOS simulator or an Android emulator, which cannot attest, or on the machine Google Play opens every upload on. The dashboard counts a test user. |
| `unsupported` | The native module is not in the binary (Expo Go, or an app not rebuilt since installing the package), the device has no App Attest or no current Play Store, or the server has no Play Integrity set up. |
| `enroll-failed` | Enrollment was tried and failed. The SDK tries again on the next launch. It waits 24 hours instead when the server does not know the app yet, and on Android when the build or device did not pass verification. |

On Android only the build Google Play distributes passes, on a genuine
device. A debug build, a build you sideload and a rooted device do not, so
expect `enroll-failed` during development. The app also has to be connected
to RevenueHog as a Google Play app. On iOS, development builds on a
physical device do enroll.

### Identity verification

Without a device token, anyone who knows your bundle ID can claim to be one of
your users. With **Identity verification** switched on in the dashboard (the
app's Settings tab), RevenueHog believes an install without a token only when
your server signed the user ID. Pass the signature to `identify`:

```ts
await RevenueHog.identify('user_42', { userHash: hashFromYourServer });
```

It is the HMAC-SHA256 of the user ID in hex, made with the secret that the
dashboard shows once. Keep that secret on your server. All apps of a project in
RevenueHog, such as your iOS app and your Android app, use the same secret, and
each app has its own switch. The SDK remembers the hash for this user and sends
it with `identify`, `setAttributes` and `setUserProperties`. Without a hash
these calls are ignored while the switch is on, except before the login, when
the user is still anonymous. If your app gives guests an ID, sign that one too.
Turn the switch on once most people have the version of your app that passes the
hash.

### Attributing purchases

There are two ways to link purchases to the current user.

**Automatic**: if `react-native-iap` or `expo-iap` is installed and
`autoAttribution` is on (the default), the SDK listens to the library's
purchase updates and attributes each purchase once per user. On iOS it
includes the StoreKit 2 signed transaction when the installed version
exposes it: `jwsRepresentationIos` on react-native-iap 13, the unified
`purchaseToken` on react-native-iap 14 and later and on `expo-iap`. Android
purchases are linked by their Play purchase token. You write no code, with one
exception: on iOS with `react-native-iap` 12 and 13 your app has to listen for
purchases itself, with `purchaseUpdatedListener` or `withIAPContext`. These
versions hand an unfinished purchase to the first listener only, so the SDK
leaves that place to your app and hears what your listener hears. With StoreKit 2
they tell no listener about a purchase made with
`andDangerouslyFinishTransactionAutomaticallyIOS`, so leave that option off.

**Manual**: call `attributePurchase` from your own purchase listener:

```ts
// react-native-iap 14 and later. The same code works with expo-iap.
import { Platform } from 'react-native';
import { purchaseUpdatedListener, type PurchaseIOS } from 'react-native-iap';

purchaseUpdatedListener((purchase) => {
  if (Platform.OS === 'android') {
    // Android: the Play purchase token is the ID.
    if (purchase.purchaseToken) {
      RevenueHog.attributePurchase({
        originalTransactionId: purchase.purchaseToken,
        productId: purchase.productId,
      });
    }
  } else {
    const { originalTransactionIdentifierIOS, transactionId } = purchase as PurchaseIOS;
    RevenueHog.attributePurchase({
      originalTransactionId: originalTransactionIdentifierIOS ?? transactionId ?? purchase.id,
      productId: purchase.productId,
      // The Apple-signed transaction. react-native-iap 13 calls it
      // jwsRepresentationIos; 14 and later put it in purchaseToken.
      jws: purchase.purchaseToken ?? undefined,
    });
  }
  // …your finishTransaction logic
});
```

On iOS pass the StoreKit `originalTransactionId`. On Android pass the Play
purchase token, not the order ID, because the token is what Google's own
notifications carry. Only pass `jws` on iOS. With another purchase library,
make the same call with that library's values.

### StoreKit `appAccountToken`

From 0.14.0 on the SDK reports the install with each purchase, and RevenueHog
finds the Apple Ads install behind it that way. The token is free for an ID of
your own. If you pass the install ID there already, keep it: App Store server
notifications carry it as well, so the purchase is linked at once, even if the app
never reports it. The install ID is an uppercase UUID string, which StoreKit
accepts (it must be a UUID):

```ts
import { requestPurchase } from 'react-native-iap';

const appAccountToken = await RevenueHog.getInstallId();
await requestPurchase({
  request: { ios: { sku, appAccountToken } },
  type: 'subs',
});
```

The ID survives logout and `reset()`; on React Native it lives in your
storage adapter, so it changes on reinstall.

## API reference

| Call | What it does |
|---|---|
| `RevenueHog.configure(config?)` | Sets up the SDK. Call at startup. Never throws. Calling it again replaces the previous setup. |
| `RevenueHog.startWithoutTracking(config?)` | In place of `configure`, for somebody who must not be tracked. See [Without tracking](#without-tracking). Never throws. |
| `RevenueHog.identify(userId, options?)` | Links the anonymous ID, and everything reported under it, to your user ID. Sends events tracked before login first. An empty ID, or a text such as `null`, is ignored. `{ isGuest }` says whether the ID is a guest's. See [Guests and logins](#guests-and-logins). `{ userHash }` is your server's signature of the ID. See [Identity verification](#identity-verification). |
| `RevenueHog.setAttributes(attrs)` | Attaches a flat `Record<string, string>` to the user's profile. |
| `RevenueHog.setUserProperties(props)` | Sets typed user properties the dashboard can split by: strings, numbers, booleans or string arrays (`['app_store', 'stripe']`); `null` clears a key. Max 20 per call, 32 keys per app. Retried and queued offline. Event properties also accept string arrays, e.g. a multi-select onboarding `answer`. |
| `RevenueHog.attributePurchase({ originalTransactionId, productId?, jws? })` | Links a purchase to the current user. `jws` is the StoreKit 2 signed transaction (iOS); when present the server verifies it against Apple's signature and it is sent in the `jws` field of `POST /api/sdk/v1/attribute`. |
| `RevenueHog.reset()` | Forgets the user on logout and issues a fresh anonymous ID. The install ID survives. Queued requests and unsent events still deliver under the user they were recorded for. |
| `RevenueHog.flush()` | Sends buffered events and session totals, and retries the offline queue, for example when connectivity returns. |
| `RevenueHog.getInstallId()` | Resolves this install's ID, an uppercase UUID string, for StoreKit's `appAccountToken`. Rejects before `configure()` and after `startWithoutTracking()`. |
| `RevenueHog.track(name, properties?)` | Records a funnel milestone (snake_case name, flat properties). Persisted, sent in batches of up to 50. |
| `RevenueHog.setAutomaticEventsEnabled(enabled)` | Switches [automatic events](#automatic-events) off or on at run time. Remembered across launches. `false` also throws away what was recorded and not sent yet. Can be called before `configure()`. |
| `RevenueHog.reviewPromptRequested()` | Android: call it right before you ask for the rating prompt. Records whether it appeared, and for how long. Does nothing on iOS, where the SDK sees the prompt without it. |
| `RevenueHog.purchaseStarted(productId)` | Call it right before you start a purchase. |
| `RevenueHog.purchaseCancelled(productId?)`, `purchaseFailed(productId?, error?)` | What became of the purchase. Only for purchases made without `react-native-iap` and `expo-iap`. |
| `RevenueHog.restoreFinished(ok)` | A restore was tried, and whether it worked. |
| `RevenueHog.manageSubscriptionOpened()` | Call it when you open Google Play's subscription page or Apple's own subscription sheet. |
| `RevenueHog.signInFinished(provider, result)` | A sign-in ended. `provider` is `'google'`, `'apple'`, `'facebook'`, `'microsoft'`, `'github'`, `'x'`, `'discord'`, `'passkey'` or `'other'`, and `result` is `'finished'`, `'cancelled'` or `'failed'`. |
| `RevenueHog.notificationOpened({ remote?, button? }?)` | A notification opened the app. Only for apps without `expo-notifications`. `remote` is `true` for a push from a server and `false` for one your app scheduled, and `button` is `true` when one of its buttons opened the app. |
| `RevenueHog.screen(name)` | Says which [screen](#screens) is showing. Counted only with `'screens'` in `automaticEvents`. |
| `RevenueHog.sendFeedback({ kind, message, rating?, data?, metadata? })` | Sends in-app feedback with device context. Resolves `{ status: 'sent', id? }`, `{ status: 'queued' }` (offline or rate limited, delivered later) or `{ status: 'rejected', reason }` (invalid input, refused by the server, or could not be saved). Never rejects. |
| `RevenueHog.presentMessages(options?)` | Shows the [messages](#messages) between the person and your team as a sheet. Needs `<MessagesHost />`. |
| `<MessagesView />`, `useUnreadMessages()`, `useMessages()` | The same screen for your own navigation, the number of unread messages, and with it the threads and whether your app takes messages. |
| `RevenueHog.messageThreads()`, `messages(threadId)` | The same for a screen of your own. Rejects with a `MessagesError`. |
| `RevenueHog.sendMessage(text, { threadId?, kind?, metadata? }?)` | Sends a message, in a thread or as the first of a new one. Resolves `{ status: 'sent', threadId }`, `{ status: 'queued', threadId }` or `{ status: 'rejected', reason }`. Never rejects. |
| `RevenueHog.markSeen(threadId)` | Says that the person has seen the thread. |
| `RevenueHog.onUnreadMessages(listener)` | Calls `listener` with the number of unread messages, now and at each change. Returns a function that ends it. |
| `RevenueHog.paywall(entitlement, fallback, { forceVariant? }?)` | Resolves the ordered products a paywall should offer, as a `Paywall`. Never rejects: it falls back to the list you pass. |
| `RevenueHog.paywallShown(paywall, rendered)` | Reports that the paywall appeared, with the product IDs that rendered. Does nothing outside an experiment or for a preview. |
| `RevenueHog.sendAdServicesToken(token, { environment?, storefront?, appVersion? }?)` | iOS only: stores the Apple Ads attribution token, once per install (see below). |
| `RevenueHog.presentChurnSurvey({ productId? })` | Shows the churn survey through your `churnSurveyPresenter` (or the built-in sheet when `<ChurnSurveyHost />` is mounted) and records the answer. Resolves `{ type: 'option', key }`, `{ type: 'other', text }`, `{ type: 'skipped' }` or `{ type: 'notShown' }`. The first two carry `additionalInfo` when that field is on. |
| `RevenueHog.autoRenewChanged({ originalTransactionId, productId?, willAutoRenew })` | Reports a subscription's auto-renew state; the survey shows once per cancellation. |

### Config

All fields are optional:

```ts
RevenueHog.configure({
  baseUrl: 'https://…',           // self-hosted or dev (default https://revenuehog.dev)
  bundleId: 'com.your.app',       // pass if not auto-detectable
  autoAttribution: true,          // default, with react-native-iap or expo-iap
  storage: myStorageAdapter,      // anything with the AsyncStorage shape
  logLevel: 'warn',               // default. 'debug' | 'info' | 'warn' | 'error' | 'silent'
  storeEnvironment: 'Sandbox',    // 'Production' | 'Sandbox' | 'Xcode'
  churnSurveyPresenter: showMine, // your own survey UI (see Churn survey)
  churnSurveyAutoTrigger: true,   // default, Android with react-native-iap or expo-iap
  enableAutomaticEvents: true,    // default (see Automatic events)
  automaticEvents: AutomaticEvent.standard, // default, the groups to record
  enableMethodWrapping: true,     // default, iOS only (see Automatic events)
  ownPages: ['example.com'],      // iOS only: pages of yours to tell apart (see Automatic events)
  enableInTests: false,           // default (see Tests)
});
```

Without a detectable bundle ID the SDK warns and sends `unknown`, which
the server cannot match to an app, so pass `bundleId` if you install
neither detection package.

React Native cannot read StoreKit's environment, so pass `storeEnvironment`
when you know it (a TestFlight build config, for example). It is sent with
paywall requests and churn survey answers, and it sets the default
environment for the Apple Ads token. Unset, a `__DEV__` build declares
`'Xcode'` on paywall requests and a release build declares nothing, which
the server reads as production.

### Without tracking

Some people must not be tracked: a child, or somebody who said no. Call
`startWithoutTracking` for them instead of `configure`, as soon as you know and at
every launch:

```ts
if (mayTrack) RevenueHog.configure();
else RevenueHog.startWithoutTracking();
```

The SDK then makes no install ID and no user, records nothing and attests nothing.
Once per install it sends the bundle ID and the platform, so that the dashboard can
say how many installs are not tracked. It does not say why. Every other call does
nothing, `getInstallId()` rejects, and
your purchases are not affected.

If `configure` ran before, the SDK stops, throws away what it had not sent, and
erases its IDs and caches from the device. Only the choice made with
`setAutomaticEventsEnabled` stays. A request that is on its way already arrives, and
what RevenueHog received before stays there. When the person may be tracked later,
call `configure`: they start as a new install.

Pass the `storage`, `bundleId` and `baseUrl` that you pass to `configure`, if any. The
SDK has to remember that this install was counted, so without AsyncStorage or a
`storage` of yours it counts nothing. In a test nothing is sent.

### Tests and previews

A test run is not a person using your app, so the SDK turns itself off for
it. You do not have to configure anything:

| Launch | How the SDK knows |
|---|---|
| Jest and Vitest | `JEST_WORKER_ID` or `VITEST` is set. |
| iOS UI tests (XCUITest and tools that drive the app through it) | The system's UI automation setting is on for as long as the test session runs. |
| Detox | The `-detoxServer` launch argument on iOS, the instrumentation on Android. |
| Android instrumented tests (Espresso, UI Automator) | An instrumentation is registered in the app's process. |
| Firebase Test Lab, including the Play pre-launch report | The `firebase.test.lab` system setting. |
| Xcode previews, `adb shell monkey`, test harness mode | The platform says so. |

While it is off, `configure()` prints one line
(`[revenuehog] Off for this launch: …`) and sends nothing: no open ping, no
events and no device enrollment. Every call resolves without doing
anything, `paywall()` resolves your fallback list and `sendFeedback()`
resolves `{ status: 'rejected' }`. `getInstallId()` still resolves the real
ID, because it comes from storage and costs no request, so a purchase flow
under test keeps working.

To exercise the integration from a test, pass `enableInTests: true`. In a
unit test also pass `fetch`, so nothing reaches a real server:

```ts
RevenueHog.configure({ enableInTests: true, storage: memoryStorage(), fetch: myFakeFetch });
```

`REVENUEHOG_DISABLED=1` in the environment turns the SDK off for any
launch, `enableInTests` included.

Everything except Jest and Vitest is read by the native module, so it needs
a native build from 0.10.0 or later, and it does not work in Expo Go. The
iOS UI automation check is compiled into debug and simulator builds only,
so App Store binaries never contain it. A tool that drives the device from
outside without instrumenting the app (Maestro on Android, for example)
cannot be seen from inside the app; skip `configure()` in the builds you
test that way.

### Storage

The SDK keeps the anonymous ID, the install ID, the device token, the
offline queue, unsent events, messages on their way, session totals with the
screens in them, the switches of automatic events, how each permission stood
last, short numbers in place of the last 20 notifications and links that
opened the app, where the app was installed from and its once-only markers in
storage. The keys to the [messages](#messages) are never in there.
`StorageAdapter` is `{ getItem, setItem, removeItem }` returning promises,
the AsyncStorage shape, so an MMKV wrapper works. `memoryStorage()` is
exported for tests.

In an adapter of your own, `getItem` has to reject when a value cannot be
read, for example from a secure store while the phone is locked. `null` means
that there is none: the SDK then makes a new anonymous ID and writes over the
one that was there. After an error it leaves everything alone, and only an
event that you track in that moment is lost.

The native code keeps a few marks of its own, because only it needs them: the
last number of widgets, on Android the last crash or hang it looked at, and on
iOS that the app is installed, which is also in the Keychain to show a
reinstall.

Without async-storage or your own adapter the SDK uses memory. Every launch
then starts over: a new anonymous ID and install ID, so paywall experiment
assignment changes, the install enrolls again, the open ping and Apple Ads
token are sent again, the offline queue is lost,
`setAutomaticEventsEnabled(false)` holds for that launch only, and on Android
a notification or link from days ago can count again. That is fine in Expo Go
during development. Install async-storage for production.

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

`paywall` never rejects. It tries a fresh cache, then one network fetch
with a 2.5 second deadline, then a stale cache, then your fallback list. So
the list you pass is what a user sees when nothing else is available. Do
not pass an empty one.

Render in the returned order, because the order is part of what gets
tested. Call `paywallShown` once the paywall is on screen, with the IDs
that rendered, so experiments count real exposures.

A `Paywall` carries:

| Property | Meaning |
|---|---|
| `skus` | The ordered list. Each has a `productId` and a `kind`: `'subscription'`, `'iap'` or `'unknown'` (fallback entries). |
| `productIds` | The same list as plain IDs |
| `entitlement` | The name you asked for |
| `experimentId`, `variantKey` | Set while an A/B test is serving this install, for your own analytics |
| `isFallback` | `true` when the compiled-in list is showing |
| `isPreview` | `true` for a `forceVariant` preview. `paywallShown` sends nothing for one. |

The cache is per entitlement and lasts as long as the server says, an hour
by default. It clears on `reset()` and when `identify` changes the user.

`{ forceVariant: 'b' }` is for QA. It previews a named variant, skips the
cache, and is honored by the server only when the build declares `Sandbox`
or `Xcode`. Those installs are kept out of experiment results.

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

Event names are lowercase snake_case, start with a letter, are at most 48
characters, and may not start with `rh_`. An invalid name is dropped with a
warning, and `validEventName(name)` is exported if you want to check one.
The server keeps at most 32 distinct names per app. A property is a string,
number, boolean or `null`, and properties over 2,048 bytes of JSON are left
off the event. The name `onboarding_step` is reserved for the onboarding
funnel and takes `step`, `index` and an optional `value`.

A batch goes out when 20 events are waiting, about 10 seconds after the
first, when the app goes to the background, on `flush()`, on `identify`, and
on the next launch. The SDK holds up to 1,000 unsent events and drops the
oldest beyond that. Offline batches wait in the offline queue.

Feedback adds `osVersion`, `deviceModel`, `locale` and `appVersion` to
`metadata`, and your own keys win. `message` is required (max 5,000
characters), `rating` is an integer from 1 to 5, and `data` and `metadata`
are limited to 8 KB of JSON each. On Android, `osVersion` is the API
level. Your team can answer it, and the person reads the answer under
[Messages](#messages). An app that only has a form needs that screen as well,
or nobody sees the answer.

**Apple Ads (AdServices).** This package does not call
`AAAttribution.attributionToken()` itself (the Swift SDK does this
automatically). Read the token in a few lines of
native code and hand it over once at launch. With Expo, a local module (`npx create-expo-module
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
module. The SDK sends the token once per install with the install ID and
app version; `environment` defaults from `storeEnvironment` in
`configure()`, else `__DEV__`. The token carries no user identifier and
needs no ATT prompt.

## Messages

People write to your team from inside the app, and read the answers there. Mount
`<MessagesHost />` once near the root of your app, and one line opens the screen:

```tsx
import RevenueHog, { MessagesHost, useUnreadMessages } from '@revenuehog/react-native';

function HelpButton() {
  const unread = useUnreadMessages();
  return <Button title={unread ? `Help (${unread})` : 'Help'} onPress={() => RevenueHog.presentMessages()} />;
}
```

For your own navigation there is the same screen as a view:

```tsx
<Stack.Screen name="Help">
  {() => (
    <MessagesView
      greeting="Hi! What can we do for you?"
      note="We usually answer within a day."
      asksForKind
    />
  )}
</Stack.Screen>
```

Messages are off for an app until you switch them on in its settings in the
dashboard. Until then the screen says "New messages are off."

It needs a new native build and storage that lasts (see [Storage](#storage)). In Expo
Go, and in a binary with an older version of this package, messages are off, and
`sendFeedback` works as before.

It follows light and dark, large text, right to left and reduced motion, and speaks
the 17 languages of the churn survey. All options can be left out:

| Option | |
|---|---|
| `title` | Above the sheet. "Messages" if left out. In your own navigation your header has the title. |
| `greeting` | Above the first message. |
| `note` | One sentence under the text field. It is not shown while nobody can answer in the app. |
| `asksForKind` | Lets the person say whether it is a question, a problem, an idea or praise. |
| `tint` | The color of the buttons and of what the person wrote. Blue if left out. |
| `locale` | The language of the screen and its dates, such as `'de'`. The one of the device if left out. |
| `metadata` | Kept with the first message of a thread, for the one who answers. |

`title`, `greeting` and `note` are shown as you pass them, so translate them
yourself. `MessagesView` takes a few more, to fit into your app:

| Option | |
|---|---|
| `onOpenThread` | Called with the ID of a thread to open, or `null` for a new one, so that your navigation can push a screen with `<MessagesView threadId={threadId} />`. Without it the view shows threads by itself. |
| `threadId` | The thread to show, or `null` for a new one. |
| `hidesNewMessageButton` | Your header has a button for a new message. |
| `colors` | `background`, `text`, `secondaryText`, `bubble`, `line`, `onTint` for what stands on the tint, and `action` for buttons that are only words. `<MessagesHost />` takes it as well. |
| `bottomInset` | Room under the text field. Only needed without `react-native-safe-area-context`. |
| `keyboardVerticalOffset` | For a view in a sheet of your own, if the text field stays under the keyboard. |

**Who can read a thread.** The SDK makes a secret key with the first message and
keeps it in the Keychain, and on Android in a file that the Keystore seals and that
no backup contains. Only this device can read what was written with it. After
`reset()`, or when somebody else signs in, the next person gets a key of their own,
and the first one finds their messages again when they are back. With a
[`userHash`](#identity-verification) the same user reads their threads on every
device. Without one, your team sees "Not verified" beside the name, because an app
can send any user ID.

**Without a connection.** A message is written down and the person sees it at once.
The SDK tries again after 2, 10 and 60 seconds, and then whenever the app is opened.
After a week it says "Not sent", with a button to try again.

**When the SDK asks for news.** Every 3 to 30 seconds while the screen is open, and
otherwise when the app comes to the front, if it shows the screen or the number and
this person wrote or got an answer in the last 60 days. An app that uses neither
makes no requests. There are no push notifications yet.

**A screen of your own:**

```ts
const threads = await RevenueHog.messageThreads();
const messages = await RevenueHog.messages(threads[0].id);
const result = await RevenueHog.sendMessage('It crashes on export', { threadId: threads[0].id });
await RevenueHog.markSeen(threads[0].id);
const stop = RevenueHog.onUnreadMessages((count) => setBadge(count));
```

A message has at most 5,000 characters. A thread that was just begun has an ID that
starts with `new:` until the server has it, and the calls take that one too.

**Privacy answers.** What people write is **Customer Support** in App Store Connect,
and **Other in-app messages** in Google Play's Data safety form: collected for app
functionality, and linked to the user.

## Automatic events

The SDK records a short list of things by itself. It uses public iOS and
Android API only and never reads any content: not what someone shares or
copies, not what a notification says, and not their photos or contacts. The
[contract](https://github.com/Parra-Inc/revenue-hog-sdks/blob/main/docs/automatic-events.md)
lists every event with its values.

| Group | What is recorded | iOS | Android |
|---|---|---|---|
| `sessions` | How often and how long the app is used, as totals per user and day | Automatic | Automatic |
| `purchases` | A purchase that was started, cancelled or failed (and why), and restores | Cancelled and failed are automatic with `react-native-iap` and `expo-iap`. One line for the others. | The same |
| `permissions` | The answer to a permission question: `allowed`, `denied`, `limited` (some photos or contacts) or `provisional` (quiet notifications), and whether it was given in the question or in Settings. Covers notifications, tracking (iOS), camera, microphone, photos, location, contacts and calendar. | Automatic | Automatic |
| `reviewPrompt` | Whether the rating prompt appeared, and for how many seconds. On iOS also that someone went to write a review in the App Store. | Automatic | One line, for the prompt |
| `manageSubscription` | Someone went to manage their subscription | Links are automatic. One line for Apple's own sheet. | One line |
| `sharing` | Something was shared or not, and which way: messages, mail, copy, AirDrop, save or other | Automatic | Not recorded |
| `screenshots` | Someone took a screenshot | Automatic | Not recorded |
| `notifications` | Someone opened the app from a notification, and whether that was a push from a server or one your app scheduled | Automatic with `expo-notifications`. One line for other libraries. | Automatic with `expo-notifications` and for pushes that Firebase shows by itself. One line for the others. |
| `links` | A link opened the app, a universal link, an App Link or one with your own scheme: which of your domains it was on, `utm_source` and `utm_campaign`. Never the rest of it. A tap on one of your own RevenueHog short links also counts for that link. | Automatic | Automatic |
| `signIn` | A sign-in finished, was cancelled or failed, and with which provider. Never who it was. | Sign in with Apple, passkeys and the system's web sign-in are automatic. One line for the others. | One line |
| `leaving` | Someone left for the app's page in Settings, the App Store or a link. Of a link only whether it was a page, a mail, a call or another app, and which of your `ownPages`. | Automatic | Not recorded |
| `reinstalls` | Someone deleted the app and is back | Automatic | Not recorded |
| `widgets` | How many of your widgets are in use | Automatic | Automatic |

Four more groups stay off until you ask for them:

| Group | What is recorded | iOS | Android |
|---|---|---|---|
| `screens` | Which screens people see, and which one they leave the app from | [One line](#screens) | The same |
| `launchTime` | How long the app takes to start | Automatic | Automatic, from Android 15 on |
| `stability` | That the app crashed, stopped responding or ran out of memory, and in which version. Not where in your code, so keep your crash reporter. | Automatic | Automatic, from Android 11 on |
| `copies` | That something was copied in the app, never what | Automatic | Automatic |

```ts
RevenueHog.configure({ automaticEvents: [...AutomaticEvent.standard, 'screens', 'stability'] });
```

The lines for what the SDK cannot see by itself:

```ts
RevenueHog.reviewPromptRequested();       // Android: right before you ask for the rating prompt
RevenueHog.purchaseStarted('pro_yearly'); // right before you start a purchase
RevenueHog.restoreFinished(true);         // when a restore is done, false when it failed
RevenueHog.manageSubscriptionOpened();    // when you open Google Play's page or Apple's own sheet
RevenueHog.signInFinished('google', 'finished'); // or 'cancelled', or 'failed'

// Only for purchases made without react-native-iap and expo-iap:
RevenueHog.purchaseCancelled('pro_yearly');
RevenueHog.purchaseFailed('pro_yearly', error);

// Only for notifications without expo-notifications, where your app hears of the tap:
RevenueHog.notificationOpened({ remote: true }); // false for one your app scheduled
```

**What needs a new build.** `sessions`, `purchases`, `notifications`,
`links`, `screens` and what you report yourself work in the build you have.
Everything else needs the SDK's native code, so rebuild the app after
updating: `signIn`, `leaving`, `reinstalls`, `widgets`, `launchTime`,
`stability` and `copies` came with 0.12.0, the others with 0.11.0. On Android
the new code also sees which of your domains a link is on, and the pushes that
Firebase shows by itself, which in an older build need `expo-notifications`
0.28.2 or later. In **Expo Go** you get sessions, screens and what you report
yourself, without the rating prompt. Nothing is recorded on the web, on a Mac,
an Apple TV or an Apple Vision Pro (an iPad app there is recognized from
visionOS 26.1 on), or while the SDK is off for a test.

Good to know:

- **Sessions.** A session ends when the app goes to the background. Someone
  who is back within 30 seconds goes on with the same one. A purchase sheet
  or a permission question does not end it. Only on Android without the native
  code of 0.11.0, so also in Expo Go, such a sheet counts as leaving the app,
  because React Native cannot tell the two apart.
- **Purchases.** A cancelled or failed purchase without a product ID gets the
  one of the last `purchaseStarted` in the past 30 minutes. Google Play names
  no product in its errors, so make that call on Android. A finished purchase
  is not recorded here, because RevenueHog learns it from the store.
- **`react-native-iap` 12 and 13 with StoreKit 2** tell only the code that
  started a purchase that it was cancelled. Pass that error to
  `purchaseFailed(productId, error)`. The SDK takes nothing but the reason
  from it and records a cancelled purchase as cancelled. If the library's
  listener reports the same purchase too, it still counts once.
- **The rating prompt.** The store decides whether it appears, and asking for
  it succeeds either way. What nobody can tell you, on any platform: how many
  stars someone gave, or whether they sent them. The SDK does not guess it
  from the seconds.
- **Permissions.** Only the status is read, never what it protects, and the
  SDK never asks for one. The first look only takes note of how things stand.
  On Android a permission that is taken away again is not recorded, because
  Android does that by itself too, when a one time permission runs out or the
  app was not used for months. Nothing is recorded on Android 12.0 (API 31),
  where asking the system about it keeps activities in memory.
- **Notifications.** The SDK asks `expo-notifications` for the last tap when
  the app comes to the front. It adds no listener and clears nothing, so your
  own handling stays as it is. If your app clears the last response as soon
  as it hears of a tap, call `notificationOpened()` there. On Android the
  SDK's own code also sees a push that Firebase shows by itself, with that
  library or without it. A tap counts once, however many of them saw it. A
  button on a notification counts when it opens the app.
- **Links.** A link counts when it opens the app or brings it back to the
  front. It does not count while the app is in use, when it is the way back
  from a sign-in, when a notification brought it, or as the address of Expo's
  development tools. On iOS the way back from a page your app opened in the
  past 10 minutes does not count either, as long as `leaving` and method
  wrapping are on. On Android one that comes from your own app or goes to the
  activity of a library does not. An app that opens every web page, like a
  browser, sends neither the domain nor the campaign of one. The SDK needs a
  build with 0.12.0 to know that it is in such an app, so leave `links` out
  until yours has one.
- **The domain of a link** is known on Android from Android 12 on, and only
  sent when your manifest declares it: `acme.com` for `*.acme.com`. In a build
  from before 0.12.0 it is left out there, and a link that starts the app twice
  in a row counts once, because React Native cannot tell a new start from a
  reload.
- **The first start after an update** from a version before 0.12.0: Android may
  still hold a notification or link from before the update. What could be such a
  one is left out that first time.
- **Links in your own widgets** look like any other on iOS. With
  `utm_source=widget` in them you can tell those apart.
- **Sign-ins.** On iOS the SDK sees what goes through the system's own sheets,
  which is what `expo-apple-authentication`, `expo-auth-session` and most
  other sign-in libraries use. One that you report as well counts once. Behind
  a sign-in service like Auth0 the SDK only sees `other`, and then takes the
  provider from your `signInFinished`. `finished` means that the provider sent
  the person back, not that your app let them in. Signing out does not count
  when the address says so (`/logout`, `/end_session`). A payment in the same
  sheet does, as Stripe's SDK opens one for some banks.
- **Ways out (iOS).** A link counts when someone really left the app for it.
  Its address is never sent. For pages of your own you can name entries in
  `ownPages`, and the one that fits is sent: `'example.com/terms'` fits
  `https://www.example.com/terms/eu?lang=en`. A page inside the app, in a web
  view or with `expo-web-browser`, is no way out. Apple's store sheet inside
  the app counts as the App Store. Ad networks use it too, so in an app with
  ads those taps count as well.
- **Reinstalls (iOS).** Deleting an app keeps its Keychain, and the SDK leaves
  a mark there. Only someone who had 0.12.0 before is seen coming back.
- **Launch time.** From the start of the process to `configure()`, so call
  that at the top of your app. Only when somebody opened the app, not when it
  was started in the background, for a push for example. Android tells which of
  the two it was from version 15 on. A launch of over 20 seconds is left out.
- **Stability.** The system tells about a crash or a hang with the next
  launch, and iOS about running out of memory once a day. On Android the first
  look only takes note, and being closed by a person, replaced by an update or
  ended by the system in the background is not recorded.
- **What travels with the sessions.** `widgets`, `screens` and `launchTime`
  are part of the totals of the day, so they need `sessions` too.
- **Method wrapping (iOS).** No notification tells an app that the rating
  prompt did not appear, that a link was opened, that something was shared or
  how a sign-in ended. For these the SDK wraps a few public methods and always
  calls the original. `enableMethodWrapping: false` leaves them alone.
  Everything else keeps working. Say it in the first `configure()`: what is
  wrapped stays wrapped until the app is closed.
- **Limits.** At most 50 of one name per install and day. The names start
  with `rh_` and do not count toward your 32.

### Android: links that open a closed app

Android may end an app that waits in the background. When a push or a link
brings it back, the activity is made again with the intent it had at first. The
new one follows in `onNewIntent`, before any JavaScript listens, and is lost:
`Linking.getInitialURL()` does not know the link either, so your app opens on
its first screen. A few lines in `MainActivity` keep it:

```kotlin
private var wasOnScreen = false

override fun onNewIntent(intent: Intent) {
  super.onNewIntent(intent)
  if (!wasOnScreen) setIntent(intent)
}

override fun onResume() {
  super.onResume()
  wasOnScreen = true
}
```

An Expo app that generates its `android` folder adds them with a config plugin
(`withMainActivity`). Without them the SDK misses a push that Firebase showed,
unless `expo-notifications` 0.28.2 or later knows of it, and before Android 15 a
link too.

### Screens

With `'screens'` in `automaticEvents`, say which screen is showing. With Expo
Router, in the root layout:

```tsx
import { useEffect } from 'react';
import { Stack, useSegments } from 'expo-router';

export default function RootLayout() {
  const segments = useSegments(); // ['user', '[id]'], never the ID itself
  const screen = segments.join('/') || 'index';
  useEffect(() => {
    RevenueHog.screen(screen);
  }, [screen]);
  return <Stack />;
}
```

With React Navigation:

```tsx
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';

export default function App() {
  const navigationRef = useNavigationContainerRef();
  const countScreen = () => {
    const name = navigationRef.getCurrentRoute()?.name;
    if (name) RevenueHog.screen(name);
  };
  return (
    <NavigationContainer ref={navigationRef} onReady={countScreen} onStateChange={countScreen}>
      <Root />
    </NavigationContainer>
  );
}
```

A screen needs a fixed name, at most 60 characters long, and a day has room
for 30 of them. Never send a path with its values filled in, a title someone
typed, a name or an ID. The same name twice in a row is one view.

### Switches

```ts
import RevenueHog, { AutomaticEvent } from '@revenuehog/react-native';

RevenueHog.configure({ enableAutomaticEvents: false });         // nothing automatic
RevenueHog.configure({ automaticEvents: ['sessions'] });        // only these groups
RevenueHog.configure({
  // all but one
  automaticEvents: AutomaticEvent.standard.filter((group) => group !== 'screenshots'),
});
RevenueHog.configure({
  // one more
  automaticEvents: [...AutomaticEvent.standard, 'screens'],
});
RevenueHog.configure({ enableMethodWrapping: false });          // iOS: keeps what needs no wrapping
RevenueHog.setAutomaticEventsEnabled(false);                    // at run time, remembered
```

Events can be switched off from the server too: a group in the dashboard, for
all apps of a project, and a single event by RevenueHog, for one SDK version. An
event is recorded only when all of them allow it.

**Apps for children** set `enableAutomaticEvents: false`.

**Apps that need consent** use the run time switch, at every launch before
`configure()` and again when the person decides:

```ts
RevenueHog.setAutomaticEventsEnabled(analyticsAllowed);
RevenueHog.configure();
```

Leave `enableAutomaticEvents` alone there. With `false` in `configure()` the
run time switch cannot turn anything on.

The switch covers automatic events and nothing else. The daily open ping and
the calls you make yourself, such as `track`, go on. If nothing at all may be
sent before someone agrees, call `configure()` after that.

A no reaches what waits: events that were not sent yet are thrown away, and a
request that failed is tried again without them. The SDK keeps today's counts
and the short numbers of the last notifications and links on the device. They
are never sent. They keep the limits, and an old open from counting after a yes.

### Privacy answers in the stores

In App Store Connect's App Privacy answers all of this is **Product
Interaction**, and in Google Play's Data safety form **App interactions**:
collected for analytics, linked to the user, and not used for tracking or
ads. An app that uses `track` declares that already. The answers are yours to
give, and they cover what your app really uses.

On iOS the package brings its own privacy manifest, so Xcode's privacy report
for your app includes the SDK. It lists everything the SDK can collect, except
for the two groups below.

Two of the groups that are off by default are something else. An app that asks
for them adds this, also for analytics and linked to the user. On iOS it goes
into your app's own privacy manifest too (`ios.privacyManifests` with Expo):

| Group | App Store Connect | Google Play |
|---|---|---|
| `stability` | **Crash Data** | **Crash logs** |
| `launchTime` | **Performance Data** | **Diagnostics** |

## Churn survey

Ask why someone is leaving, with the options you configure in the
RevenueHog dashboard (Retention, Churn survey). Single choice plus an
optional "Other" text field. With "Allow additional info" on in the
dashboard, a second optional "Tell us more" field goes with any answer.
Options are shuffled each time the survey shows when the dashboard says so,
"Other" always stays last, and the order shown is sent with the answer so
position bias can be measured. Skips are recorded too, so response rates
are honest. Do not ask for personal data in the text fields.

A survey appears at most once per 90 days on a device (the dashboard can
change the number), and the dashboard's sample rate applies. `reset()` does
not restart that clock.

### Built-in sheet

Mount `<ChurnSurveyHost />` once near the root of your app. It renders a
modal sheet matching the iOS and Android SDKs: the options in the order the
server sent them (shuffled when the dashboard says so), "Other" last with a
text field, and Skip and Send. With no `churnSurveyPresenter` configured,
`presentChurnSurvey()` and the Android auto-renew-off trigger use it. With
neither a presenter nor a mounted host, `presentChurnSurvey()` warns and
resolves `{ type: 'notShown' }`.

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

The "Other", "Skip", "Send" and "Tell us more (optional)" labels ship in
17 locales (en, ar, de, es,
fr, it, ja, ko, nl, pl, pt-BR, pt, ru, sv, tr, zh-Hans, zh-Hant), picked from
the device locale with English as the fallback; the same strings ship in the
Swift and Kotlin SDKs. The survey title, options and placeholder come
localized from the dashboard. Override labels or the locale with
`<ChurnSurveyHost labels={{ send: 'Submit' }} locale="de" />`.
`<ChurnSurveySheet survey={survey} onFinish={...} />` is the same sheet as a
controlled component if you want to drive it yourself.

`react` and `react-native` are optional peer dependencies. The SDK loads
them inside try/catch, so it also runs headless, in tests or in Node.

### Custom UI

To render the survey yourself, pass a presenter that shows
`survey.options` in the given order (then "Other" when
`survey.otherEnabled`) and resolves with the answer. A presenter takes
precedence over the built-in sheet. When `survey.allowAdditionalInfo` is
true, also offer a free-text field and return it as `additionalInfo`. A
presenter that throws is recorded as a skip.
`churnSurveyLabels(locale?, overrides?)` returns the bundled, localized
labels:

```ts
RevenueHog.configure({
  churnSurveyPresenter: (survey) => showMyChurnSheet(survey), // Promise<ChurnSurveyResult>
});

// Before opening subscription management:
await RevenueHog.presentChurnSurvey({ productId: 'pro.monthly' });
```

On Android with `react-native-iap` or `expo-iap`, `configure()` reads your
available purchases and shows the survey on the first launch after a
subscription's auto-renew turns off. `expo-iap` knows no purchases until your
app has connected to the store, so there the SDK looks again each time the
app comes to the foreground, until it finds a subscription. Turn that off
with `churnSurveyAutoTrigger: false`, or from the dashboard. On iOS, call
`autoRenewChanged()` with the renewal state you have.

## Customer opens

The SDK sends one `POST /api/sdk/v1/open` per device per UTC day with the
current app user ID, from `configure()` and each time the app returns to the
foreground. When the app was started in the background (`AppState` is
`background` at `configure()`: an iOS background fetch or silent push, an
Android headless task) the launch sends nothing, and the first change to
`active` sends it instead. An app that stays in the foreground across UTC midnight sends the new day's ping a few minutes after midnight, so a session that spans two days counts on both. Every person who opens the app is a user in the dashboard, not
only subscribers, and each day they open it counts toward daily, weekly and
monthly active users. The ping carries the app version and, when known, the
store environment (`storeEnvironment` in `configure()`, else `Xcode` in
`__DEV__`), so development and TestFlight opens stay out of production user
counts.
It also carries context for the dashboard's audience breakdowns. JavaScript
reads the time zone and the framework versions (`react-native/0.79.2`, plus
`expo/54.0.0` on Expo). The native module reads the build number, the App
Store country (iOS only), the app's UI language, notification permission
(read without prompting), device class and install source (`app_store`,
`testflight` or `xcode` on iOS, the installer package or `sideload` on
Android). Where the native module is missing, as in Expo Go, only the
JavaScript fields go out, plus a build number from `expo-application` or
`react-native-device-info` when installed. Each field is left out when
unknown, and a slow native read never holds the ping.
An `identify()` that changes the user sends the anonymous ID along so the
server merges the two. After `reset()`, the new anonymous user gets its first open ping on the
next UTC day.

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
| Sessions, opens from notifications and links, sign-ins, permission answers, cancelled purchases, the rating prompt | Yes |
| Apple Ads campaign for each install | Yes, with a few lines of native code |
| Users who never pay counted as customers | Yes |

## Behavior notes

- **One copy per app.** Two configured copies count everything twice, for
  example this package beside the Swift package or the Android SDK in the same
  app. An app that runs several React Native instances calls `configure()` in one
  of them.
- **Never throws into your app.** Every method catches its errors, logs
  them and resolves normally. A call made before `configure` logs a warning
  and does nothing: `paywall` resolves your fallback, `sendFeedback`
  resolves `rejected` and `presentChurnSurvey` resolves `notShown`. The one
  exception is `getInstallId()`, which rejects before `configure()`.
- **Offline-safe.** Identify, attribute, user properties, events, feedback,
  survey answers and the Apple Ads token retry on a network error, `429` or
  `5xx` with exponential backoff (3 attempts), then wait in a queue (cap
  100). It goes out in the order of the calls, on `configure()`, on
  `flush()`, on `identify`, and with the next request. What the server may
  get twice is in the queue before it is sent, so an app that ends loses no
  purchase. Any other `4xx` is dropped. A full queue
  takes no new event batch: the events wait in front of it, the newest 1,000.
  A request that needs room takes it from the oldest event batch, so a backlog
  of events never takes a purchase's place in the queue.
- **Not everything queues.** The daily open ping and `paywallShown` try
  twice and give up. A paywall fetch and the survey fetch try once. Session
  totals are kept for 7 days and sent again until the server has them.
- **Idempotent where it can be.** Identify and attribute dedupe
  server-side, and the SDK skips transactions it already reported for the
  current user. Every event has an ID, so one that is sent twice is stored
  once. So do every message and every feedback.
- **Purchases follow the user.** When `identify` changes the user, the SDK
  reports that user's purchases again under the new ID. A guest who comes
  after an account takes none of them over.
- **Private.** No IDFA, no advertising ID, no fingerprinting. What goes
  out: your user ID (or an anonymous UUID); bundle ID, OS version, device
  model, locale and app version; attributes you pass; the events, feedback
  and churn survey answers your app sends, and the [messages](#messages) people
  write; what the SDK records by itself
  (see [Automatic events](#automatic-events)); purchase and product IDs, with
  the Apple-signed transaction on iOS or the Play purchase token on
  Android; a per-install ID with each `identify`, open and purchase, each
  paywall request and the Apple Ads token; the Apple Ads token itself if
  your app passes one; and, once per install, the App Attest attestation or
  the Play Integrity token that enrolls it. The
  [API contract](https://github.com/Parra-Inc/revenue-hog-sdks/blob/main/docs/api-contract.md)
  lists every field.
- **Verified by attestation.** An enrolled install sends a device token
  with every request. One that could not enroll sends none, and its
  identity data is labeled unverified in the dashboard (see
  [Verification](#verification)). JWS-carrying purchases are
  transaction-verified regardless.
- **Works in Expo Go.** The native module is looked up at runtime. Without
  it the SDK runs unattested and without the automatic events only native
  code can see. Everything else behaves the same.

## Troubleshooting

- **"bundleId not detected" warning**: pass `bundleId` to `configure`, or
  install `expo-application` or `react-native-device-info`.
- **Nothing shows up**: check that the bundle ID matches an app in your
  RevenueHog org. Set `logLevel: 'debug'` to see queueing and network
  errors. A request that succeeds logs nothing.
- **No device model on customer profiles**: install `expo-device` or
  `react-native-device-info`.
- **Customer rows labeled unverified**: the install did not enroll. That is
  expected in Expo Go, on a simulator or an emulator, and in a binary built
  before the package was installed. On a physical iPhone it usually means
  the App Attest capability is missing from the app target. On Android it
  means a debug or sideloaded build, a device without a current Play Store,
  or an app that is not connected to RevenueHog as a Google Play app. See [Verification](#verification).
- **Android purchases are not linked to users**: connect Google Play in
  the RevenueHog dashboard first. With `react-native-iap` or `expo-iap` the
  SDK sends the Play purchase token for you. In a manual call, pass the token
  as `originalTransactionId`.
- **Sessions arrive, but no permissions, sign-ins, widgets or rating
  prompts**: the app was built with an older version of the package, or runs
  in Expo Go. Rebuild it. On Android the rating prompt also needs
  `reviewPromptRequested()`, and a sign-in `signInFinished()`.
- **No screens**: `screen()` counts nothing until `'screens'` is in
  `automaticEvents`.
- **No launch times on Android**: they need Android 15 or later, and
  `configure()` at the top of your app.
- **Everything is counted twice**: another copy of the SDK is configured in the
  same app, for example the Swift package.
- **Self-hosting**: point `baseUrl` at your deployment. The paths are in the
  [API contract](https://github.com/Parra-Inc/revenue-hog-sdks/blob/main/docs/api-contract.md).

## Tests

```sh
cd react-native && npm install && npm test && npm run build
```

Queueing, payload shapes, retry/backoff, identity aliasing, JWS pass-through,
device enrollment, automatic events and never-crash behavior are covered with
a mocked `fetch` and a fake native module, no network or device needed.

`ios/Capture` and `android/src/main/java/dev/revenuehog/reactnative/capture`
are copies of the Swift and Kotlin SDKs' files. Change them there, then run
`scripts/sync-capture.sh` from the root of the repo.
