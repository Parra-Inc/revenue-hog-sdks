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
- what opened the app, what became of your rating prompt, sign-ins and
  purchases that were given up, and time in the app, most of it
  [without any code](#automatic-events)

It takes one line at launch. See
[With and without the SDK](#with-and-without-the-sdk) for the full split,
and the [other SDKs](../README.md) for React Native and Android.

## Install

Xcode → File → Add Package Dependencies…

```
https://github.com/Parra-Inc/revenue-hog-sdks
```

Select the `RevenueHog` product. Or in `Package.swift`:

```swift
.package(url: "https://github.com/Parra-Inc/revenue-hog-sdks", from: "0.15.0")
```

This guide describes `main`. Anything listed under "Unreleased" in the
[changelog](../CHANGELOG.md) is not in the latest tag yet.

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

That is the whole setup. The SDK reports subscriptions and one-time unlocks from
StoreKit 2 automatically, usually within a second of the purchase. Consumables take
[one line](#when-a-purchase-is-reported). Before anyone logs in, purchases attribute
to a persisted anonymous ID.

When you know who the user is:

```swift
RevenueHog.identify(userId: "user_42")
```

Everything reported anonymously is re-attributed to `user_42`.

If your app gives guests an ID of its own, say so, and they stay one user when
they sign in:

```swift
RevenueHog.identify(userId: guestId, isGuest: true)
```

More under [Guests and logins](#guests-and-logins).

## Guests and logins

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
  `RevenueHog.identify(userId: user.id.uuidString, isGuest: user.isAnonymous)`.
- Firebase Authentication knows the ID as an anonymous account. You do not have
  to pass anything then.
- The ID starts with `$RCAnonymousID:` (RevenueCat) or `$SuperwallAlias:`
  (Superwall).

`isGuest: false` says that the ID is an account's, whatever else the SDK finds.

- **Do not call `reset()` when a guest signs in.** It starts a new user. Call it
  when somebody signs out.
- **The account keeps the ID of the guest?** Call `identify` again
  after the sign-in, without `isGuest`. With Firebase the SDK notices by itself.
- **One ID per person.** Pass the same ID at every launch and on every device.
- Guests can be merged if RevenueHog first heard of them after
  December 25, 2026, and only on the install they came from.

## How auth works

There is no API key and nothing to copy from a dashboard. On first launch
the SDK enrolls the device with Apple's
[App Attest](https://developer.apple.com/documentation/devicecheck) service:
Apple signs a statement that this is the genuine app with your bundle ID
built by your team, the RevenueHog server verifies it and maps the bundle ID
to your org (which it already knows from your App Store Connect key), and
the SDK receives an opaque device token. Every request after that carries
the token. It lives in the Keychain, is scoped to one (org, app, device),
is revocable from the dashboard, and is worthless for reading data.

When App Attest is unavailable (simulator, unsupported hardware, enrollment
not finished yet) the SDK still sends data, marked unattested. The server
accepts it but labels it **unverified** in the dashboard and quarantines it
from trusted writes. Attribution calls also carry the Apple-signed StoreKit
transaction (JWS) when the SDK reports the purchase itself, which the server
verifies independently, so the purchase link is trusted even from an
unattested session. A manual `attributePurchase` call is trusted the same
way only when you pass `jws`.

App Attest needs iOS 14, macOS 11, tvOS 15 or watchOS 9. On watchOS 8 the
SDK always runs unattested. If the server does not know your bundle ID yet,
the SDK waits 24 hours before it tries to enroll again, so a device can
stay unverified for a day after you connect your App Store Connect key.

**Requirement:** the app target must have the App Attest capability
(the `com.apple.developer.devicecheck.appattest-environment` entitlement).
The SDK checks its own binary at `configure()` everywhere but the
simulator. If the entitlement is missing, a DEBUG build stops on an
assertion with instructions, and a release build logs once and runs
unattested. Dev-signed builds attest against
Apple's sandbox automatically, so `production` is always the right value.

### Identity verification

Without a device token, anyone who knows your bundle ID can claim to be one of
your users. With **Identity verification** switched on in the dashboard (the
app's Settings tab), RevenueHog believes an install without a token only when
your server signed the user ID. iPhones and iPads that App Attest verified do not
need it. If your app also runs where App Attest does not, such as on a Mac, pass
the signature to `identify`:

```swift
RevenueHog.identify(userId: "user_42", userHash: hashFromYourServer)
```

It is the HMAC-SHA256 of the user ID in hex, made with the secret that the
dashboard shows once. Keep that secret on your server. All apps of a project in
RevenueHog, such as your iOS app and your Android app, use the same secret, and
each app has its own switch. The SDK remembers the hash for this user and sends
it with `identify`, `setAttributes` and `setUserProperties`.

## API reference

| Call | What it does |
|---|---|
| `RevenueHog.configure(options:)` | Sets up the SDK and enrolls the device. Call at launch. Calling it again reconfigures. Starts the StoreKit 2 listener unless `options.enableAutoAttribution` is `false`. |
| `RevenueHog.startWithoutTracking(options:)` | In place of `configure`, for somebody who must not be tracked. See [Without tracking](#without-tracking). |
| `RevenueHog.identify(userId:)` | Links the anonymous ID, and everything reported under it, to your user ID. Sends events tracked before login first. An empty ID, or a text such as `null`, is ignored. |
| `RevenueHog.identify(userId:isGuest:userHash:)` | The same, and says whether the ID is a guest's. See [Guests and logins](#guests-and-logins). `userHash` is your server's signature of the ID. See [Identity verification](#identity-verification). You can leave either one out. |
| `RevenueHog.setAttributes(_:)` | Attaches a flat `[String: String]` map to the user's profile (plan, cohort, …). |
| `RevenueHog.attributePurchase(originalTransactionId:productId:jws:)` | Manual attribution. Only needed when auto-attribution is off, and for [consumables](#when-a-purchase-is-reported) that your app buys without `RevenueHog.purchase`. `jws` is the StoreKit 2 signed transaction, verified server-side. |
| `RevenueHog.setUserProperties(_:)` | Sets typed user properties (`[String: PropertyValue?]`: string, number, bool or `.strings([...])` list; `nil` clears a key) the dashboard can split by. Max 20 per call, 32 keys per app. Retried and queued offline like events. |
| `RevenueHog.track(_:properties:)` | Records a funnel milestone (snake_case name, flat `[String: PropertyValue]` properties). Buffered across launches, sent in batches of up to 50. |
| `await RevenueHog.sendFeedback(kind:message:rating:data:metadata:)` | Sends in-app feedback (`.bug`, `.idea`, `.question`, `.praise`) with device context. Returns `.sent(id:)`, `.queued` (offline or rate limited, delivered later) or `.rejected(reason:)` (invalid input, refused by the server, or could not be saved). Never throws. |
| `RevenueHog.presentMessages(options:)` | Shows the [messages](#messages) between the person and your team: a sheet, and a window on the Mac. |
| `MessagesView(options:)`, `.revenueHogUnreadBadge()` on a view | The same screen for your own navigation, and the number of unread messages on a button. |
| `try await RevenueHog.messageThreads()`, `messages(in:)` | The same for a screen of your own. Throws `MessagesError`. |
| `await RevenueHog.sendMessage(_:in:kind:)` | Sends a message, in a thread or as the first of a new one. Returns `.sent(threadId:)`, `.queued(threadId:)` or `.rejected(reason:)`. Never throws. |
| `await RevenueHog.markSeen(_:)` | Says that the person has seen everything in a thread. |
| `RevenueHog.unreadMessages` | The number of unread messages, now and at each change, as an `AsyncStream<Int>`. |
| `await RevenueHog.flush()` | Sends buffered events and retries the offline queue now. |
| `RevenueHog.setAutomaticEventsEnabled(_:)` | Switches [automatic events](#automatic-events) on or off at run time, for example after a consent question. Remembered across launches. Works before `configure()`. |
| `try await RevenueHog.purchase(_:options:)` | Buys a StoreKit 2 product in place of `product.purchase()`, reports the purchase at once, and records when it was cancelled or failed. Also takes a closure for any other way to buy. |
| `try await RevenueHog.restorePurchases()` | In place of `AppStore.sync()`. Records whether it worked. |
| `RevenueHog.purchaseStarted(_:)`, `purchaseCancelled(_:)`, `purchaseFailed(_:error:)`, `restoreFinished(ok:)` | The same by hand, for purchases that another SDK makes. |
| `RevenueHog.manageSubscriptionOpened()` | Call it before you show Apple's sheet for managing subscriptions. |
| `RevenueHog.screen(_:)`, `.hogScreen(_:)` on a view | Says which [screen](#screens) is showing. Needs `.screens` in `automaticEvents`. |
| `RevenueHog.signInFinished(_:_:)` | How a sign-in ended that the SDK [cannot see](#sign-ins-and-ways-out), such as `.google` and `.finished`. |
| `RevenueHog.notificationOpened(_:)`, `openedFromLink(_:)` | What [opened the app](#what-opened-the-app), for an app without method wrapping. |
| `RevenueHog.reset()` | Forgets the user on logout; issues a fresh anonymous ID. Device enrollment and the install ID survive. Queued requests and unsent events still deliver under the user they were recorded for. |
| `await RevenueHog.installId` | This install's ID (`UUID().uuidString`, uppercase), kept in the Keychain and unchanged by `reset()`. `nil` before `configure()`, and until the first unlock after a restart. |
| `await RevenueHog.appAccountToken` | The same ID as a `UUID`, for StoreKit's `appAccountToken` purchase option. |
| `await RevenueHog.paywall(for:fallback:forceVariant:)` | Returns the ordered products a paywall should offer, as a `Paywall`. Never fails: it falls back to the list you pass. |
| `RevenueHog.paywallShown(_:rendered:)` | Reports that the paywall appeared, with the product IDs that rendered. Does nothing outside an experiment or for a preview. |
| `await RevenueHog.presentChurnSurvey(productId:)` | Shows the churn survey sheet now and records the answer (iOS and tvOS). Returns `.option(key, additionalInfo:)`, `.other(text, additionalInfo:)`, `.skipped` or `.notShown`. `additionalInfo` is the optional "Tell us more" text, set only when the survey's Allow additional info setting is on. |

### Options

```swift
RevenueHog.configure(options: Options(
    baseURL: URL(string: "https://hog.internal.example")!, // self-hosted or dev
    enableAutoAttribution: true,                            // default
    logLevel: .debug,                                       // default .warn
    enableChurnSurveyAutoTrigger: true,                     // default
    enableAdServicesAttribution: true,                      // default
    enableInTests: false,                                   // default
    enableAutomaticEvents: true,                            // default
    automaticEvents: AutomaticEvent.standard,               // default, all groups but four
    enableMethodWrapping: true,                             // default
    ownPages: []                                            // default
))
```

`logLevel` is `.debug`, `.info`, `.warn`, `.error` or `.silent`. The SDK
prints with a `[revenuehog]` prefix. The last four options are explained
under [Automatic events](#automatic-events).

### Without tracking

Some people must not be tracked: a child, or somebody who said no. Call
`startWithoutTracking` for them instead of `configure`, as soon as you know and at
every launch:

```swift
if mayTrack {
    RevenueHog.configure()
} else {
    RevenueHog.startWithoutTracking()
}
```

The SDK then makes no install ID and no user, records nothing and attests nothing.
Once per install it sends the bundle ID and the platform, so that the dashboard can
say how many installs are not tracked. It does not say why. Every other call does
nothing, and `purchase` and
`restorePurchases` still buy and restore.

If `configure` ran before, the SDK stops, throws away what it had not sent, and
erases its IDs and caches from the device. Only the choice made with
`setAutomaticEventsEnabled` stays. A request that is on its way already arrives, and
what RevenueHog received before stays there. When the person may be tracked later,
call `configure`: they start as a new install.

Of the options, only `baseURL`, `logLevel` and `enableInTests` matter here. In a test
or a preview nothing is sent.

### Tests and previews

A test run is not a person using your app, so the SDK turns itself off for
it. You do not have to configure anything:

| Launch | How the SDK knows |
|---|---|
| Unit tests hosted in the app | XCTest is loaded into the process, or Xcode's test variables are set. |
| UI tests (XCUITest and tools that drive the app through it) | The system's UI automation setting is on for as long as the test session runs. |
| Detox | The `-detoxServer` launch argument. |
| Xcode previews | `XCODE_RUNNING_FOR_PREVIEWS` is `1`. |

While it is off, `configure()` prints one line
(`[revenuehog] Off for this launch: …`) and sends nothing: no open ping, no
events and no App Attest enrollment. Every call is a no-op,
`paywall(for:fallback:)` returns your fallback list, `installId` and
`appAccountToken` are `nil`, and `sendFeedback` returns `.rejected`.
`purchase` and `restorePurchases` still buy and restore.

To exercise the integration from a test, turn it back on:

```swift
RevenueHog.configure(options: Options(enableInTests: true))
```

or, for one UI test, from the test itself:

```swift
let app = XCUIApplication()
app.launchEnvironment["REVENUEHOG_ENABLE_IN_TESTS"] = "1"
app.launch()
```

`REVENUEHOG_DISABLED=1` in the launch environment turns the SDK off for any
launch, previews and `enableInTests` included.

The UI automation check is compiled into debug and simulator builds only,
so App Store binaries never contain it. If you run UI tests against a
release build on a device, set `REVENUEHOG_DISABLED=1` in
`launchEnvironment`. A test that drives the app from outside without
XCUITest cannot be seen from inside the app; set the same variable there.

### When a purchase is reported

| Purchase | Reported |
|---|---|
| Anything bought with `RevenueHog.purchase(product)` | As soon as StoreKit returns it |
| A subscription or non-consumable bought with `product.purchase()` | When the app is active again after Apple's sheet, usually within a second. The SDK looks again after 3 and 10 seconds, when the app goes to the background, and at the next launch. |
| Offer codes, purchases in the App Store, purchases that somebody had to approve | When StoreKit tells the running app, or at the next launch |
| A consumable bought with `product.purchase()` | Only if your app has not finished it when the SDK looks. Report it yourself. |

A subscription is reported once. RevenueHog hears of its renewals and changes of
plan from the App Store, whether anybody opens your app or not.

StoreKit forgets a consumable as soon as it is finished, so either buy it with
`RevenueHog.purchase(product)` or add a line before you finish it:

```swift
if case .success(let result) = try await product.purchase(),
   case .verified(let transaction) = result {
    RevenueHog.attributePurchase(
        originalTransactionId: String(transaction.originalID),
        productId: transaction.productID,
        jws: result.jwsRepresentation
    )
    await transaction.finish()
}
```

Reporting a purchase twice does no harm: the SDK sends it once for each user.
It never finishes a transaction and never joins the payment queue, so it works
beside other purchase code.

### StoreKit `appAccountToken`

From 0.14.0 on the SDK reports the install with each purchase, and RevenueHog
finds the Apple Ads install behind it that way. The token is free for an ID of
your own. If you pass the install ID there already, keep it: App Store server
notifications carry it as well, so the purchase is linked at once, even if the app
never reports it.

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

// A multi-select onboarding answer: a string list (up to 10 values)
RevenueHog.track("onboarding_step", properties: ["step": "goals", "index": 1, "answer": .strings(["save_money", "track_spending"])])

// User properties for dashboard splits; nil clears a key
RevenueHog.setUserProperties(["cook_frequency": "daily", "sells_on": .strings(["app_store", "stripe"]), "old_key": nil])

let result = await RevenueHog.sendFeedback(
    kind: .bug, message: "Export crashes on iPad", rating: 2,
    data: ["screen": "export"]
)
```

Event names are lowercase snake_case, start with a letter, are at most 48
characters, and may not start with `rh_`. An invalid name is dropped with a
warning. The server keeps at most 32 distinct names per app. A property is
a string, integer, double or boolean, and properties over 2,048 bytes of
JSON are left off the event. The name `onboarding_step` is reserved for the
onboarding funnel and takes `step`, `index` and an optional `value`.

A batch goes out when 20 events are waiting, about 10 seconds after the
first one, when the app goes to the background (iOS and tvOS), on `flush()`,
on `identify`, and on the next launch. The SDK holds up to 1,000 unsent
events and drops the oldest beyond that. Offline batches wait in the offline
queue.

Your team can answer feedback, and the person reads the answer in
[Messages](#messages). An app that only has a form needs that screen as well,
or nobody sees the answer.

Feedback adds `osVersion`, `deviceModel`, `locale` and `appVersion` to
`metadata` (your own keys win). `message` is required (max 5000
characters), `rating` is 1 to 5, and `data`/`metadata` are limited to 8 KB
of JSON each.

**Apple Ads (AdServices).** After `configure()` the SDK reads
`AAAttribution.attributionToken()` (iOS 14.3+, macOS 11.1+; skipped where
AdServices is unavailable) and sends it once per install, trying again on
later launches until it is delivered, to
`POST /api/sdk/v1/adservices` with the install ID, app version, storefront
and environment (`production`, `sandbox` or `debug`). The server resolves
the campaign with Apple later. The token carries no user identifier and
needs no ATT prompt. Turn it off with `enableAdServicesAttribution: false`.

## Messages

People write to your team from inside the app, and read the answers there. One
line is enough:

```swift
Button("Help") { RevenueHog.presentMessages() }
    .revenueHogUnreadBadge()
```

For your own navigation there is the same screen as a view, on iOS and macOS:

```swift
NavigationLink("Help") {
    MessagesView(options: MessagesOptions(
        greeting: "Hi! What can we do for you?",
        note: "We usually answer within a day.",
        asksForKind: true
    ))
}
```

Messages are off for an app until you switch them on in its settings in the
dashboard. Until then the screen says "New messages are off."

It has the system's fonts and the tint of the view around it, and speaks the 17
languages of the churn survey. All options can be left out:

| Option | |
|---|---|
| `title` | Above the screen. "Messages" if left out. |
| `greeting` | Above the first message. |
| `note` | One sentence under the text field. It is not shown while nobody can answer in the app. |
| `asksForKind` | Lets the person say whether it is a question, a problem, an idea or praise. |
| `tint` | For the sheet, if your app sets its color with `.tint` in SwiftUI. Such a color does not reach a sheet. |

`title`, `greeting` and `note` are shown as you pass them, so translate them
yourself.

**Who can read a thread.** The SDK makes a secret key with the first message and
keeps it in the Keychain. Only this device can read what was written with it. After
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

**A screen of your own**, also on watchOS and tvOS:

```swift
let threads = try await RevenueHog.messageThreads()
let messages = try await RevenueHog.messages(in: threads[0].id)
let result = await RevenueHog.sendMessage("It crashes on export", in: threads[0].id)
await RevenueHog.markSeen(threads[0].id)
for await count in RevenueHog.unreadMessages { badge = count }
```

A message has at most 5,000 characters. A thread that was just begun has an ID that
starts with `new:` until the server has it, and the calls take that one too.

## Automatic events

On iPhone and iPad the SDK records a short list of things by itself:

| Group | What is recorded |
|---|---|
| `.reviewPrompt` | The rating prompt appeared, it was closed after so many seconds, or your app asked and it did not appear. Your app opened its "write a review" page. |
| `.sessions` | How often and how long people use the app, as totals per day |
| `.permissions` | The answer to a permission question (notifications, tracking, camera, microphone, photos, location, contacts, calendar), and a change of mind in Settings later |
| `.purchases` | A purchase was started, cancelled or failed, with the product ID and one of a few reasons. A restore worked or did not. |
| `.manageSubscription` | Someone opened the page to manage their subscriptions |
| `.sharing` | The share sheet was used or closed, and whether it was Messages, Mail, AirDrop, Copy or saving a picture. Any other app is only "other". |
| `.screenshots` | Someone took a screenshot |
| `.notifications` | Someone opened the app from a notification, and whether that was a push from a server or one your app scheduled |
| `.links` | A link opened the app, a universal link or one with your own scheme: which of your domains it was on, `utm_source` and `utm_campaign`. Never the rest of it. A tap on one of your own RevenueHog short links also counts for that link. |
| `.signIn` | A sign-in finished, was cancelled or failed, after how many seconds, and with which provider. Never who it was. |
| `.leaving` | Someone left for your app's page in Settings, the App Store or a link. Of a link only whether it was a page, a mail, a call or another app, and which of your `ownPages`. |
| `.reinstalls` | Someone deleted the app and is back |
| `.widgets` | How many of your widgets are in use |

Four more groups stay off until you ask for them:

| Group | What is recorded |
|---|---|
| `.screens` | Which [screens](#screens) people see, and which one they leave the app from |
| `.launchTime` | How long the app takes to start |
| `.stability` | That the app crashed, hung or ran out of memory, and in which version. Not where in your code, so keep your crash reporter. |
| `.copies` | That something was copied in the app, never what |

```swift
Options(automaticEvents: AutomaticEvent.standard.union([.screens, .stability]))
```

It never reads content: not what is shared or copied, not what a notification
says, and not what is on a screenshot. A purchase that went through is not in
the list, because RevenueHog hears of it from the App Store. At most 50 events
of one name are recorded per install and day. Nothing is recorded on a Mac,
Apple TV, Apple Watch or Apple Vision Pro, or in app extensions. An iPad app on
Apple Vision Pro is recognized from visionOS 26.1 on.

The names start with `rh_`, and they do not count toward the 32 names your
app has for `track`. The [contract](../docs/automatic-events.md) lists every
event with its properties.

### Switches

```swift
Options(enableAutomaticEvents: false)                  // nothing automatic
Options(automaticEvents: [.reviewPrompt, .sessions])   // only these groups
Options(automaticEvents: AutomaticEvent.standard.subtracting([.links]))   // all but one
Options(enableMethodWrapping: false)                   // leaves system methods alone
RevenueHog.setAutomaticEventsEnabled(false)            // at run time, remembered
```

- **Method wrapping.** iOS does not tell anybody that an app asked for a
  rating, opened a link, showed a share sheet or a sign-in, or what opened it.
  So the SDK wraps a few public methods, only for the groups that are on, and
  always calls the original with the same arguments. With
  `enableMethodWrapping: false` it leaves them alone. Then a prompt that did
  not appear, links to the review and subscriptions pages, sharing, sign-ins,
  ways out and UIKit's screens are not recorded, and what opened the app takes
  a line of your code. Say it in the first `configure()`: what is wrapped
  stays wrapped until the app is closed.
- **At run time.** `setAutomaticEventsEnabled(false)` is remembered across
  launches and throws away what was not sent yet. `true` does not bring back
  what your options leave out.
- **From the server.** In the dashboard you can switch a group off for all apps
  of a project, and RevenueHog can switch an event off for one SDK version. Your
  app needs no update for either.

**Apps for children, and apps that ask for consent.** An app for children, or
one that needs consent for analytics, has to switch automatic events off, or
start with them off and switch them on once the person agrees:

```swift
RevenueHog.setAutomaticEventsEnabled(hasAgreed)  // before configure()
RevenueHog.configure()

// When the person agrees, or changes their mind:
RevenueHog.setAutomaticEventsEnabled(true)
```

This switch is only for automatic events. `track`, the daily open ping and
purchase attribution go on without it.

### What opened the app

Call `configure()` in the `init` of your `App`, or in
`didFinishLaunchingWithOptions`. Called later, it misses the notification or
the link that started the app.

- **Notifications.** iOS tells only your notification delegate about a tap, so
  the SDK listens in on `userNotificationCenter(_:didReceive:)` there. An app
  without that method records nothing here. A button counts when it opens the
  app.
- **Links.** The SDK sees them in every app with scenes, and SwiftUI apps have
  them. A link counts when it opens the app or brings it back to the front. It
  does not count while the app is in use, when a notification brought it, or
  when it is the way back from a sign-in or from a page your app opened in the
  past 10 minutes.
- **Links in your own widgets** can look like any other. With
  `utm_source=widget` in them you can tell those apart.

An app without scenes, without method wrapping, or with a notification delegate
that only passes its calls on to another object adds a line where they arrive:

```swift
RevenueHog.notificationOpened(response)
RevenueHog.openedFromLink(url)
```

### Sign-ins and ways out

- **Sign-ins.** The SDK sees Sign in with Apple, passkeys and
  `ASWebAuthenticationSession`, which most sign-in SDKs use. For any other way
  add `RevenueHog.signInFinished(.google, .finished)`, or `.cancelled` or
  `.failed`. One that both saw counts once. Behind a sign-in service like Auth0
  the SDK only sees `other`, and then takes the provider from that line.
  `finished` means that the provider sent the person back, not that your app
  let them in. Signing out does not count when the address says so
  (`/logout`, `/end_session`). A payment in the same sheet does, as Stripe's
  SDK opens one for some banks.
- **Ways out.** A link counts when someone really left the app for it. Its
  address is never sent. To tell pages of your own apart, name them:
  `Options(ownPages: ["example.com/terms", "help.example.com"])`. The entry
  that fits is sent, and "example.com/terms" also fits
  `https://www.example.com/terms/eu?lang=en`. Apple's store sheet inside the
  app counts as the App Store. Ad networks use it too, so in an app with ads
  those taps count as well.
- **Reinstalls.** Deleting an app keeps its Keychain, and the SDK leaves a mark
  there. Only someone who had 0.12.0 before is seen coming back, and nobody in
  an app that clears its Keychain at the first start.

### Screens

With `.screens` on, a UIKit view controller of your app counts under the name of
its class. SwiftUI views need a name:

```swift
PaywallView().hogScreen("Paywall")
```

`RevenueHog.screen("Paywall")` does the same from anywhere in the app. In
`viewDidAppear` or right before it, that name replaces the name of the class.
Use fixed names of at most 60 characters, never a title someone typed, a name or
an ID. A day has room for 30 of them.

### Purchases

StoreKit 2 tells only the caller that a purchase was cancelled or failed, so
this one takes a line of your code:

```swift
let result = try await RevenueHog.purchase(product)  // in place of product.purchase()

// Any other way to buy:
let result = try await RevenueHog.purchase(product) {
    try await product.purchase(confirmIn: scene)
}

try await RevenueHog.restorePurchases()              // in place of AppStore.sync()
```

They return what StoreKit returns, throw what StoreKit throws, and buy and
restore even when the SDK is off. When another SDK makes the purchase, report
it yourself:

```swift
RevenueHog.purchaseStarted("pro_yearly")
RevenueHog.purchaseCancelled()         // the product of the last start
RevenueHog.purchaseFailed(error: error)
RevenueHog.restoreFinished(ok: true)
```

- **StoreKit 1** purchases need no line, as long as your app observes the
  payment queue. The SDK only reads the queue and never joins it, so it
  cannot take a purchase away from your app. Two things it does not see: a
  purchase that fails before the App Store's sheet comes up, and a restore,
  which you can report with `restoreFinished(ok:)`.
- **Apple's store views** (`SubscriptionStoreView`, `ProductView`): add
  `.onInAppPurchaseStart { RevenueHog.purchaseStarted($0.id) }`. Report a
  cancelled purchase only if your app has an `onInAppPurchaseCompletion`
  already. Do not add one for this: with it, StoreKit no longer sends the
  purchase through `Transaction.updates`.
- **Apple's sheet for managing subscriptions** takes a line too. Links to the
  subscriptions page do not.

```swift
RevenueHog.manageSubscriptionOpened()
try? await AppStore.showManageSubscriptions(in: scene)
```

### What you can know about the rating prompt

iOS decides whether the prompt appears. The SDK records that it appeared and
how many seconds it was up. When your app asks and nothing appears within 10
seconds, it records that too.

Nobody can know the stars, or whether the person sent them. Apple does not
tell any app, and the SDK does not guess: a prompt that was up for a long time
is no proof of a rating.

### Sessions

A session starts when the app comes to the foreground and ends when it goes to
the background. Coming back within 30 seconds continues the same one, and an
alert or a purchase sheet does not end it. Sessions are not sent one by one:
the SDK keeps totals per user and UTC day, and sends them when the app goes to
the background and along with events. `.widgets`, `.screens` and `.launchTime`
are part of these totals, so they need `.sessions` too.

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

`paywall` never fails. It tries a fresh cache, then one network fetch with
a 2.5 second deadline, then a stale cache, then your `fallback` list. So
the list you pass is what a user sees when nothing else is available. Do
not pass an empty one.

Render in the returned order. StoreKit's `Product.products(for:)` comes
back unordered, and the order is part of what gets tested, which is why
`paywall.products()` sorts for you. It leaves out any product StoreKit does
not return. Call `paywallShown` once the paywall is on screen, with the IDs
that rendered, so experiments count real exposures.

A `Paywall` carries:

| Property | Meaning |
|---|---|
| `skus` | The ordered list. Each `PaywallSku` has a `productId` and a `kind`: `.subscription`, `.iap` or `.unknown` (fallback entries). |
| `productIds` | The same list as plain IDs |
| `entitlement` | The name you asked for |
| `experimentId`, `variantKey` | Set while an A/B test is serving this install, for your own analytics |
| `isFallback` | `true` when the compiled-in list is showing |
| `isPreview` | `true` for a `forceVariant` preview. `paywallShown` sends nothing for one. |

The cache is per entitlement and lasts as long as the server says, an hour
by default. It clears on `reset()` and when `identify` changes the user.

`forceVariant:` is for QA. It previews a named variant, skips the cache,
and is honored by the server only for sandbox and Xcode builds. The SDK
reports StoreKit's environment itself on iOS 16, macOS 13, tvOS 16 and
watchOS 9 or later, and those installs are kept out of experiment results.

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

The sheet is UIKit, so it shows on iOS, Mac Catalyst and tvOS. On native
macOS and on watchOS `presentChurnSurvey` returns `.notShown`.

It shows on its own on the first launch after StoreKit renewal info says
auto-renew is off, once per cancellation, unless the dashboard turns the
automatic trigger off or you set `enableChurnSurveyAutoTrigger: false`. For
your own "Manage
subscription" button, call it first:

```swift
Button("Manage subscription") {
    Task {
        await RevenueHog.presentChurnSurvey(productId: "pro.monthly")
        RevenueHog.manageSubscriptionOpened()
        try? await AppStore.showManageSubscriptions(in: scene)
    }
}
```

The "Other", "Skip", "Send" and "Tell us more (optional)" labels ship
localized in the package bundle (17 locales, English fallback). The survey
title, options and placeholder come localized from the dashboard.

## Customer opens

The SDK sends one `POST /api/sdk/v1/open` per device per UTC day with the
current app user ID, each time the app comes to the foreground. A launch
counts only when the app opens in the foreground: a background launch
(background refresh, a silent push, a notification action handled in the
background) sends nothing, and app extensions never send it. An app that stays in the foreground across UTC midnight sends the new day's ping a few minutes after midnight, so a session that spans two days counts on both. Every person who opens the app is a user in the dashboard, not
only subscribers, and each day they open it counts toward daily, weekly and
monthly active users. The ping carries the app version and, when StoreKit
reports it, the store environment, so TestFlight and debug opens stay out of
production user counts.
It also carries context for the dashboard's audience breakdowns: the build
number (`CFBundleVersion`), App Store country, time zone, the app's resolved
UI language, notification permission (read without prompting), device class
(`phone`, `tablet`, `mac`, `tv`, `vision` or `watch`) and install source
(`app_store`, `testflight` or `xcode`, from the StoreKit environment). Each
is left out when unknown, and a slow read never holds the ping.
An `identify(userId:)` that changes the user sends the anonymous ID along so the server
merges the two; it waits for an open ping still in flight, so calling it right after
`configure()` is safe. After `reset()`, the new anonymous user gets its first open ping on the
next UTC day.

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
| Rating prompts, purchases that were given up, permission answers and time in the app | Yes |
| Apple Ads campaign for each install | Yes |
| Users who never pay counted as customers | Yes |

## Behavior notes

- **One copy per app.** Two configured copies count everything twice, for
  example this package beside the React Native SDK, or two frameworks that
  each contain it.
- **Never throws into your app.** Every runtime failure is caught and
  logged. A call made before `configure` logs a warning and does
  nothing: `paywall` returns your fallback, `sendFeedback` returns
  `.rejected` and `presentChurnSurvey` returns `.notShown`. `purchase` and
  `restorePurchases` always do their work, and pass on what StoreKit throws.
  The one deliberate stop is the DEBUG assertion for a missing App Attest
  capability.
- **Offline-safe.** Identify, attribute, events, feedback, survey answers
  and the Apple Ads token retry on a network error, `429` or `5xx` with
  exponential backoff (3 attempts), then wait in an on-disk queue (cap
  100). The queue is replayed at launch, on `flush()`, on `identify`, and
  after any request succeeds. Any other `4xx` is dropped. A full queue
  takes no new event batch: the events wait in front of it, the newest 1,000.
  A request that needs room takes it from the oldest event batch, so a backlog
  of events never takes a purchase's place in the queue. The queue file is in
  the app's Caches directory, which iOS may clear when storage runs low.
- **Not everything queues.** The daily open ping and `paywallShown` try
  twice and give up. A paywall fetch and the survey fetch try once.
- **Startup-safe.** Calls made while enrollment is still in flight wait up
  to 10 seconds for the device token, then go out unattested so a slow first
  launch still delivers data. A paywall fetch does not wait.
- **Waits for the first unlock.** iOS can start your app after a restart
  before anybody has unlocked the device, for a push for example. Nothing the
  SDK stored can be read then, so it sends nothing and makes up no IDs. Your
  calls wait in their order until it can be read, which the SDK tries when the
  device is unlocked and when the app becomes active. If the app ends before
  that, they are gone, and the next launch finds the purchases. `paywall`,
  `sendFeedback` and `presentChurnSurvey` don't wait: they answer as they do
  before `configure`. Once the device was unlocked, everything works behind the
  lock screen as well.
- **Idempotent where it can be.** Identify and attribute dedupe server-side,
  and the SDK skips transactions it already reported for the current user.
  Every event carries an ID, so a batch that is sent again because its
  response was lost is stored once. Feedback whose response was lost is
  stored twice.
- **Purchases follow the user.** When `identify` changes the user, the SDK
  reports that user's purchases again under the new ID. A queued
  attribution goes out under the user its transaction was last reported
  for. A guest who comes after an account takes none of them over.
- **Private.** No IDFA, no fingerprinting. What goes out: your user ID (or
  an anonymous UUID); bundle ID, OS version, device model, locale and app
  version; attributes you pass; the events, feedback and churn-survey
  answers your app sends; the [automatic events](#automatic-events) and
  session totals; purchase and product IDs, with the Apple-signed
  transaction JWS and StoreKit's environment; the App Attest enrollment and
  the device token it earns; a per-install ID (a UUID in the Keychain that
  survives reinstalls) with each `identify`, open and purchase, each paywall
  request and the Apple Ads token; and, unless `enableAdServicesAttribution`
  is off, the Apple Ads attribution token with the storefront country. The
  [API contract](../docs/api-contract.md) lists every field.

## Privacy manifest

The package ships its own `PrivacyInfo.xcprivacy`, so Xcode's privacy
report for your app includes the SDK and you do not repeat its entries in
your own manifest. It declares:

- **Tracking**: none. No tracking domains, no IDFA, no fingerprinting, so
  the SDK needs no App Tracking Transparency prompt.
- **Collected data**, all linked to the user and none used for tracking:
  purchase history, device ID (the install ID and anonymous user ID), user
  ID, product interaction (events, automatic events, session totals, opens,
  paywall impressions), customer support (feedback and messages), other user content
  (churn survey answers),
  advertising data (the Apple Ads token) and other data types (the device
  and app context on the daily open: OS version, device model and class,
  locale, time zone, App Store country, app version and build, UI language,
  notification permission and install source, none of it an identifier).
- **Required-reason APIs**: `UserDefaults`, with reason `CA92.1`.

The manifest lists everything the SDK can collect. Some of it only goes out
when you use the matching feature: `identify`, `track`, `sendFeedback`,
messages, the churn survey, or Apple Ads attribution. Automatic events go out unless you
switch them off. In App Store Connect they are Product Interaction: linked to
the user, for analytics, not used for tracking. Your answers to the App Privacy
questions in App Store Connect are still yours to give, and should cover
the features your app uses, plus anything you pass in `setAttributes` or
event properties.

Two groups of automatic events are something else, and the SDK's manifest leaves
them out because they are off by default. An app that asks for them adds this to
its answers and to its own privacy manifest, linked to the user, for analytics:

| Group | Answer in App Store Connect | Type in the manifest |
|---|---|---|
| `.stability` | **Crash Data** | `NSPrivacyCollectedDataTypeCrashData` |
| `.launchTime` | **Performance Data** | `NSPrivacyCollectedDataTypePerformanceData` |

## Troubleshooting

- **Nothing shows up**: make sure your App Store Connect key is connected
  in the RevenueHog dashboard, because the server maps your bundle ID to
  your org through it. Set `logLevel: .debug` to see enrollment, queueing
  and network errors. A request that succeeds logs nothing.
- **Customers show as "unverified"**: expected on simulator. On a physical
  device it usually means the App Attest capability is missing from the app
  target, and a DEBUG build stops on an assertion at launch. It can also
  last up to 24 hours after you first connect the app (see "How auth
  works").
- **Purchases appear but are not linked to users**: call
  `identify(userId:)` after login; earlier purchases re-attribute
  automatically.
- **Sandbox purchases**: attribution works in sandbox too; the dashboard
  hides sandbox data unless you enable it in settings.
- **Self-hosting**: point `Options.baseURL` at your deployment. The paths
  are in the [API contract](../docs/api-contract.md).

## Tests

```sh
swift test   # at the repo root, where Package.swift lives
```

Queue persistence, payload encoding, retry/backoff, identity aliasing, the
App Attest enrollment state machine, automatic events, session totals, and
the entitlement self-check are covered against mocked transport,
attest-service and system seams. No network, no
device, no Keychain needed.
