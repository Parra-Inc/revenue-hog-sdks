# RevenueHog Android SDK

`com.revenuehog:revenuehog-android`, the Android SDK for
[RevenueHog](https://revenuehog.dev). Kotlin, minSdk 24, and one
dependency: Google's Play Integrity library, which is how an install proves
itself to RevenueHog (see [How auth works](#how-auth-works)). Everything
else uses `HttpURLConnection` and `org.json`, which ship with the platform.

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
- how often people use the app and what brings them back, how they answer
  permission questions, who backs out of a purchase, and whether the rating
  prompt appeared

It takes one line in `Application.onCreate()`. See
[With and without the SDK](#with-and-without-the-sdk) for the full split,
and the [other SDKs](../README.md) for Swift and React Native.

## Install

The artifact is not on Maven Central yet. Publish it to your local Maven
repository from a checkout of this repo. The build needs the Android SDK
(set `ANDROID_HOME` or add a `local.properties`) and Java 11 or later:

```sh
git clone https://github.com/Parra-Inc/revenue-hog-sdks
cd revenue-hog-sdks/kotlin
./gradlew :revenuehog-android:publishToMavenLocal
```

Then add `mavenLocal()` to your repositories and depend on it:

```kotlin
// build.gradle.kts
dependencies {
    implementation("com.revenuehog:revenuehog-android:0.16.0")
}
```

You can also include the module from source. It compiles against SDK 35
with Java 11.

This guide describes `main`. Anything listed under "Unreleased" in the
[changelog](../CHANGELOG.md) is not in the latest tag yet.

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

Anything reported before login (under a persisted anonymous ID) is
re-attributed to `user_42`.

If your app gives guests an ID of its own, say so, and they stay one user when
they sign in:

```kotlin
RevenueHog.identify(guestId, isGuest = true)
```

More under [Guests and logins](#guests-and-logins).

### Guests and logins

RevenueHog counts one person per user ID. When an app passes a second ID, the
SDK has to know whether that is the same person:

| What happened | What the SDK makes of it |
|---|---|
| A guest signs in | The same person. Everything the guest did moves to the new ID. |
| A second ID comes within ten seconds | The same person. Some apps pass the ID of a library first and their own right after it. |
| Another ID | Another user. The SDK writes a warning to logcat. |
| A guest comes after an account | Another user, as after `reset()`. |

It knows that an ID is a guest's when one of these is true:

- You pass `isGuest = true`, for example with Supabase:
  `RevenueHog.identify(user.id, isGuest = user.isAnonymous == true)`.
- Firebase Authentication knows the ID as an anonymous account. You do not have
  to pass anything then.
- The ID starts with `$RCAnonymousID:` (RevenueCat) or `$SuperwallAlias:`
  (Superwall).

`isGuest = false` says that the ID is an account's, whatever else the SDK finds.

- **Do not call `reset()` when a guest signs in.** It starts a new user. Call it
  when somebody signs out.
- **The account keeps the ID of the guest?** Call `identify` again
  after the sign-in, without `isGuest`. With Firebase the SDK notices by itself.
- **One ID per person.** Pass the same ID at every launch and on every device.
- Guests can be merged if RevenueHog first heard of them after
  December 25, 2026, and only on the install they came from.

### How auth works

There is no API key. The server maps requests to your org by package name,
looking first for a connected Google Play app and then for an App Store app
with the same ID.

On its first launch the SDK enrolls the install with
[Play Integrity](https://developer.android.com/google/play/integrity). It
asks the server for a challenge, has Google Play turn it into an integrity
token, and trades that for a device token. The device token is kept in the
SDK's SharedPreferences and sent as `Authorization: Bearer dt_...` on every
later request. `reset()` keeps it, because it identifies the install and
not the user.

Enrollment runs on its own background thread. A request made while it is
under way waits for it, until 10 seconds after enrollment started, and then
goes out without a token. `paywall` never waits. If the server stops
accepting the token (`401`), the SDK clears it, enrolls again once in that
session and resends the request. After a second `401` it runs without a
token until the next launch.

An install that cannot enroll still works. Its requests say why in an
`X-RevenueHog-Unattested` header, and the dashboard labels their identity
data **unverified**:

| Reason | When |
|---|---|
| `pending` | Enrollment had not finished when the request went out. |
| `simulator` | The app is running on an emulator, which never passes device integrity, or on the machine Google Play opens every upload on. Play Integrity is not called, and the dashboard counts a test user. |
| `unsupported` | The device has no Play Store or an outdated one, the Play Integrity library was left out of the build, or the server has no Play Integrity set up. |
| `enroll-failed` | Enrollment was tried and failed. The SDK tries again on the next launch, or after 24 hours when the server does not know the app yet or the build or device did not pass verification. |

Only the build Google Play distributes passes, on a genuine device. A debug
build, a build you sideload and a rooted device do not, so expect
`enroll-failed` during development. The app also has to be connected to
RevenueHog as a Google Play app.

The library is `com.google.android.play:integrity`, and it comes with the
SDK. To leave it out, exclude it. The SDK checks for it at runtime and
runs unattested without it:

```kotlin
implementation("com.revenuehog:revenuehog-android:0.16.0") {
    exclude(group = "com.google.android.play", module = "integrity")
}
```

### Identity verification

Without a device token, anyone who knows your package name can claim to be one
of your users. With **Identity verification** switched on in the dashboard (the
app's Settings tab), RevenueHog believes an install without a token only when
your server signed the user ID. Pass the signature to `identify`:

```kotlin
RevenueHog.identify("user_42", userHash = hashFromYourServer)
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

Linking a Play purchase to the current user takes the purchase token, which
Google's own notifications for that purchase carry. Either wrap your Play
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

The wrapper attributes every purchase in each update, records cancelled and
failed ones (see [Automatic events](#automatic-events)), then calls your
delegate. `billingListener` is built with reflection, so the SDK itself
never depends on Play Billing, which is why it returns `Any?` and needs the
cast. If the billing library is not on the classpath it hands back your
delegate untouched. The SDK brings the R8 rules this needs in a minified
app.

#### Purchases from before the SDK

Subscriptions people bought before your app had the SDK don't come through that
listener. Report them yourself, after your billing client has connected and you
have called `identify`:

```kotlin
val params = QueryPurchasesParams.newBuilder()
    .setProductType(BillingClient.ProductType.SUBS)
    .build()
billingClient.queryPurchasesAsync(params) { result, purchases ->
    if (result.responseCode != BillingClient.BillingResponseCode.OK) return@queryPurchasesAsync
    purchases
        .filter { it.purchaseState == Purchase.PurchaseState.PURCHASED }
        .forEach { purchase ->
            RevenueHog.attributePurchase(
                purchaseToken = purchase.purchaseToken,
                productId = purchase.products.firstOrNull(),
            )
        }
}
```

You can do this at every launch: the SDK sends a purchase once per user. When
your Google Play account is connected, RevenueHog looks each subscription up
with Google and counts it. One that is more than two days old is not a new sale,
so it sends no alert. For one-time purchases that people keep, the same call with
`ProductType.INAPP` links them to your user.

## API reference

| Call | What it does |
|---|---|
| `RevenueHog.configure(context, options = Options())` | Sets up the SDK. Call once in `Application.onCreate()`. Never throws. |
| `RevenueHog.startWithoutTracking(context, options = Options())` | In place of `configure`, for somebody who must not be tracked. See [Without tracking](#without-tracking). Never throws. |
| `RevenueHog.identify(userId)` | Links the anonymous ID, and everything reported under it, to your user ID. Sends events tracked before login first. An empty ID, or a text such as `null`, is ignored. |
| `RevenueHog.identify(userId, isGuest)` | The same, and says whether the ID is a guest's. See [Guests and logins](#guests-and-logins). |
| `RevenueHog.identify(userId, userHash, isGuest?)` | The same, with your server's signature of the ID. See [Identity verification](#identity-verification). |
| `RevenueHog.setAttributes(map)` | Attaches flat string key/values to the user's profile. |
| `RevenueHog.setUserProperties(map)` | Sets typed user properties the dashboard can split by: strings, numbers, booleans or lists of strings (`listOf("app_store", "stripe")`); `null` clears a key. Max 20 per call, 32 keys per app. Retried and queued offline. Event properties also accept string lists, e.g. a multi-select onboarding `answer`. |
| `RevenueHog.attributePurchase(purchaseToken, productId?)` | Links a Play purchase to the current user. |
| `RevenueHog.billingListener(delegate?)` | Reflection-based `PurchasesUpdatedListener` wrapper (see above). |
| `RevenueHog.reset()` | Forgets the user on logout and issues a fresh anonymous ID. The install ID survives. Queued requests and unsent events still deliver under the user they were recorded for. |
| `RevenueHog.flush()` | Sends buffered events and session totals, and retries the offline queue. |
| `RevenueHog.installId` | This install's ID, an uppercase UUID string, unchanged by `reset()`. `null` before `configure()`. It lives in SharedPreferences, so it changes on reinstall or when app data is cleared. |
| `RevenueHog.track(name, properties?)` | Records a funnel milestone (snake_case name, flat map of strings, numbers, booleans). Persisted, sent in batches of up to 50. |
| `RevenueHog.setAutomaticEventsEnabled(enabled)` | Switches [automatic events](#automatic-events) off or on at run time. Remembered across launches. `false` also throws away what was recorded and not sent yet. |
| `RevenueHog.reviewPromptRequested()` | Call it right before `launchReviewFlow`. Records whether the rating prompt appeared, and for how long. |
| `RevenueHog.purchaseStarted(productId?)` | Call it right before `launchBillingFlow`. |
| `RevenueHog.purchaseCancelled(productId?)`, `purchaseFailed(productId?, responseCode)` | What became of the purchase. Only for apps that do not use `billingListener`. |
| `RevenueHog.restoreFinished(ok)` | A restore was tried, and whether it worked. |
| `RevenueHog.manageSubscriptionOpened()` | Call it when you open Google Play's subscription page. |
| `RevenueHog.notificationOpened(remote?, button?)` | Somebody opened the app from a notification that it built itself. A push that Firebase shows is seen without it, except in activities without AndroidX, see [Good to know](#good-to-know). |
| `RevenueHog.signInFinished(provider, result)` | A sign-in ended. `SignInProvider` has `GOOGLE`, `APPLE`, `FACEBOOK`, `MICROSOFT`, `GITHUB`, `X`, `DISCORD`, `PASSKEY` and `OTHER`, `SignInResult` has `FINISHED`, `CANCELLED` and `FAILED`. |
| `RevenueHog.screen(name)` | Which screen is showing, for Compose and fragments. Needs `AutomaticEvent.SCREENS`. |
| `RevenueHog.openedFromLink(uri)` | A link opened the app. Only for activities without AndroidX, see [Good to know](#good-to-know). |
| `RevenueHog.sendFeedback(kind, message, rating?, data?, metadata?, onResult?)` | Sends in-app feedback (`FeedbackKind.BUG`, `IDEA`, `QUESTION`, `PRAISE`) with device context. `onResult` gets `FeedbackResult.Sent(id)`, `Queued` (offline or rate limited, delivered later) or `Rejected(reason)` (invalid input, refused by the server, or could not be saved). |
| `RevenueHog.presentMessages(context, options?)` | Opens the screen where people write to your team and read the answers. See [Messages](#messages). |
| `MessagesView` | The same screen as a view, for a place of your own. |
| `View.revenueHogUnreadBadge()` | Puts the number of unread messages on a button. `UnreadBadge.revenueHogUnreadBadge(view)` in Java. |
| `RevenueHog.messageThreads(onResult)`, `messages(threadId, onResult)` | This person's threads, and the messages in one. `onResult` runs on the main thread with a `MessagesResult`. |
| `RevenueHog.sendMessage(text, threadId?, kind?, onResult?)` | Sends a message, in a new thread without a `threadId`. `onResult` gets `SendMessageResult.Sent(threadId)`, `Queued(threadId)` or `Rejected(reason)`. |
| `RevenueHog.markSeen(threadId)` | The newest message of a thread was on the screen. |
| `RevenueHog.unreadMessages(listener)` | Calls back with the number now and whenever it changes, until you `close()` what it returns. |
| `RevenueHog.paywall(entitlement, fallback, forceVariant?, onResult)` | Fetches the ordered products a paywall should offer, as a `Paywall`. Never fails: it falls back to the list you pass. `onResult` runs off the main thread. |
| `RevenueHog.paywallShown(paywall, rendered)` | Reports that the paywall appeared, with the product IDs that rendered. Does nothing outside an experiment or for a preview. |
| `RevenueHog.presentChurnSurvey(activity, productId?, onResult?)` | Shows the churn survey dialog now and records the answer. `onResult` runs on the main thread with a `ChurnSurveyResult`: `Option(key, additionalInfo)`, `Other(text, additionalInfo)`, `Skipped` or `NotShown`. |
| `RevenueHog.checkPurchasesForChurn(activity, purchases)` | Pass your Play Billing subscription purchases. Shows the survey for one whose auto-renew is off, once per cancellation. |
| `RevenueHog.autoRenewChanged(activity, purchaseToken, willAutoRenew, productId?)` | The same, for apps that track renewal state themselves. |

Every entry point is `@JvmStatic`, so Java callers write
`RevenueHog.identify("user_42")`.

### Options

```kotlin
RevenueHog.configure(this, Options(
    baseUrl = "https://hog.internal.example", // self-hosted or dev
    logLevel = LogLevel.DEBUG,                // default WARN
))
```

| Option | Default | What it does |
|---|---|---|
| `baseUrl` | `https://revenuehog.dev` | Where requests go. |
| `logLevel` | `LogLevel.WARN` | `DEBUG`, `INFO`, `WARN`, `ERROR` or `SILENT`. |
| `enableChurnSurveyAutoTrigger` | `true` | `false` makes `checkPurchasesForChurn` and `autoRenewChanged` do nothing. |
| `enableInTests` | `false` | `true` keeps the SDK on in a test run, see [Tests and store robots](#tests-and-store-robots). |
| `enableAutomaticEvents` | `true` | `false` records nothing automatically, whatever the run time switch says. |
| `automaticEvents` | `AutomaticEvent.STANDARD` | The groups of [automatic events](#automatic-events) to record. The default is every group but `SCREENS`, `LAUNCH_TIME`, `STABILITY` and `COPIES`. |

### Without tracking

Some people must not be tracked: a child, or somebody who said no. Call
`startWithoutTracking` for them instead of `configure`, as soon as you know and at
every launch:

```kotlin
if (mayTrack) RevenueHog.configure(this) else RevenueHog.startWithoutTracking(this)
```

The SDK then makes no install ID and no user, records nothing and attests nothing.
Once per install it sends the bundle ID and the platform, so that the dashboard can
say how many installs are not tracked. It does not say why. Every other call does
nothing, and a `billingListener`
still passes everything on to your own listener.

If `configure` ran before, the SDK stops, throws away what it had not sent, and
erases its IDs and caches from the device. Only the choice made with
`setAutomaticEventsEnabled` stays. A request that is on its way already arrives, and
what RevenueHog received before stays there. When the person may be tracked later,
call `configure`: they start as a new install.

Of the options, only `baseUrl`, `logLevel` and `enableInTests` matter here. In a test
nothing is sent.

### Tests and store robots

A test run is not a person using your app, so the SDK turns itself off for
it. You do not have to configure anything:

| Launch | How the SDK knows |
|---|---|
| Instrumented tests (Espresso, UI Automator, Compose tests, Detox) | An instrumentation is registered in the app's process. |
| Robolectric | `Build.FINGERPRINT` is `robolectric`. |
| Firebase Test Lab, including the Play pre-launch report | The `firebase.test.lab` system setting. |
| `adb shell monkey`, test harness mode | `ActivityManager.isUserAMonkey()` and `isRunningInUserTestHarness()`. |

While it is off, `configure()` logs one line
(`Off for this launch: …`, tag `RevenueHog`) and sends nothing: no open
ping, no events and no Play Integrity enrollment. Every call is a no-op,
`paywall` delivers your fallback list, `installId` is `null`, and
`sendFeedback` delivers `Rejected`.

To exercise the integration from a test, turn it back on with
`Options(enableInTests = true)`, or for one test run with a runner argument:

```kotlin
android {
    defaultConfig {
        testInstrumentationRunnerArguments["revenuehogEnableInTests"] = "true"
    }
}
```

Call `configure` from `Application.onCreate()`. Earlier than that (a
`ContentProvider`, an App Startup initializer) the instrumentation is not
registered yet and the SDK cannot see the test. A tool that drives the
device from another process, without instrumenting your app, cannot be seen
from inside the app either; skip `configure` in the builds you test that way.

### Install ID

`RevenueHog.installId` is a per-install UUID. From 0.14.0 on the SDK reports it
with each purchase, as the iOS SDK does, and there is nothing to change in your
code. Play Billing has no `appAccountToken`; if you want the ID on the Play
purchase itself, pass it to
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

`paywall` never fails. It tries a fresh cache, then one network fetch with
a 2.5 second timeout, then a stale cache, then your fallback list. So the
list you pass is what a user sees when nothing else is available. Do not
pass an empty one. The callback runs off the main thread, so hop to the
main thread before touching views.

Render in the returned order, because the order is part of what gets
tested. Call `paywallShown` once the paywall is on screen, with the IDs
that rendered, so experiments count real exposures.

A `Paywall` carries:

| Property | Meaning |
|---|---|
| `skus` | The ordered list. Each `PaywallSku` has a `productId` and a `kind`: `"subscription"`, `"iap"` or `"unknown"` (fallback entries). |
| `productIds` | The same list as plain IDs |
| `entitlement` | The name you asked for |
| `experimentId`, `variantKey` | Set while an A/B test is serving this install, for your own analytics |
| `isFallback` | `true` when the compiled-in list is showing |
| `isPreview` | `true` for a `forceVariant` preview. `paywallShown` sends nothing for one. |

The cache is per entitlement and lasts as long as the server says, an hour
by default. It clears on `reset()` and when `identify` changes the user.

`forceVariant` is for QA. It previews a named variant, skips the cache, and
is honored by the server only for debuggable builds, which the SDK declares
as sandbox. Those installs are kept out of experiment results.

## Events and feedback

```kotlin
RevenueHog.track("onboarding_step", mapOf("step" to "welcome", "index" to 0))
RevenueHog.sendFeedback(FeedbackKind.BUG, "Export crashes", rating = 2) { result -> }
```

Event names are lowercase snake_case, start with a letter, are at most 48
characters, and may not start with `rh_`. An invalid name is dropped with a
warning. The server keeps at most 32 distinct names per app. Property
values are strings, numbers or booleans, and properties over 2,048 bytes of
JSON are left off the event. The name `onboarding_step` is reserved for the
onboarding funnel and takes `step`, `index` and an optional `value`.

A batch of up to 50 goes out when 20 events are waiting, about 10 seconds
after the first, when the app goes to the background, on `flush()`, on
`identify`, and on the next launch. The SDK holds up to 1,000 unsent events
and drops the oldest beyond that.

Feedback adds `osVersion`, `deviceModel`, `locale` and `appVersion` to
`metadata`, and your own keys win. `message` is required (max 5,000
characters), `rating` is 1 to 5, and `data` and `metadata` are limited to
8 KB of JSON each. Offline feedback is queued and delivered later. If
[messages](#messages) are on, your team can answer it, and the person reads the
answer on the messages screen.

**Apple Ads (AdServices) does not apply on Android.** It is an Apple-only
attribution framework, so there is no `sendAdServicesToken` here. Use Play
Install Referrer or your ad network's SDK for Android install attribution.

## Messages

People write to your team from inside the app, and read the answers there. Two
lines are enough:

```kotlin
help.setOnClickListener { RevenueHog.presentMessages(this) }
help.revenueHogUnreadBadge()
```

For your own navigation there is the same screen as a view:

```xml
<com.revenuehog.android.MessagesView
    android:id="@+id/messages"
    android:layout_width="match_parent"
    android:layout_height="match_parent" />
```

```kotlin
messages.options = MessagesOptions(
    greeting = "Hi! What can we do for you?",
    note = "We usually answer within a day.",
    asksForKind = true,
)
```

In Compose, wrap it:

```kotlin
AndroidView(factory = { MessagesView(it, MessagesOptions(asksForKind = true)) })
```

Messages are off for an app until you switch them on in its settings in the
dashboard. Until then the screen says "New messages are off."

It has the system's fonts and the `colorAccent` of your theme, and speaks the 17
languages of the churn survey. It keeps clear of the keyboard and the system bars by
itself, and remembers the open thread and a text that was not sent yet when the
phone is turned or Android ends the app. All options can be left out:

| Option | |
|---|---|
| `title` | Above the screen. "Messages" if left out. `MessagesView` shows one only if you set it. |
| `greeting` | Above the first message. |
| `note` | One sentence under the text field. It is not shown while nobody can answer in the app. |
| `asksForKind` | Lets the person say whether it is a question, a problem, an idea or praise. |
| `tint` | Another color than `colorAccent`, such as the one of your Compose theme. |
| `isDark` | `true` or `false` if your app does not follow the phone's setting. |

`title`, `greeting` and `note` are shown as you pass them, so translate them
yourself. The other texts can be replaced in your app under the same resource names,
which all start with `revenuehog_messages_`.

**Going back.** From Android 13 on, `MessagesView` takes the back gesture from an open
thread to the list by itself, if your app has `enableOnBackInvokedCallback` on.
Otherwise ask it first:

```kotlin
override fun onBackPressed() {
    if (!messages.goBack()) super.onBackPressed()
}
```

**Who can read a thread.** The SDK makes a secret key with the first message, sealed
by the Android Keystore in a file that Android leaves out of backups. On a device
whose Keystore does not work, the key is in the app's private files as it is. Only
this device can read what was written with it. After `reset()`, or when somebody else
signs in, the next person gets a key of their own, and the first one finds their
messages again when they are back. With a [`userHash`](#identity-verification) the
same user reads their threads on every device. Without one, your team sees "Not
verified" beside the name, because an app can send any user ID.

**Without a connection.** A message is written down and the person sees it at once.
The SDK tries again after 2, 10 and 60 seconds, and then whenever the app is opened.
After a week it says "Not sent", with a button to try again.

**When the SDK asks for news.** Every 3 to 30 seconds while the screen is open, and
otherwise when the app comes to the front, if it shows the screen or the number and
this person wrote or got an answer in the last 60 days. An app that uses neither
makes no requests. There are no push notifications yet.

**A screen of your own.** All answers come on the main thread:

```kotlin
RevenueHog.messageThreads { result -> show(result.getOrNull().orEmpty()) }
RevenueHog.messages(threadId) { result -> show(result.getOrNull().orEmpty()) }
RevenueHog.sendMessage("It crashes on export", threadId) { result -> }
RevenueHog.markSeen(threadId)
val unread = RevenueHog.unreadMessages { count -> badge.number = count } // close() it when the screen goes
```

A message has at most 5,000 characters. A thread that was just begun has an ID that
starts with `new:` until the server has it, and the calls take that one too.

**Data safety.** What people write is **Other in-app messages** in Google Play's form,
under Messages: collected for app functionality and linked to the user.

## Automatic events

The SDK records a short list of things by itself. It uses public Android API
only and never reads any content. Every event and value is listed in
[docs/automatic-events.md](../docs/automatic-events.md).

| Group | What is recorded | What you do |
|---|---|---|
| `SESSIONS` | How often and how long the app is used, as totals per user and day | Nothing |
| `PERMISSIONS` | The answer to a permission question: `allowed`, `denied` or `limited` (some photos), and whether it was given in the question or in Settings. Covers notifications, camera, microphone, photos, location, contacts and calendar, if they are in your merged manifest. | Nothing |
| `PURCHASES` | A purchase that was started, cancelled or failed (and why), and restores | `billingListener` covers cancelled and failed. One line for the others. |
| `REVIEW_PROMPT` | Whether the rating prompt appeared, and for how many seconds | One line |
| `MANAGE_SUBSCRIPTION` | Someone went to manage their subscription | One line |
| `NOTIFICATIONS` | Someone opened the app from a notification | Nothing for pushes that Firebase shows. [One line](#notifications-you-build-yourself) for all others. |
| `LINKS` | A link opened the app, an App Link or one with your own scheme: which of your domains it was on, `utm_source` and `utm_campaign`. Never the rest of it. A tap on one of your own RevenueHog short links also counts for that link. | Nothing |
| `SIGN_IN` | A sign-in finished, was cancelled or failed, and with which provider. Never who it was. | One line |
| `WIDGETS` | How many of your widgets are on the home screen | Nothing |

Four more groups stay off until you ask for them:

| Group | What is recorded | What you do |
|---|---|---|
| `SCREENS` | Which screens people see, and which one they leave the app from | Nothing for activities. [One line](#screens) for Compose and fragments. |
| `LAUNCH_TIME` | How long the app takes to start | Nothing |
| `STABILITY` | That the app crashed, stopped responding or ran out of memory, and in which version. Not where in your code, so keep your crash reporter. | Nothing |
| `COPIES` | That something was copied in the app, never what | Nothing |

```kotlin
RevenueHog.configure(this, Options(
    automaticEvents = AutomaticEvent.STANDARD + AutomaticEvent.SCREENS + AutomaticEvent.STABILITY,
))
```

The lines for what the SDK cannot see by itself:

```kotlin
RevenueHog.reviewPromptRequested()         // right before launchReviewFlow
RevenueHog.purchaseStarted("pro_yearly")   // right before launchBillingFlow
RevenueHog.restoreFinished(ok = true)      // when a restore is done
RevenueHog.manageSubscriptionOpened()      // when you open Google Play's subscription page
RevenueHog.signInFinished(SignInProvider.GOOGLE, SignInResult.FINISHED)

// Only when you do not use billingListener:
RevenueHog.purchaseCancelled("pro_yearly")
RevenueHog.purchaseFailed("pro_yearly", billingResult.responseCode)
```

### Notifications you build yourself

A push that Firebase shows is recognized when it opens the app. A reminder of
your own, a data message you turn into a notification, or a push from another
service looks like any other start, so mark its intent and say so:

```kotlin
// Where you build it, for setContentIntent:
val open = Intent(context, MainActivity::class.java).putExtra("from_reminder", true)

// In MainActivity, called from onCreate when savedInstanceState is null, and from onNewIntent:
private fun lookAt(intent: Intent) {
    val isFromRecents = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
    if (intent.hasExtra("from_reminder") && !isFromRecents) {
        RevenueHog.notificationOpened(remote = false) // true for a push from a server
    }
}
```

### Screens

With `AutomaticEvent.SCREENS` on, an activity counts under the name of its
class. An app with one activity and many screens says which one is showing,
for example with Compose Navigation:

```kotlin
@Composable
fun CountScreens(navController: NavController) {
    DisposableEffect(navController) {
        val listener = NavController.OnDestinationChangedListener { _, destination, _ ->
            destination.route?.let(RevenueHog::screen)
        }
        navController.addOnDestinationChangedListener(listener)
        onDispose { navController.removeOnDestinationChangedListener(listener) }
    }
}
```

`destination.route` is the pattern, such as `orders/{id}`. Never send a route
with its values filled in, a title someone typed, a name or an ID: a screen
needs a fixed name, at most 60 characters long, and a day has room for 30 of
them. With typed routes the pattern begins with your package, so take
`destination.route?.substringAfterLast('.')`. In a fragment, call
`RevenueHog.screen("Cart")` in `onResume`.

### Good to know

- **Sessions.** A session ends when the app goes to the background. Someone
  who is back within 30 seconds goes on with the same one. A rotation or a
  permission question does not end it.
- **Purchases.** A cancelled or failed purchase without a product ID gets the
  one of the last `purchaseStarted` in the past 30 minutes. A finished
  purchase is not recorded here, because RevenueHog learns it from Google.
- **The rating prompt.** Google Play decides whether it appears, and
  `launchReviewFlow` succeeds either way. What it cannot tell you, and this
  SDK cannot either: how many stars someone gave, or whether they sent them.
- **Permissions.** They are compared each time an activity resumes. The first
  look only takes note of how things stand. A permission that is taken away
  again is not recorded, because Android does that by itself too, for example
  when a one time permission runs out. Nothing is recorded on Android 12.0
  (API 31), where asking the system about it keeps activities in memory.
- **What opened the app.** The SDK sees it when `configure()` runs in
  `Application.onCreate()`. Called later, it misses the push or link that
  started the app.
- **Pushes from Firebase.** They are known by the ID that Firebase puts into the
  intent, and each counts once. One that reaches an activity which is there
  already is seen through AndroidX (`androidx.activity` 1.5 or later), if your
  `onNewIntent` calls `super`. In an activity that is not one of AndroidX's, like
  Flutter's, add this there:
  `if (intent.hasExtra("google.message_id")) RevenueHog.notificationOpened(remote = true)`.
- **Links.** A link counts when it opens the app or brings it back to the
  front. It does not count while the app is in use, when it is the way back
  from a sign-in, or when it comes from your own app, like a tap on its widget.
  After one from a web page, Android cannot always tell where the next one
  comes from, and then it does not count either. The domain is known from
  Android 12 on, and only sent when your manifest declares it. An app that
  opens every web page, like a browser, sends neither the domain nor the
  campaign of one. A link that reaches an activity which is there already is
  seen through AndroidX (`androidx.activity` 1.5 or later), if your
  `onNewIntent` calls `super`. In an activity that is not one of AndroidX's,
  add `RevenueHog.openedFromLink(intent.data)` there.
- **Screens.** A name you give within half a second replaces the name of the
  activity's class. Activities that libraries bring along, such as Google's
  purchase sheet, are left out: yours are those whose class name begins like
  your application ID or like your launcher activity. What counts is the domain
  in it, `com.acme` or `uk.co.acme`.
- **Launch time.** From the start of the process to the first activity in
  front, and only when somebody opened the app. Before Android 15 this needs
  `configure()` in `Application.onCreate()`.
- **Stability.** Android 11 and later say at the next launch how the last one
  ended. The first look only takes note. Being closed by a person, replaced by
  an update or ended in the background is not recorded.
- **What travels with the sessions.** `WIDGETS`, `SCREENS` and `LAUNCH_TIME`
  are part of the totals of the day, so they need `SESSIONS` too.
- **Limits.** At most 50 of one name per install and day. The names start
  with `rh_` and do not count toward your 32.

### Switches

```kotlin
Options(enableAutomaticEvents = false)                          // nothing automatic
Options(automaticEvents = setOf(AutomaticEvent.SESSIONS))       // only these groups
Options(automaticEvents = AutomaticEvent.STANDARD - AutomaticEvent.LINKS)  // all but one
RevenueHog.setAutomaticEventsEnabled(false)                     // at run time, remembered
```

Events can be switched off from the server too: a group in the dashboard, for
all apps of a project, and a single event by RevenueHog, for one SDK version. An
event is recorded only when all of them allow it.

**Apps for children** set `enableAutomaticEvents = false`.

**Apps that need consent** use the run time switch, at every launch before
`configure()` and again when the person decides:

```kotlin
RevenueHog.setAutomaticEventsEnabled(analyticsAllowed)
RevenueHog.configure(this)
```

The switch covers automatic events and nothing else. The daily open ping and
the calls you make yourself, such as `track`, go on. If nothing at all may be
sent before someone agrees, call `configure()` after that.

### Data safety

In Google Play's Data safety form, all of this is **App interactions**, under
App activity: collected for analytics, linked to the user, and not used for
ads. An app that uses `track` declares that already. The answers in the form
are yours to give, and they cover the features your app really uses.

Two of the groups that are off by default are something else. An app that asks
for them adds this under App info and performance, also for analytics and
linked to the user:

| Group | Data type |
|---|---|
| `STABILITY` | **Crash logs** |
| `LAUNCH_TIME` | **Diagnostics** |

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

The SDK ships a platform `AlertDialog`, so there is nothing to build:

```kotlin
// Before opening subscription management:
RevenueHog.presentChurnSurvey(activity, productId = "pro_monthly") { result -> openPlaySubscriptions() }

// After queryPurchasesAsync for subscriptions, for the automatic trigger:
RevenueHog.checkPurchasesForChurn(activity, purchases)
```

Nothing shows on its own on Android. The SDK needs an activity and your
purchases, so call `checkPurchasesForChurn` when you query subscriptions.
Pass subscription purchases only, because the SDK does not check the
product type. A subscription that renews again and is cancelled later is
asked again.

The "Other", "Skip", "Send" and "Tell us more (optional)" labels ship as
`res/values-xx` strings (17 locales, English fallback). Override any of
them in your app with the same resource names
(`revenuehog_churn_survey_other`, `_skip`, `_send`, `_additional_info`).
The survey title, options and placeholder come localized from the dashboard.

## Customer opens

The SDK sends one `POST /api/sdk/v1/open` per device per UTC day with the
current app user ID, each time an activity resumes. A process started in the
background for a push, a job or a broadcast resumes no activity, so it sends
nothing. Call `configure()` in `Application.onCreate` so the first resume is
caught; if you configure later, while the app is already on screen, the ping
goes out at once. An app that stays in the foreground across UTC midnight sends the new day's ping a few minutes after midnight, so a session that spans two days counts on both. Every person who opens the app is a user in the dashboard, not
only subscribers, and each day they open it counts toward daily, weekly and
monthly active users. The ping carries the app version and, on a debuggable
build, a non-production environment, so development opens stay out of
production user counts.
It also carries context for the dashboard's audience breakdowns: the build
number (`longVersionCode`), time zone, the app's UI language (the per-app
language on Android 13 and later, else the device's), notification
permission (`authorized` or `denied`), device class (`phone`, `tablet`,
`foldable`, `desktop`, `tv` or `watch`) and install source (the installer's
package name, such as `com.android.vending`, or `sideload`). The Play
country is not sent: reading it needs the Play Billing library, which the
SDK does not depend on. Each field is left out when unknown.
An `identify()` that changes the user sends the anonymous ID along so the
server merges the two. After `reset()`, the new anonymous user gets its first open ping on the
next UTC day.

## With and without the SDK

| You want | SDK needed? |
|---|---|
| Revenue feed, MRR, churn, push alerts | No. Your Google Play connection covers it. |
| Know which of your users made a purchase | Yes |
| One user across the iOS and Android apps of a project, by the same user ID | Yes |
| Device model, OS version and locale on customer profiles | Yes |
| Custom attributes (`plan`, `cohort`) | Yes |
| Change or A/B test paywall products without a release | Yes |
| Churn survey when a subscriber turns off auto-renew | Yes |
| Funnel events and in-app feedback | Yes |
| Messages between your customers and your team, in the app | Yes |
| Sessions, permission answers, cancelled purchases, the rating prompt | Yes |
| Opens from notifications and links, sign-ins, screens, crashes | Yes |
| Users who never pay counted as customers | Yes |

## Behavior notes

- **Never throws into your app.** Network and storage work runs on background
  threads, and every failure is caught.
  A call made before `configure` does nothing: `paywall` hands back your
  fallback, `sendFeedback` reports `Rejected` and `presentChurnSurvey`
  reports `NotShown`, each on the calling thread.
- **Offline-safe.** Identify, attribute, user properties, events, feedback
  and survey answers retry on a network error, `429` or `5xx` with
  exponential backoff (3 attempts), then wait in a SharedPreferences queue
  (cap 100). It goes out in the order of the calls, on `configure`, on
  `flush()`, on `identify`, and with the next request. What the server may
  get twice is in the queue before it is sent, so a process that ends loses
  no purchase. Any other `4xx` is dropped, except a `401` for a device
  token (see [How auth works](#how-auth-works)). A full queue takes no new
  event batch: the events wait in front of it, the newest 1,000. A request that
  needs room takes it from the oldest event batch, so a backlog of events never
  takes a purchase's place in the queue.
- **Not everything queues.** The daily open ping and `paywallShown` try
  twice and give up. A paywall fetch and the survey fetch try once. Session
  totals are kept for 7 days and sent again until the server has them.
- **Idempotent where it can be.** Identify and attribute dedupe
  server-side, and the SDK skips purchases it already reported for the
  current user. Every event has an ID, so one that is sent twice is stored
  once, and so do feedback and messages.
- **Purchases follow the user.** When `identify` changes the user, the SDK
  reports that user's purchases again under the new ID. A guest who comes
  after an account takes none of them over.
- **Private.** No advertising ID, no fingerprinting. What goes out: your
  user ID (or an anonymous UUID); package name, OS version, device model,
  locale and app version; attributes you pass; the events, feedback, messages
  and churn survey answers your app sends; what the SDK records by itself (see
  [Automatic events](#automatic-events)); Play purchase tokens and product
  IDs; a per-install ID with each `identify`, open and purchase, each paywall
  request and with enrollment; and, once per install, the Play Integrity
  token Google Play issues about the app and the device. The
  [API contract](../docs/api-contract.md) lists every field.
- **Verified by Play Integrity.** An enrolled install sends a device token
  with every request. One that could not enroll sends none, and its
  identity data is labeled unverified in the dashboard (see
  [How auth works](#how-auth-works)).
- Requires the `INTERNET` permission (which your app almost certainly
  already declares).

## Troubleshooting

- **Nothing in logcat**: filter by tag `RevenueHog`, and pass
  `Options(logLevel = LogLevel.DEBUG)` to see queueing and network errors.
  A request that succeeds logs nothing.
- **Customer rows labeled unverified**: the install did not enroll with
  Play Integrity. That is expected on an emulator, in a debug or sideloaded
  build, on a device without the Play Store, and for an app that is not
  connected to RevenueHog as a Google Play app. Otherwise look for
  "enrollment failed" in logcat, which says why.
- **Purchases are not linked to users**: connect Google Play in the
  RevenueHog dashboard, and check that the package name there matches your
  app. Then call `identify` after login. Earlier purchases move to the real
  user automatically.
- **Self-hosting**: point `Options.baseUrl` at your deployment. The paths
  are in the [API contract](../docs/api-contract.md).

## Tests

```sh
cd kotlin && ./gradlew test
```

Plain JVM unit tests (no Robolectric, no emulator): payload building, queue
persistence, retry/backoff, identity aliasing, automatic events and Play
Integrity enrollment, all against a fake transport, a fake integrity
service and an in-memory store.

Two tests need a device or an emulator. Only a real instrumented run can
prove that the SDK sees one, and only a device has the Android Keystore:

```sh
cd kotlin && ./gradlew connectedAndroidTest
```
