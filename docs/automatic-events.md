# Automatic events

From 0.11.0 on the SDKs record a short list of things by themselves: whether
the rating prompt really appeared, who opened the purchase sheet and backed
out, how people answered permission questions, how often and how long they use
the app. This page is the contract for all three SDKs and the server. The wire
format is in [api-contract.md](api-contract.md).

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

Play Billing's response codes: 12 is `network`, 3 `not_allowed`, 4
`product_unavailable`, 7 `already_owned`, 5 and 8 `app_setup`, -3, -2, -1, 2 and
6 `store_problem`, and any other `unknown`.

A StoreKit 1 purchase that fails before Apple's sheet comes up is not seen,
because it never reaches the payment queue.

They are recorded on iPhone, iPad and Android only. Nothing is recorded on
macOS, tvOS, watchOS or visionOS, in Mac Catalyst, in an iPhone app running on
a Mac, in an app extension, or while the SDK is off (tests and previews).

## Switches

The same names in all three SDKs:

```swift
Options(enableAutomaticEvents: false)                  // nothing automatic
Options(automaticEvents: [.reviewPrompt, .sessions])   // only these groups
Options(enableMethodWrapping: false)                   // keeps what needs no wrapping
RevenueHog.setAutomaticEventsEnabled(false)            // at run time, remembered
```

- Everything on this page is on by default. The default set has a name
  (`AutomaticEvent.standard`), so a later group can be added switched off.
- `enableMethodWrapping` exists in Swift and React Native. Android has nothing
  to wrap.
- `setAutomaticEventsEnabled(false)` is kept across launches until it is called
  with `true`. It also throws away what was recorded and not sent yet: this is
  what an app calls when a person withdraws their consent. It works before
  `configure()` too, and then nothing is recorded in between.
- `enableAutomaticEvents: false` means never. The switch at run time cannot
  bring back what the options leave out.
- The server can switch events off too, for one SDK version or for one app. It
  sends `automaticOff` with the answers to `/open` and `/events`: a list of
  event names, `rh_session` for the daily totals, or `*` for everything. The
  SDK remembers the last list it was sent, and throws away what is waiting
  under a name on it. An answer without the field changes nothing, and an empty
  list switches everything back on.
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
```

Kotlin:

```kotlin
RevenueHog.reviewPromptRequested()                                // right before launchReviewFlow
RevenueHog.purchaseStarted("pro_yearly")                          // right before launchBillingFlow
RevenueHog.purchaseCancelled("pro_yearly")                        // only without billingListener
RevenueHog.purchaseFailed("pro_yearly", responseCode)             // only without billingListener
RevenueHog.restoreFinished(true)
RevenueHog.manageSubscriptionOpened()
```

React Native has the same functions as Kotlin, with camelCase arguments.
`reviewPromptRequested()` does nothing on iOS, where the prompt is seen without
it, so the call can stay in shared code.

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
  purchase sheet or a permission question "background".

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

## Rules for the code

1. Public API only. No private class, method, notification or key, and no such
   name as text in the binary.
2. Use a public notification or observer when there is one. Wrap a method only
   when there is none.
3. Only three methods are wrapped, all from Apple's public headers, each once
   per process on the narrowest class:
   `+[SKStoreReviewController requestReviewInScene:]`,
   `-[UIApplication openURL:options:completionHandler:]` and
   `-[UIActivityViewController viewDidAppear:]`. The original is always called,
   first, with the same arguments, on the same thread.
4. Never replace a delegate, and never keep a payment from the app. The SDK
   never joins StoreKit 1's payment queue: with a second observer in it, a
   purchase that arrives while the app's own observer is away for a moment is
   lost to the app. It only reads the queue, and only while the app has an
   observer. A restore does not show there, so it needs its one line.
5. Never read content: what is shared, the clipboard, notification text, typed
   text or full links. A link is only compared with the store's own addresses.
6. The name of another company's extension is never sent: it would show which
   apps are installed.
7. Our own work happens afterwards and off the main thread. Two looks are too
   short to move: at a window that just appeared, and at the payment queue. The
   first takes a third of a millisecond, each later one a few microseconds.
8. Nothing throws, and nothing changes what the app sees.
9. Limits: at most 50 of one name per install and UTC day. The same
   `rh_manage_subscription_opened` or `rh_review_page_opened` within 5 seconds
   counts once.

## Privacy

Every event here is Product Interaction in Apple's App Privacy answers and App
interactions in Google's Data safety form, linked to the user, for analytics,
with no tracking. An app that uses `track` declares that already.

An app for children has to switch automatic events off:
`enableAutomaticEvents: false`.

An app that needs consent for analytics leaves that option alone and says at
every launch, before `configure()`, how things stand:
`setAutomaticEventsEnabled(hasAgreed)`. It says so again when the person
decides.
