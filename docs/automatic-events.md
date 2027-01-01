# Automatic events

From 0.11.0 on the SDKs record a short list of things by themselves: whether
the rating prompt really appeared, who opened the purchase sheet and backed
out, how people answered permission questions, how often and how long they use
the app. This page is the contract for all three SDKs and the server. The wire
format is in [api-contract.md](api-contract.md).

0.12.0 adds what happens around the app: opens from notifications and links,
widgets, sign-ins, reinstalls, and the ways out. It also adds four groups that
stay off until an app asks for them: screens, launch time, stability and copies.

Automatic names start with `rh_`. They do not count toward the 32 names an app
can use with `track`, and `track` cannot send them.

## What is recorded

| Group | Event | Properties |
|---|---|---|
| `reviewPrompt` | `rh_review_prompt_shown` | none |
| | `rh_review_prompt_closed` | `seconds` |
| | `rh_review_prompt_not_shown` | none |
| | `rh_review_page_opened` | none |
| `sessions` | sessions, as daily totals (see below) | |
| `permissions` | `rh_permission_answered` | `permission`, `answer`, `where` |
| `purchases` | `rh_purchase_started` | `product`? |
| | `rh_purchase_cancelled` | `product`? |
| | `rh_purchase_failed` | `product`?, `reason` |
| | `rh_restore_finished` | `ok` |
| `manageSubscription` | `rh_manage_subscription_opened` | none |
| `sharing` | `rh_shared` | `completed`, `to`? |
| `screenshots` | `rh_screenshot_taken` | none |

From 0.12.0 on:

| Group | Event | Properties |
|---|---|---|
| `notifications` | `rh_notification_opened` | `cold`, `button`?, `remote`? |
| `links` | `rh_opened_from_link` | `cold`, `kind`, `host`?, `source`?, `campaign`? |
| `signIn` | `rh_sign_in_finished` | `provider`, `result`, `seconds`? |
| `leaving` | `rh_settings_opened` | none |
| | `rh_app_store_page_opened` | none |
| | `rh_outside_link_opened` | `kind`, `page`? |
| `reinstalls` | `rh_app_reinstalled` | none |
| `widgets` | how many are in use, in the daily totals | |
| `screens` (off) | views and exits, in the daily totals | |
| `launchTime` (off) | launches and their time, in the daily totals | |
| `stability` (off) | `rh_app_crashed` | `version`? |
| | `rh_app_hung` | `version`?, `seconds`? |
| | `rh_app_out_of_memory` | `version`? |
| `copies` (off) | `rh_content_copied` | none |

Groups marked "off" are recorded only when the app asks for them. The others
are on. `widgets`, `screens` and `launchTime` travel with the sessions, so they
need `sessions` too.

Values:

- `seconds`: a number from 0 to 600 with at most one decimal.
- `permission`: `push`, `tracking`, `camera`, `microphone`, `photos`,
  `location`, `contacts` or `calendar`.
- `answer`: `allowed`, `denied`, `limited` (some photos or some contacts) or
  `provisional` (quiet notifications).
- `where`: `prompt` when the system's question was answered, `settings` when
  the person changed their mind there later.
- `product`: the store's product ID, left out when it is not known.
- `reason`: `network`, `not_allowed`, `product_unavailable`, `already_owned`,
  `offer`, `store_problem`, `app_setup` or `unknown`. Apple never says
  `already_owned` and Google has no code for `offer`.
- `ok` and `completed`: booleans.
- `to`: `messages`, `mail`, `copy`, `airdrop`, `save` or `other`. Left out when
  the sheet was closed without a choice.
- `cold`: whether the app was not running before, so that this open started it.
- `button`: `true` when a button on the notification was used, `false` when the
  notification itself was tapped.
- `remote`: `true` for a push from a server, `false` for a notification the app
  scheduled itself. Left out when that is not known.
- `kind` of `rh_opened_from_link`: `web` for an https link that opens the app
  (a universal link, an App Link), `app` for a link with the app's own scheme.
- `host`: the domain of a `web` link in lowercase, at most 100 characters. These
  are the app's own domains. Never for `app`.
- `source` and `campaign`: `utm_source` and `utm_campaign` of the link, 1 to 40
  letters, digits, spaces, dots, underscores, hyphens or plus signs. Left out
  when they hold anything else.
- `provider`: `google`, `apple`, `facebook`, `microsoft`, `github`, `x`,
  `discord`, `passkey` or `other`. `other` is never named.
- `result`: `finished`, `cancelled` or `failed`. `finished` means that the
  provider sent the person back, not that the app let them in.
- `seconds` of `rh_sign_in_finished`: from the start of the sign-in to its end.
  Of `rh_app_hung`: how long the app stood still. Both 0 to 600 with one decimal.
- `kind` of `rh_outside_link_opened`: `web`, `mail`, `phone` (calls and
  messages) or `app` (any other scheme).
- `page`: the entry of `ownPages` in the options that fits the link. No other
  address is ever sent.
- `version`: the version of the app it happened in, at most 40 characters.

A finished purchase is never sent. The server learns it from the store, and two
sources would count it twice. A purchase that waits for approval (Ask to Buy)
is not a failure and is not sent either.

## Where each one comes from

| | Swift | React Native | Android (Kotlin) |
|---|---|---|---|
| Prompt shown, closed | automatic | iOS automatic, Android with one line | with one line |
| Prompt not shown | automatic, needs method wrapping | the same | with one line |
| Review page opened | automatic, needs method wrapping | iOS only, the same | no |
| Sessions | automatic | automatic | automatic |
| Permissions | automatic | automatic, not in Expo Go | automatic |
| Purchase started | StoreKit 1 automatic, else one line | one line | one line |
| Purchase cancelled, failed | StoreKit 1 automatic, else one line | automatic with `expo-iap` and `react-native-iap`, else one line | automatic with `billingListener`, else one line |
| Restore finished | one line | one line | one line |
| Manage subscription opened | links automatic, needs method wrapping; Apple's own sheet one line | iOS the same, Android one line | one line |
| Shared | automatic, needs method wrapping | iOS only, the same | no |
| Screenshot | automatic | iOS only | no |
| Notification opened | automatic with a notification delegate, needs method wrapping | automatic with `expo-notifications`, on Android also for pushes that Firebase shows itself, else one line | pushes that Firebase shows itself, else one line |
| Opened from a link | automatic, needs method wrapping and scenes | automatic | automatic |
| Sign-in finished | Apple's own sheet, passkeys and web sign-ins, needs method wrapping, else one line | iOS the same, Android one line | one line |
| Settings, store page, outside link | automatic, needs method wrapping | iOS only, the same | no |
| Reinstalled | automatic | iOS only | no |
| Widgets | automatic | automatic | automatic |
| Screens | UIKit automatic with method wrapping, SwiftUI one line | one line | activities automatic, else one line |
| Launch time | automatic | automatic, on Android from Android 15 on | automatic |
| Crashed, hung, out of memory | automatic | automatic | automatic, from Android 11 on |
| Copied | automatic | automatic | automatic |

Play Billing's response codes: 12 is `network`, 3 `not_allowed`, 4
`product_unavailable`, 7 `already_owned`, 5 and 8 `app_setup`, -3, -2, -1, 2 and
6 `store_problem`, and any other `unknown`.

A StoreKit 1 purchase that fails before Apple's sheet comes up is not seen,
because it never reaches the payment queue.

They are recorded on iPhone, iPad and Android only. Nothing is recorded on
macOS, tvOS, watchOS or visionOS, in Mac Catalyst, in an iPhone app running on
a Mac, in an app extension, or while the SDK is off (tests and previews). An
iPhone or iPad app on visionOS can be told from visionOS 26.1 on, and records
before that.

## Switches

The same names in all three SDKs:

```swift
Options(enableAutomaticEvents: false)                  // nothing automatic
Options(automaticEvents: [.reviewPrompt, .sessions])   // only these groups
Options(automaticEvents: AutomaticEvent.standard.union([.screens]))   // one more
Options(enableMethodWrapping: false)                   // keeps what needs no wrapping
Options(ownPages: ["example.com/terms", "help.example.com"])          // pages to tell apart
RevenueHog.setAutomaticEventsEnabled(false)            // at run time, remembered
```

- What is on by default has a name: `AutomaticEvent.standard`. It holds every
  group but `screens`, `launchTime`, `stability` and `copies`.
- A server switch can only take away. A group the app did not ask for stays off,
  whatever the dashboard says.
- `ownPages` exists in Swift and React Native. An entry is a host, or a host with
  the start of a path, without `https://`. The longest entry that fits is sent as
  `page`: "example.com/terms" fits https://example.com/terms and
  https://www.example.com/terms/eu?lang=en. At most 50 entries of at most 80
  characters: lowercase letters, digits, dots, slashes, underscores and hyphens.
- `enableMethodWrapping` exists in Swift and React Native. Android has nothing
  to wrap.
- `setAutomaticEventsEnabled(false)` is kept across launches until it is called
  with `true`. It also throws away what was recorded and not sent yet: this is
  what an app calls when a person withdraws their consent. A request that failed
  is tried again without it, so every body is made right before it goes out. It
  works before `configure()` too, and then nothing is recorded in between. What
  stays on the device is never sent: today's counts for the limits below, and in
  React Native the short numbers of the last 20 opens, with a note of the groups
  they are complete for. They keep an old one from counting after a yes.
- `enableAutomaticEvents: false` means never. The switch at run time cannot
  bring back what the options leave out.
- The server can switch events off too, for one SDK version or for all apps of
  a project. It sends `automaticOff` with the answers to `/open` and `/events`:
  a list of event names, `rh_session` for the daily totals, or `*` for
  everything. Three parts of the totals have names of their own: `rh_widgets`,
  `rh_screens` and `rh_launch_time`. The SDK remembers the last list it was
  sent, and throws away what is waiting under a name on it. An answer without
  the field changes nothing, and an empty list switches everything back on.
- An event is recorded only when all of these allow it. The helper calls below
  record nothing when it is off, and they still do their other work:
  `RevenueHog.purchase(product)` always buys.

## The one line helpers

Swift:

```swift
let result = try await RevenueHog.purchase(product)               // in place of product.purchase()
let result = try await RevenueHog.purchase(product) {             // any other way to buy
    try await product.purchase(confirmIn: scene)
}
try await RevenueHog.restorePurchases()                           // in place of AppStore.sync()

RevenueHog.purchaseStarted("pro_yearly")                          // for purchases another SDK makes
RevenueHog.purchaseCancelled("pro_yearly")
RevenueHog.purchaseFailed("pro_yearly", error: error)
RevenueHog.restoreFinished(ok: true)
RevenueHog.manageSubscriptionOpened()                             // before manageSubscriptionsSheet

RevenueHog.screen("Paywall")                                      // or .hogScreen("Paywall") on a view
RevenueHog.signInFinished(.google, .finished)                     // for a sign-in the SDK cannot see
RevenueHog.notificationOpened(response)                           // only without method wrapping
RevenueHog.openedFromLink(url)                                    // only without method wrapping
```

Kotlin:

```kotlin
RevenueHog.reviewPromptRequested()                                // right before launchReviewFlow
RevenueHog.purchaseStarted("pro_yearly")                          // right before launchBillingFlow
RevenueHog.purchaseCancelled("pro_yearly")                        // only without billingListener
RevenueHog.purchaseFailed("pro_yearly", responseCode)             // only without billingListener
RevenueHog.restoreFinished(true)
RevenueHog.manageSubscriptionOpened()

RevenueHog.screen("Paywall")                                      // Compose and fragments
RevenueHog.signInFinished(SignInProvider.GOOGLE, SignInResult.FINISHED)
RevenueHog.notificationOpened()                                   // where a notification of yours opens the app
RevenueHog.openedFromLink(uri)                                    // only for activities without AndroidX
```

React Native has the same functions as Kotlin, with camelCase arguments:
`screen('Paywall')`, `signInFinished('google', 'finished')` and
`notificationOpened({ remote: true })`. Links need no line there.
`reviewPromptRequested()` does nothing on iOS, where the prompt is seen without
it, so the call can stay in shared code. `notificationOpened()` does nothing for
a tap the SDK has read from `expo-notifications` already.

A sign-in the SDK saw by itself and the app reports too, or the other way round,
with the same provider and result within 30 seconds, counts once. `other` fits
every provider: behind a sign-in service the SDK cannot tell who was asked. When
the SDK had recorded `other` and the app names the provider, the event takes that
name, as long as no request has taken it along yet.

`purchase`, `purchaseCancelled` and `purchaseFailed` fill in the product of the
last `purchaseStarted` in the past 30 minutes when none is given.

One step of a purchase counts once. When the SDK saw it by itself and the app
reports it too, or the other way round, with the same event and a product that
fits, within 30 seconds, the second report is dropped. Each report answers for
one other, so two real cancels in a row are two. React Native also drops a
repeat by the same listener within 2 seconds, because the store libraries report
some errors twice.

### React Native and the store libraries

The SDK listens to `expo-iap` and `react-native-iap`, whichever is installed.
What these libraries do not say, it cannot know:

- `react-native-iap` 12 and 13 with StoreKit 2 report a cancel only to the code
  that started the purchase. The app passes that error on:
  `purchaseFailed(productId, error)`, which knows a cancel when it sees one.
  With StoreKit 1 they report it only while the app itself listens.
- `react-native-iap` 14.0 to 14.7.20 and both libraries on Android name no
  product in an error. It is filled in after `purchaseStarted`. Some failures on
  iOS that name none are only counted after it.
- With `react-native-iap` 12 and 13 on iOS, an app that never attaches a purchase
  listener of its own gets no automatic attribution and calls
  `attributePurchase`.

And what the SDK does so that it never takes anything away from the app:

- It never is the first listener of a library that hands kept purchases to the
  first one, or it says that it wants none of them
  (`dedupeTransactionIOS: false`).
- It never removes its listener from `react-native-iap` 14.0 to 14.7.15. There,
  removing one on iOS removes them all, so it only goes quiet.
- It attaches again to 14.7.16 and later when the app leaves the foreground and
  at `purchaseStarted`, because `endConnection()` drops every listener.

## Sessions

A session starts when the app comes to the foreground and ends when it goes to
the background. Coming back within 30 seconds continues the same session. An
app that is only inactive (a purchase sheet, an alert, Control Center, the app
switcher) has not been left, so the session goes on.

Sessions are the one thing that happens all the time, so they are not sent one
by one. Each install keeps running totals per user and UTC day and sends the
totals:

```json
{ "appUserId": "user_42", "day": "2026-12-24", "key": "9f2c61ab04d7e35b",
  "sessions": 3, "cold": 1, "seconds": 812 }
```

- `day` is the UTC day the session started on. A session that runs across
  midnight stays with the day it started.
- `sessions` goes up when a session starts, so an app that crashes still
  counts it. `cold` counts the sessions that were the first of their process.
- `seconds` is the time in the foreground, whole seconds. Time in the
  background never counts, also not the 30 seconds above.
- `key` is 16 random hex characters, made with the record. It names the record
  within its app and day, whoever the user is. The server keeps the highest
  numbers it has seen for each key, and adds the keys up. So a record can be
  sent as often as needed: a lost answer or a repeat never counts anything
  twice, and a lost request is made up for by the next one.
- When an anonymous user is identified, the record of the day moves to the new
  ID with the same key. When the ID changes in any other way (`reset()`, or
  another user), the old record is closed and a new one with a new key begins,
  which counts the session that is running as its first.
- Records are written to disk when a session starts and when the app goes to
  the background. A record is sent then, with the next batch of events and at
  the next launch, until the server has accepted its latest numbers. Records
  older than 7 days are dropped, and at most 14 are kept. None is sent while
  `rh_session` is switched off.
- At a login the totals go out after `/identify`, so the server renames the
  anonymous user and has nothing to merge. A login that waits in the offline
  queue goes out before newer events, and the totals wait for it. The queue is
  tried once per flush.
- React Native: on iOS from the app's own notifications, on Android from the
  native module, which sees activities start and stop. Without the module (Expo
  Go, a build from before 0.11.0) it is `AppState`, which on Android calls a
  purchase sheet or a permission question "background". When the JavaScript is
  loaded again, in development or for an update over the air, another session
  begins, which is not cold.

### More in the same record

From 0.12.0 on a record can carry what else is known about that day:

```json
{ "appUserId": "user_42", "day": "2026-12-24", "key": "9f2c61ab04d7e35b",
  "sessions": 3, "cold": 1, "seconds": 812,
  "widgets": 2, "launches": 1, "launchMs": 840,
  "screens": { "Paywall": [2, 1], "Home": [5, 0] } }
```

All four are optional, and each is left out when its group is off.

- `widgets`: how many of the app's widgets are in use on this device now, 0 to
  99. Left out in an app that has no widgets: not known is not zero.
- `launches` and `launchMs`: the launches that were measured, and the
  milliseconds they took together.
- `screens`: for each screen how often it was shown, and how often the app was
  left from it. At most 30 names of 1 to 60 characters. Names after that are not
  counted that day. The server counts at most 100 views of a screen from each
  record, so a screen that shows itself in a loop does not drown the others.
- `launches` and `launchMs` only go up, like the sessions, and the highest
  numbers count. `widgets` and `screens` come from the later copy of a record, the
  one with more `sessions`, or with as many and more `seconds`. So they may also go
  down again.
- A record goes out again when any of these changed, like one with new sessions.
- When the user changes, the new record starts with the same `widgets`, with the
  screen that is showing as its first view, and without launches.

## The rating prompt

What can be known: it appeared, it was closed after so many seconds, or the app
asked and nothing appeared. What cannot be known, on any platform: the stars,
and whether the person sent them. The SDK never guesses it from the time.

- **Shown (iOS).** The system puts the prompt in a window of its own.
  `UIWindow.didBecomeVisibleNotification` reports the window, and it is the
  prompt when its class ships in the same framework as
  `SKStoreReviewController`. No private name is used.
- **Closed (iOS).** An associated object on that window is freed with it.
- **Not shown (iOS).** The app asked, and no such window appeared within 10
  seconds in the foreground. If the app turns inactive within 1 second of
  asking, the prompt is drawn outside the app: that is shown, and closed when
  the app is active again. If the app goes to the background before the 10
  seconds are over, nothing is recorded. A second request while one is waiting
  is ignored.
- **Android.** `reviewPromptRequested()` opens the same 10 seconds. An activity
  from Google's library (`com.google.android.play.core.`) that appears in them
  is the prompt. It is closed when an activity of the app is in front again,
  because Android destroys the prompt's own up to 10 seconds later. Without the
  call nothing is recorded, because the library uses the same activity for app
  updates.
- `seconds` leaves out time the app spent in the background with the prompt
  still up, and is capped at 600.

## Permissions

- Only statuses are read, never what a permission protects.
- The first run stores what it finds and records nothing.
- iOS: compare each time the app becomes active, and once more half a second
  later, off the main thread. From "not asked yet" to an answer is `prompt`.
  From one answer to another is `settings`. `restricted` is not an answer.
- Classes are looked up by name, and only when their framework is already
  loaded, so no framework is linked and no purpose text is needed.
- Android: compare on resume, for the permissions in the merged manifest. Not
  granted to granted is `allowed`. A change of
  `shouldShowRequestPermissionRationale` while it is not granted is `denied`.
  Granted to not granted is not recorded: a one time permission that ran out
  and an automatic reset look the same as a change of mind. Neither is "Ask
  every time" in Settings. `where` is `settings` when the app was stopped in
  between, else `prompt`.
- Android 12.0 (API 31) records no answers. Asking for the rationale leaks the
  activity there.
- Some photos only is `limited` in an app that declares
  `READ_MEDIA_VISUAL_USER_SELECTED`. Without it Android says "granted", and it
  is `allowed`.

## Notifications

An open is a tap on a notification, or on one of its buttons that brings the app
to the front. Swiping one away is not an open.

- **Swift.** The method that hears of a tap belongs to the app's notification
  delegate, so it is wrapped there: `userNotificationCenter(_:didReceive:)`, on
  the class that defines it, once per class. The delegate is looked up when the
  app has finished launching and each time it becomes active, because an app may
  set another one. It is never set or replaced, and no method is added to a class
  that has none: iOS asks a delegate what it can do. The response and the
  completion handler pass through untouched.
- An app without a notification delegate, or with one that does not have the
  method, records nothing here. iOS tells nobody else about a tap.
- `configure()` has to run while the app launches, or the tap that started it is
  missed. It is `cold` when the app had not been active yet in this process.
- A button counts when the app is in the foreground within 5 seconds. One and
  the same response counts once, also when a subclass passes it to its parent.
- **React Native.** Read from `expo-notifications`, whichever version: the last
  response, at the start, whenever the app becomes active, once more a second
  later, and when the app is left, because nothing else tells of a banner that was
  tapped while the app was in use. The SDK adds no listener and clears nothing. In
  older versions the first listener gets the tap that started the app, and the
  app's own would miss it. Each response counts once per install: short numbers of
  the last 20 opens are kept for that. One without an ID is ignored. A button
  counts only when a category the app registered says that it opens the app. Other
  libraries need `notificationOpened()` in the app's own handler. Firebase's
  `getInitialNotification` is never called, because it answers only once. A
  library that has not answered after 2 seconds is asked again the next time.
- **React Native on Android** also has the native module tell of a push that
  Firebase shows by itself. The library and the module know it by the same ID, so
  it counts once. Before version 0.28.2 the library gives such a push no ID, and
  then only the module tells of it.
- **Android.** A push that Firebase shows by itself opens the app with
  `google.message_id` in the intent. That key is not part of Android: it is from
  Firebase's open source code. One ID counts once per process, because an app may
  hand the extras on to its next activity. A push for an activity that is there
  already is seen like a link, through AndroidX, and elsewhere needs
  `notificationOpened(remote = true)` in `onNewIntent`. One the app builds itself
  looks like any other start, so it needs `notificationOpened()`. `configure()`
  has to run in `Application.onCreate()`, or the push that started the app is
  missed.
- Nothing of the notification is read: no text, no data, no category.

## Links

Opens from outside: a universal link or App Link, or a link with the app's own
scheme, for example from a mail, a website, a QR code or another app.

- **Swift.** Cold: the options a scene is created with, by wrapping the public
  initializer of `UIScene`. Warm: `scene(_:openURLContexts:)` and
  `scene(_:continue:)` on the class of the scene's delegate, which SwiftUI apps
  have too. `configure()` has to run before the first scene is created: in the
  `init` of the `App`, or in `didFinishLaunchingWithOptions`. An app without the
  scene life cycle is left out.
- **React Native.** On iOS `Linking.getInitialURL()` once per process, and the
  `url` event. On Android the native module, with the code of the Kotlin SDK: the
  intent of the activity that is there, once per process, on Android 15 and later
  the link the system remembers for this start, and the later intents. Without the
  native module `Linking` does it there too, but only while the app is in front:
  up to React Native 0.76 one call can wait for an activity, and the app's own
  would be refused.
- **React Native on Android** starts after the activity, so two things escape it.
  When the system had ended the app and kept it among the recent ones, what opens
  it goes to `onNewIntent` before anybody listens, and `getIntent()` still has the
  old one. A link up to Android 14 and a push that Firebase shows by itself are
  missed there, unless the activity calls `setIntent(intent)` for an intent that
  comes before its first `onResume()`, or `expo-notifications` knows the push. And
  the intent of the activity can be from a time nobody kept short numbers of:
  before an update to 0.12.0, or while the group was off. In the first launch
  after that neither a link nor a push from it counts as a cold open.
- **Android.** The `VIEW` intent an activity is created with, unless it comes
  from the list of recent apps or a saved state, and the later ones through
  AndroidX's `addOnNewIntentListener`, where the activity has it. `configure()`
  has to run in `Application.onCreate()`, or the link that started the app is
  missed.

What does not count:

- A link that arrives while the app is already in use. A warm link counts only
  when it brings the app to the front: the app is not active when it arrives (on
  Android and in React Native: not on screen), or has been for at most 2 seconds.
  That leaves out links the app opens to itself.
- The way back from a sign-in. It is known by the scheme (`fb` and digits,
  `com.googleusercontent.apps.`, `msauth.`, `db-`) or by the names of its
  parameters: `code` or `error` together with `state`, `access_token`,
  `id_token`, `oauth_token`, `oauth_verifier` or `SAMLResponse`.
- The way back from a page the app itself opened less than 10 minutes ago: a
  checkout in the browser, for example. Not on Android, and in React Native only
  where the `leaving` group and method wrapping are on.
- The link of a notification that was just opened, within 5 seconds, or when both
  started the app.
- The addresses of Expo's development tools: the schemes `exp`, `exps` and
  `exp+...`, and the host `expo-development-client`.
- On Android a `content:` or `file:` address, and an intent from the app itself,
  which is how a tap on its own notification or widget looks. Also a link that
  goes to an activity of a library, because payment and sign-in libraries bring
  their own for the way back, and an activity the system opens again by itself,
  for example after an update of an app that was in front.
- On Android a later link of which nobody can tell where it comes from. While an
  activity still has the intent of a web page, the system answers with that page
  when it is asked about a new one. A link from another web page counts, and one
  from a mail is missed then.
- On iPhone and iPad a tap on the app's own widget, where the system says that it
  was one: the widget has no link, or one that starts with https. A link with the
  app's own scheme in a widget looks like any other and counts as `app`. In React
  Native nothing says how a link came, so there every link in a widget counts on
  iOS. With `utm_source=widget` in it those can be told apart.

What is sent is the kind, the domain of a `web` link and the two campaign tags.
On Android the domain is left out below Android 12 and when it is not one the app
declares as its own. For `*.acme.com` it is `acme.com`, because what stands before
it can name a customer. iOS does not tell an app which domains are its own, so
there the domain is sent as it stands in the link, also `customer.acme.com`. An
app that opens every web address, such as a browser, sends only `cold` and `kind`
of a `web` link: the rest would tell where people go. React Native cannot tell
without the native code of 0.12.0, so until such an app has it, it leaves the
group out.
Nothing else of a link leaves the device, except for the app's own short links.

### Own short links

RevenueHog counts a short link such as `https://go.example.com/spring` when a
browser asks its server where to go. Where the app is installed, iOS opens the
app right away and nobody asks. So the SDK tells the server about that tap
(0.13.0 and later):

- Only after `rh_opened_from_link` was recorded for it. What does not count above
  does not count here either, and nothing does while the group is off.
- Only for a `web` link with one part behind the domain, 1 to 64 letters, digits,
  hyphens or underscores. That is how a short link looks.
- Only when the server has named its domain as one of the app's link domains. The
  SDK asks for them (`GET /links`) when the first link of that kind opens the app,
  then at most once a day, and does not say which link it was. Without an answer
  the last list counts. Without a list nothing is sent.
- What is sent (`POST /links/open`) is the domain, the one part, the time, the
  click ID that RevenueHog's own page put into the link, and what tells a test
  from the real thing: `environment`, `installSource` and `deviceModel`. No user
  ID.
- It waits in the offline queue like any other request, and has an ID so that it
  counts once. Switching automatic events off throws it away. A full queue gives
  it up as early as an event.
- The event stays as it is above, without that part of the link.
- The server leaves the tap out when a browser has asked it about the same one:
  the same click ID, or the same network and kind of device within two minutes.

On Android the browser opens such a link, so the tap is counted there. The app
only gets it when the person has allowed the domain for it in Android's settings.
Then it is reported as on iOS.

## Sign-ins

On iPhone and iPad two system sheets are watched:

- `ASWebAuthenticationSession`: both public initializers, for the completion
  handler, and `start()`, for the time. Google's, Facebook's and most other
  sign-in SDKs use it. The provider comes from the host of the address it opens:
  `accounts.google.com`, `appleid.apple.com`, `facebook.com`,
  `login.microsoftonline.com`, `login.live.com`, `github.com`, `x.com`,
  `twitter.com` and `discord.com`, with what comes before a dot. Any other host is
  `other`, and is not sent: on some networks it would name the server a person is
  on. An address signs people out, and does not count, when its path ends in
  `logout`, `signout`, `logoff`, `signoff`, `endsession` or `session/end`, with or
  without hyphens and underscores. Nothing else says what such a sheet is for, so
  one for a payment counts too, like the one Stripe's SDK opens for some banks.
- `ASAuthorizationController`: `performRequests()` and
  `performRequests(options:)`, then the two methods of its delegate, on the class
  that defines them. Only for Sign in with Apple and for passkeys, not for saved
  passwords and not for making a new passkey. A request that only appears when a
  credential is at hand, one that asks for a saved password as well, and the one
  behind AutoFill count when they succeed. A cancel of those can mean that nothing
  was there. One from AutoFill has no `seconds`, because nobody knows when the
  person began.

`cancelled` is the system's own error for it. Every other error is `failed`. The
class is looked up by name, and only when the framework is loaded, so an app
without a sign-in does not link it. A sign-in in a web view, in
`SFSafariViewController`, in another app or on Android is not seen and needs
`signInFinished`.

Neither the name, the mail address, a token nor the address is ever read.

## Leaving the app

On iPhone and iPad, from the wrapped method that opens links, and from
`SKStoreProductViewController`:

- `rh_settings_opened`: the app's page in Settings, or its notification settings.
- `rh_app_store_page_opened`: any App Store link that is neither "write a review"
  nor "manage subscriptions", and Apple's store sheet inside the app. Ad networks
  use that sheet too, so in an app with ads this counts those taps.
- `rh_outside_link_opened`: everything else, except the app's own schemes.

A link counts when the app stops being active within 3 seconds after it was
opened, and of several in that time only the last one: many apps try another app
first and the website when that fails. The two events of the first version, the
review page and the subscriptions page, count as before.

The question "Open in …?" that iOS asks for another app's scheme takes the app out
of the front too, so it counts, whatever the answer. A page inside the app is not a
way out: `SFSafariViewController` and web views are not seen. Neither is a link
that is opened with the method of a scene, `UIScene.open(_:options:completionHandler:)`.
SwiftUI's `Link` and `openURL` are.

## Widgets

- iPhone and iPad: `WidgetCenter.getCurrentConfigurations`, only in an app that
  ships a widget extension. Android: the widgets of the app's own providers.
- Asked at the start of a session, and after a minute in one, off the main
  thread. A failed answer changes nothing.
- The first drop to 0 is not believed. It counts when the next look says 0 too.
- iOS does not say what an extension offers, so an app whose extension has only
  Live Activities reports 0.

## Reinstalls

iPhone and iPad only. Deleting an app keeps its Keychain and takes everything
else. The SDK leaves an item of its own in the Keychain, named after the bundle
ID and tied to this device, and a mark in its own storage and in Application
Support. At a launch with the item but neither of the marks, the app was deleted
and is back.

- Looked at once per launch, only while the app is on screen and the Keychain can
  be read. Any error means that nothing is known, and nothing is recorded.
- The first launch with 0.12.0 leaves the marks and records nothing. So only
  someone who had this version before is seen coming back.
- Nothing is read that another app could have written, also when apps of one team
  share a Keychain group.
- Not in an App Clip, which the system deletes by itself.
- `setAutomaticEventsEnabled(false)` leaves the marks alone. They hold no data
  about the person.

## Screens

Off until the app asks for them.

- `screen(name)` says which screen is showing. The same name twice in a row is one
  view, unless a new session began in between.
- UIKit does it by itself, by wrapping `viewDidAppear(_:)`: only for classes from
  the app's own bundle, only for whole screens (not for a view controller inside
  another one, except in a navigation, tab or split controller, or in a page
  controller that is a whole screen itself), and never for those containers. A
  controller of the app's own that only holds a navigation, tab or split
  controller is a frame and does not count either. The name is the class name.
  When the app also calls `screen(name)`, up to a second before or half a second
  after, that name wins: the class is only known when the screen is all there.
- "The app's own bundle" is taken literally. A library that is linked statically
  looks like the app, and a framework does not, also when it is the app's own.
  Screens in such a framework use `screen(name)`.
- Android does the same with activities. A name the app gives an activity, up to
  half a second after its first frame, stays with it, also when the person comes
  back to it. An app with a single activity uses `screen(name)`.
- A new session begins with a view of the screen that is showing. When the app
  goes to the background, that screen gets an exit. Coming back within 30 seconds
  takes the exit back, because the session goes on.
- Names are the app's own. They have to be fixed words: never a title a person
  typed, a name or an ID.

## Launch time

Off until the app asks for it. Measured from the start of the process to the
moment the app is first active, on React Native to the first call of
`configure()` in the process, which is after the JavaScript was loaded.

- Only when the process was started to show the app, not for a push, a background
  task or a widget. Android 15 and later tell what a process was started for.
  Before that it is only known when `configure()` runs in
  `Application.onCreate()`, so not in React Native.
- Launches over 20 seconds are left out. iOS starts some processes ahead of time,
  and those would look like very slow ones.

## Stability

Off until the app asks for it. It tells that something went wrong and in which
version, not where in the code: it does not replace a crash reporter.

- iPhone and iPad: MetricKit, which works beside any crash reporter. A crash or a
  hang arrives with the next launch, out of memory once a day.
- Android 11 and later: `getHistoricalProcessExitReasons`, for the app's main
  process. A crash in Kotlin, Java or native code is `rh_app_crashed`, "App not
  responding" is `rh_app_hung`, and being ended for memory while it was visible
  is `rh_app_out_of_memory`. The first look only remembers where it is. One end
  counts per process, and none that is older than 7 days. A crash or a hang in the
  background counts too. A fault in native code that the app survived does not:
  Android 14 and later look for those in a few launches. Android does not say how
  long a hang took.
- The event has the time it happened, when the system tells it. Apple only tells
  the period of a report, so there it is the end of that. The user is the one who
  is known now, and `version` is left out when a report covers more than one.
- No stack trace, no message and no device log is read.

## Copies

Off until the app asks for them. That something was copied inside the app, from
the notification the system posts to the app itself. The clipboard is never read,
so iOS shows no paste banner. Two notices within a second are one copy. On iPhone
and iPad the first second after the app became active does not count, because iOS
then also reports what was copied elsewhere.

## Rules for the code

1. Public API only. No private class, method, notification or key, and no such
   name as text in the binary.
2. Use a public notification or observer when there is one. Wrap a method only
   when there is none.
3. Only methods from Apple's public headers are wrapped, each once per process on
   the narrowest class, and only when the group that needs it is on:
   - `+[SKStoreReviewController requestReviewInScene:]`
   - `-[UIApplication openURL:options:completionHandler:]`
   - `-[UIActivityViewController viewDidAppear:]`
   - `-[UIScene initWithSession:connectionOptions:]`
   - `-[SKStoreProductViewController viewDidAppear:]`
   - both initializers of `ASWebAuthenticationSession`, and `start`
   - `performRequests` and `performRequestsWithOptions:` of
     `ASAuthorizationController`
   - `-[UIViewController viewDidAppear:]`, only with `screens`
   - on the class of the app's own delegate, when it has them: the one method of
     the notification delegate, the two of the scene delegate and the two of the
     authorization controller's delegate that are named above

   The original is always called with the same arguments on the same thread, and
   its result is returned. It runs first, except where the arguments are gone
   afterwards. A block or an object that is only passed on is not retained,
   copied or converted on the way.
4. Never replace a delegate, and never keep a payment from the app. The SDK
   never joins StoreKit 1's payment queue: with a second observer in it, a
   purchase that arrives while the app's own observer is away for a moment is
   lost to the app. It only reads the queue, and only while the app has an
   observer. A restore does not show there, so it needs its one line.
5. Never read content: what is shared, the clipboard, notification text, typed
   text or full links. A link the app opens is only compared with the store's own
   addresses and the app's `ownPages`. Of a link that opens the app only the
   parts named under "Links" are kept, and only one of the app's own short links
   is sent.
6. The name of another company's extension is never sent: it would show which
   apps are installed.
7. Our own work happens afterwards and off the main thread. What stays on it is
   too short to move: the preparation inside `configure()` (a fifth of a
   millisecond), a look at a window that just appeared and at the payment queue
   (a third of a millisecond the first time, then a few microseconds), one at the
   app's delegates, and with `screens` a few microseconds per view controller.
8. Nothing throws, and nothing changes what the app sees.
9. Limits: at most 50 of one name per install and UTC day. The same
   `rh_manage_subscription_opened`, `rh_review_page_opened`,
   `rh_settings_opened`, `rh_app_store_page_opened`, `rh_notification_opened` or
   `rh_opened_from_link` within 5 seconds counts once.
10. A name on the server's list, or a group that is off, at launch means that its
    method is not wrapped at all, and on Android that nobody watches for it. A
    hook that misbehaves can be stopped for everyone without an app update, from
    their next launch on. On Android what has to see the first activity begins
    with `configure()`, before the list is read, and stops a moment later.

## Privacy

Every event here is Product Interaction in Apple's App Privacy answers and App
interactions in Google's Data safety form, linked to the user, for analytics,
with no tracking. An app that uses `track` declares that already.

Two groups that are off by default are something else. An app that asks for them
adds this to its answers and to its own privacy manifest:

| Group | Apple | Google |
|---|---|---|
| `stability` | Crash Data | Crash logs |
| `launchTime` | Performance Data | Diagnostics |

The manifests of the Swift package and of the React Native pod leave both out,
because most apps never switch them on.

An app for children has to switch automatic events off:
`enableAutomaticEvents: false`.

An app that needs consent for analytics leaves that option alone and says at
every launch, before `configure()`, how things stand:
`setAutomaticEventsEnabled(hasAgreed)`. It says so again when the person
decides.
