# Changelog

All three SDKs (Swift package tag, `com.revenuehog:revenuehog-android`,
`@revenuehog/react-native`) share one version number.

## 0.16.0 (2027-01-02)

### Added
- Swift: messages. People write to your team from inside the app and read the
  answers there. `RevenueHog.presentMessages()` shows the screen, `MessagesView` puts
  it into your own navigation, and `.revenueHogUnreadBadge()` shows the number of
  unread messages on a button. The screen is for iOS and macOS, in 17 languages. For
  one of your own, on every platform, there are `messageThreads`, `messages(in:)`,
  `sendMessage`, `markSeen` and `unreadMessages`. Needs a server with
  `POST /messages`.
- Android: the same. `RevenueHog.presentMessages(context)` shows the screen,
  `MessagesView` puts it into a layout, and `View.revenueHogUnreadBadge()` shows the
  number. `messageThreads`, `messages`, `sendMessage`, `markSeen` and
  `unreadMessages` are there for a screen of your own, with callbacks on the main
  thread.
- React Native: the same. `RevenueHog.presentMessages()` shows the screen once
  `<MessagesHost />` is mounted, `<MessagesView />` puts it into your own navigation,
  and `useUnreadMessages()` gives the number. `messageThreads`, `messages`,
  `sendMessage`, `markSeen` and `onUnreadMessages` are there for a screen of your own.
  Needs a new native build.
- React Native: the device model also comes from `expo-device`, for apps without
  `react-native-device-info`.

### Changed
- All SDKs: your team can answer what was sent with `sendFeedback`. The person reads the
  answer on the messages screen.

### Fixed
- All SDKs: feedback whose delivery was not confirmed is no longer stored twice when it
  is sent again.

## 0.15.0 (2027-01-01)

### Added
- All SDKs: `startWithoutTracking`, for somebody who must not be tracked, such as a
  child or a person who said no. Call it instead of `configure`. The SDK makes no
  install ID and no user, records nothing and attests nothing. Once per install it
  sends the bundle ID and the platform, so that the dashboard can say how many
  installs are not tracked, and nothing says why. If the SDK was running, it stops,
  throws away what it had not sent and erases its IDs from the device. Needs a
  server with `POST /untracked`; until yours has it, the SDK asks again at each
  launch.

## 0.14.0 (2026-12-26)

A purchase finds the Apple Ads install it came from, also in an app that needs
`appAccountToken` for an ID of its own.

### Added
- All SDKs: `identify`, the daily open and every purchase say which install they
  come from. RevenueHog matches purchases to ads by it. Until now that took the
  install ID as the `appAccountToken` of each purchase. An app that passes it
  there should go on doing so: the purchase is linked at once then, before the app
  has reported anything. It is the ID that already goes along with paywall requests
  and the Apple Ads token, so your privacy answers stay the same.

### Changed
- Swift: `RevenueHog.purchase` reports a finished purchase as well, as soon as
  StoreKit returns it. A consumable that your app buys in another way and finishes
  at once takes `RevenueHog.attributePurchase`, because StoreKit does not list it
  afterwards.
- Swift: consumables that your app has not finished yet are reported too.
- Swift: `installId` and `appAccountToken` are also `nil` while the Keychain can't
  be read, which is so until somebody unlocks a device that was restarted.

### Fixed
- Swift: a purchase that your app makes with `product.purchase()` was only reported
  when the app started the next time. Now the SDK looks for it when the app becomes
  active, which it does after Apple's purchase sheet, again 3 and 10 seconds later,
  and when the app goes to the background. There is nothing to change in your code.
- Swift: an app that the system starts before anybody has unlocked the restarted
  device can't read what the SDK stored. Purchases went to a user who does not
  exist, and paywall requests and the Apple Ads token named an install that does not
  exist. The SDK now waits until it can read again, after the unlock or at the next
  launch. Without a Keychain for any other reason, reports go out without an install
  ID, and the Apple Ads token waits for the next launch.
- Swift: on a Mac, macOS could ask for the password of the login Keychain when
  another app with the SDK, or another build of the same app, had stored something
  there. The SDK no longer uses that Keychain. A Mac app gets a new install ID with
  this update, once. The user ID stays.
- Swift: a login without a connection dropped the reports of some purchases when
  there were more than 100.
- React Native: two calls at the very first launch could each make an install ID.
  Now there is one.

## 0.13.0 (2026-12-25)

An app that gives guests an ID of its own, before they sign in, no longer counts
them twice. What makes two IDs one person is under "Logins" in
[docs/api-contract.md](docs/api-contract.md).

### Added
- All SDKs: `isGuest` in `identify`, for an ID that somebody has before they sign
  in: `identify(userId:isGuest:)`, `identify(userId, isGuest)` and, in React
  Native, `identify(userId, { isGuest })`. The guest and the account after it stay
  one user, with everything the guest did.
- All SDKs: guests are recognized without it when they have an anonymous account
  of Firebase Authentication (React Native: with `@react-native-firebase/auth`) or
  an ID that RevenueCat or Superwall made up.
- All SDKs: `userHash` in `identify`, for apps that have identity verification
  switched on. It is what your server signed the user ID with. Without it such an
  app could not report who its Android users are, because RevenueHog does not
  verify Android installs.
- All SDKs: taps on your own short links that open the app without a browser. iOS
  does that where the app is installed, and RevenueHog never heard of them. The SDK
  reports such a tap when the link is on one of your link domains, without a user
  ID. Of any other link it still sends nothing but the domain and the campaign
  tags. The group `links` switches it on and off.

### Changed
- All SDKs: a second user ID within ten seconds of the first is taken for the same
  person. Some apps pass the ID of a library first and their own right after it.
- All SDKs: another user ID later, without `reset()` in between, starts over with a
  new anonymous ID, and a warning in the console says how to keep one person one
  user. A guest after a user with an account starts over as well.
- All SDKs: `identify` ignores a text that stands for no ID, such as `null`,
  `undefined`, `0` or `anonymous`, with a warning. Everybody without an ID became
  one and the same user that way.
- React Native: the native module has a new method. Without a new native build the
  guests of Firebase are not recognized.

### Fixed
- All SDKs: when the app ended in the middle of a login, the server never heard
  that the anonymous user and the account were one person, so they counted as two.
  The SDK now writes a login down before it changes the user, and the next launch
  finishes it.
- All SDKs: when the app ended in the middle of a `reset()`, the purchases of
  whoever signed out could go to the next user.
- All SDKs: a login no longer gets lost when more than 100 requests wait for a
  network, and a purchase from before a login no longer arrives ahead of it.
- All SDKs: when the app ended in the moment it reported a purchase, the purchase
  got lost, because it was already marked as reported. The same went for purchases
  that a login was about to pass on to the next user.
- All SDKs: a user property that was set without a network could replace a newer
  one. Requests now go out in the order of the calls.
- React Native: when storage takes nothing any more, such as on a full disk, the
  user is remembered until the app ends. Every request came from a new user then.

## 0.12.0 (2026-12-25)

### Added
- All SDKs: more automatic events, on by default: opens from a notification and
  from a link (with the site and the campaign tags), sign-ins that finished, were
  cancelled or failed, and how many of the app's widgets are in use. On iPhone and
  iPad also the ways out of the app (Settings, the App Store, other sites) and
  people who deleted the app and came back.
- All SDKs: four groups that stay off until an app asks for them: `screens`,
  `launchTime`, `stability` (crashes, hangs, out of memory) and `copies`.
- All SDKs: `screen(name)`, `signInFinished` and `notificationOpened` for what no
  SDK can see by itself.
- Swift and Android: `openedFromLink`, for an app that switched method wrapping
  off and for an activity without AndroidX.
- Swift and React Native: `ownPages` in the options, to tell the app's own pages
  apart, for example the terms.
- React Native: the package ships an Apple privacy manifest, like the Swift one.

### Changed
- React Native: opens from notifications are read from `expo-notifications`, now
  an optional peer dependency. The SDK only asks it for the last tap: it adds no
  listener and clears nothing. On Android its own code also sees the pushes that
  Firebase shows by itself. Other libraries need one line,
  `notificationOpened({ remote: true })`.
- React Native: the native module has new methods. Without a new native build,
  notifications, links, screens and what the app reports itself are recorded, and
  the rest of the new events is not.
- Swift and Android: `AutomaticEvent.allCases` and `AutomaticEvent.values()` now
  include the four groups that stay off by default. An app that passes all of them
  switches those on with this update. To keep to the ones that are on by default,
  pass `.standard` or `AutomaticEvent.STANDARD`.

### Fixed
- Android: when only the home screen needed the app's process, for a widget that
  shows a list, the SDK reported an open of the app.
- Swift: a share could count twice when another SDK wraps the share sheet's
  handler too.
- iOS, Swift and React Native: a screenshot counted twice when the system told of
  it twice, as an iPhone with iOS 27.2.1 did.
- React Native: events from a TestFlight build counted as events of the App Store
  version for somebody who logged in on a day whose open was sent already.
- All SDKs: after `setAutomaticEventsEnabled(false)` a request that was waiting
  for its next attempt still went out with automatic events in it.
- All SDKs: events were lost when the offline queue was full or could not be
  written. They wait in front of it now, the newest 1,000.
- Swift and React Native: after a second `configure()` the client before it could
  undo changes to the offline queue. In React Native events went missing that way
  too.
- React Native: storage that could not be read, such as a secure store while the
  phone is locked, counted as empty. The SDK then made a new App Attest key and
  could write over the offline queue, waiting events and the list of reported
  purchases. An adapter's `getItem` has to reject what it cannot read.
- React Native: a visit that began while storage did not answer was not counted.
  It is now, as soon as storage does.

## 0.11.0 (2026-12-24)

Never tagged by itself: 0.12.0 is the first release that contains these changes.

### Added
- All SDKs: automatic events. The SDK records a short list of things by itself:
  sessions, whether the rating prompt really appeared, answers to permission
  questions, purchases that were cancelled or failed (and why), and on iOS the
  subscriptions page, shares and screenshots. On by default, public API only,
  and never any content. What is recorded and where it comes from is in
  [docs/automatic-events.md](docs/automatic-events.md).
- All SDKs: switches for them. `enableAutomaticEvents` and `automaticEvents` in
  the options, `setAutomaticEventsEnabled(...)` at run time (remembered, for a
  consent question), and `enableMethodWrapping` in Swift and React Native. The
  dashboard has a switch for each group too.
- All SDKs: one line helpers for what no SDK can see: `purchaseStarted`,
  `purchaseCancelled`, `purchaseFailed`, `restoreFinished` and
  `manageSubscriptionOpened`, on Android and React Native also
  `reviewPromptRequested`. Swift adds `RevenueHog.purchase(product)` and
  `RevenueHog.restorePurchases()`, which stand in for StoreKit 2's own calls.
- React Native: purchases made with `expo-iap` are attributed automatically,
  like those made with `react-native-iap`.

### Changed
- All SDKs: what is waiting goes out when the app is left, not at the next
  launch.
- All SDKs: every event carries an ID, so a batch that is sent twice counts
  once.
- All SDKs: a login that waited offline goes out before the events that came
  after it.
- React Native: the native module has new methods. Without a new native build
  only sessions, purchases and what the app reports itself are recorded.

### Fixed
- Android: in a minified app, a listener wrapped in `billingListener` never got
  its callback, and nothing was attributed. The consumer rules keep Play
  Billing's names now.
- Android and React Native: when a storage write was lost, the same batch could
  be sent again and again.
- Swift: a flush could go on without an end when storage failed.
- React Native on iOS: the SDK's purchase listener could take an unfinished
  purchase away from the app (`react-native-iap` 12, 13 and from 16.5 on), and a
  second `configure()` removed the app's own listeners (14.0 to 14.7.15).
- React Native: attribution stopped after the app closed its store connection
  (`react-native-iap` 14.7.16 to 17.0.1).
- React Native on iOS: no App Store password question at launch with
  `react-native-iap` 12 and 13 on StoreKit 1.
- React Native on Android: the churn survey no longer opens for one-time
  purchases.
- React Native: no crash in Expo Go and on the web with `react-native-iap` 14 and
  later installed.
- Android and React Native: the machine Google Play opens every upload on is
  treated like an emulator, so it no longer counts as a user or takes part in an
  experiment.

## 0.10.0 (2026-12-14)

### Changed
- All SDKs: the SDK turns itself off when a test is running the app, so test
  runs no longer reach the dashboard. `configure()` logs one line
  (`Off for this launch: ...`) and sends nothing: no open ping, no events and
  no device enrollment. Every call is a no-op and `paywall` returns your
  fallback list. Nothing changes for an ordinary launch, a debug build
  included.
  - Swift: unit tests hosted in the app, UI tests (the system's UI
    automation setting, which XCUITest turns on for the length of a test
    session), Detox and Xcode previews.
  - Android: instrumented tests (Espresso, UI Automator, Compose tests,
    Detox), Robolectric, Firebase Test Lab (which runs the Play pre-launch
    report) and a monkey or test harness.
  - React Native: Jest and Vitest, plus everything above through a new
    synchronous native method, `automatedRun()`. It needs a native build
    from this version on and does nothing in Expo Go. `getInstallId()` keeps
    resolving the real ID while the SDK is off.
- The iOS UI automation check is compiled into debug and simulator builds
  only. App Store binaries never contain it.

### Added
- All SDKs: `enableInTests` (`Options.enableInTests` in Swift and Kotlin,
  `enableInTests` in the React Native config) turns the SDK back on in
  tests. One run can opt in without a code change:
  `REVENUEHOG_ENABLE_IN_TESTS=1` in an iOS launch environment, or the
  Android runner argument `revenuehogEnableInTests=true`.
- Swift and React Native: `REVENUEHOG_DISABLED=1` in the environment turns
  the SDK off for any launch.
- Android: an on-device test (`./gradlew connectedAndroidTest`) that checks
  the SDK sees an instrumented run from `Application.onCreate()`.

## 0.9.0 (2026-12-14)

### Added
- All SDKs: `RevenueHog.setUserProperties(...)` sends typed user properties
  to `POST /api/sdk/v1/properties` for dashboard splits. Values are strings,
  numbers, booleans or string lists, and `null` clears a key. Keys follow
  event-name rules and invalid ones are dropped on device with a warning.
  Same auth as events, retried and queued offline. Swift takes
  `[String: PropertyValue?]`, Android `Map<String, Any?>`, React Native
  `Record<string, PropertyValue | null>`.
- All SDKs: event and user property values can be a list of strings, so an
  `onboarding_step` `answer` can be a multi-select (the server keeps up to 10
  values). Swift adds `PropertyValue.strings([String])` (also from an array
  literal); Android sends any `List`, `Set` or `Array` as a JSON array of
  strings (previously stringified); React Native's `PropertyValue` adds
  `string[]`.

## 0.8.1 (2026-12-13)

### Changed
- All SDKs: the daily open ping is sent once more on a day the app version,
  build number or SDK version changes, so the dashboard shows an update the
  same day instead of the next. Still at most one ping per version per day.

## 0.8.0 (2026-12-12)

### Added
- All SDKs: every request carries `X-RevenueHog-SDK: <name>/<version>`
  (`swift/0.8.0`, `android/0.8.0`, `react-native/0.8.0`), so the dashboard
  can tell which SDK release an app runs. `RevenueHog.sdkVersion` exposes the
  version, and `scripts/check-versions.sh` keeps the three SDKs in step.
- All SDKs: the daily open ping adds device and app context for the
  dashboard's audience breakdowns. Each field is optional and left out when
  unknown, none is an identifier, and a slow read never holds the ping.
  - `buildNumber`: `CFBundleVersion` on iOS, `longVersionCode` on Android.
  - `timeZone`: the IANA time zone id.
  - `appLanguage`: the app's UI language. On Android, the per-app language
    on Android 13 and later, else the device's.
  - `pushPermission`: read without prompting. iOS reports `authorized`,
    `denied`, `notDetermined`, `provisional` or `ephemeral`; Android only
    `authorized` or `denied`.
  - `deviceClass`: `phone`, `tablet`, `mac`, `tv`, `vision` or `watch` on
    Apple platforms (an iPhone or iPad app on a Mac reports `mac`);
    `phone`, `tablet`, `foldable`, `desktop` (ChromeOS), `tv` or `watch` on
    Android.
  - `installSource`: `app_store`, `testflight` or `xcode` on iOS, from the
    StoreKit environment; the installer package (`com.android.vending`) or
    `sideload` on Android.
  - `storefront`: the App Store country. iOS only: the Play country needs
    the Play Billing library, which the Android SDKs do not depend on.
  - `framework`: React Native only, `react-native/0.79.2` plus
    `expo/54.0.0` on Expo.
- React Native: the native module gains `getDeviceContext`. Run `pod install`
  (or `expo prebuild`) after updating. Without it, as in Expo Go, the ping
  sends the time zone, the framework versions and, when `expo-application` or
  `react-native-device-info` is installed, the build number.
- Swift: the privacy manifest declares the open ping's device and app
  context as other data types, linked to the user, for analytics, not used
  for tracking.

## 0.7.0 (2026-12-11)

### Added
- Android and React Native: each install now verifies itself once and sends
  a device token with every request, as the Swift SDK already did. Android
  uses Google Play Integrity; React Native uses App Attest on iOS and Play
  Integrity on Android through a small native module. Verified data is no
  longer labeled unverified in the dashboard, and feedback from a verified
  install reaches the inbox and sends notifications. Simulators, emulators,
  debug builds and Expo Go still run unverified.
- Android: only the build Google Play distributes verifies, on a genuine
  device, and the app has to be connected to RevenueHog as a Google Play
  app. Debug and sideloaded builds stay unverified.

### Changed
- Android: the SDK now depends on `com.google.android.play:integrity`. An
  app may exclude it and run unverified.
- React Native: the package now contains native code. Run `pod install`
  (or `expo prebuild`) after updating, and add the App Attest capability to
  the iOS target. It still works in Expo Go, without verification.
- React Native: needs React Native 0.74 or later (was 0.64), and
  `minSdkVersion` 23 on Android.
- All SDKs: unverified feedback is held on the server. It is stored but
  stays out of the inbox and sends no notifications unless the app is set
  to accept it. Feedback from a verified install is unaffected.

### Fixed
- All SDKs: an app that stays in the foreground across UTC midnight now
  sends the new day's open ping a few minutes after midnight. The ping only
  went out when the app came to the foreground, so a session that spanned
  midnight (late afternoon in the Americas) counted on the first day only and
  daily active users ran low. Nothing is sent while the app is in the
  background.
- Swift: `identify(userId:)` waits for an open ping still in flight. Called
  right after `configure()`, it could reach the server first; the server then
  had no anonymous user to merge and created one from the late ping, so the
  person counted as two users.
- Android: `configure()` called while the app is already on screen (after a
  consent prompt, for example) sends the open ping at once. Since 0.6.1 it
  waited for the next activity resume, so that first session went uncounted.

## 0.6.1 (2026-12-11)

### Fixed
- All SDKs: the daily open ping counts only when the person brings the app
  to the foreground. A background launch (background refresh, a silent push
  such as CloudKit sync, a notification action handled in the background, an
  Android job or broadcast) used to send it from `configure()` and count the
  person as active that day without them opening the app. Swift sends it at
  launch only when the app is already active and otherwise waits for "did
  become active"; app extensions never send it. Android sends it on the first
  activity resume, so call `configure()` in `Application.onCreate`. React
  Native skips the launch ping when `AppState` is `background` and sends it on
  the first change to `active`. No API change.

## 0.6.0 (2026-12-10)

### Changed
- All SDKs: the daily open ping is also sent when the app returns to the
  foreground, not only from `configure()`. An app left in the background
  overnight is resumed, not relaunched, so its next day used to go
  uncounted and daily active users ran low. Still at most one request per
  device per UTC day. Swift listens for the platform's "did become active"
  notification, Android for activity resumes, React Native for `AppState`.
- All SDKs: the open ping carries `appVersion`, so active users can be split
  by app version.
- All SDKs: the open ping carries the store `environment` when it is known,
  so TestFlight, debug and simulator opens stay out of production user
  counts. Swift reads StoreKit's environment and waits up to one second for
  it on a cold start; Android declares `Sandbox` on debuggable builds; React
  Native uses `storeEnvironment` from `configure()`, else `Xcode` in
  `__DEV__`. Nothing is sent when it is not known.

Both fields were already sent on other calls (feedback, paywall fetches), so
the data the SDK collects is unchanged and the privacy manifest needs no
update.

### Fixed
- Swift: `configure()` followed at once by the app becoming active can no
  longer send the open ping twice.

## 0.5.4 (2026-12-07)

### Added
- Swift: the package ships a privacy manifest (`PrivacyInfo.xcprivacy`)
  declaring the data the SDK can collect, none of it used for tracking, and
  its `UserDefaults` use (reason `CA92.1`). Apps no longer declare these for
  the SDK in their own manifest, and Xcode's privacy report includes it.

### Fixed
- Swift: the churn survey's 90-day cap starts only when the survey appears.
  With no window to present on, or on macOS and watchOS where there is no
  survey UI, `presentChurnSurvey` and the automatic trigger used to cap the
  survey anyway.
- React Native: the Android churn survey check at `configure()` can no
  longer surface as an unhandled promise rejection, for example when the
  storage adapter throws.
- All SDKs: `paywall` and `paywallShown` now send `platform`. Without it the
  server only looked for App Store apps, so an Android app on Google Play
  always got the compiled-in fallback, and one sharing its package name with
  an iOS app was put into that app's experiments.
- All SDKs: `identify` sends events tracked before login first, and waits
  behind any queued requests that cannot be delivered yet. The server
  merges the anonymous user when identify lands, so events that arrived
  after it were stored on a new anonymous user nothing merged, splitting
  onboarding funnels at sign-up.
- Paywall QA previews and environments:
  - A paywall served through `forceVariant` is marked `isPreview`, and
    `paywallShown` sends nothing for it (previews used to beacon against
    the install's real assignment).
  - Swift waits up to a second for StoreKit's environment on a cold start
    before fetching, so a TestFlight install no longer gets stored as a
    Production assignment.
  - Kotlin declares `Sandbox` for debuggable builds, and React Native
    declares `Xcode` for `__DEV__` builds when `storeEnvironment` is unset,
    so `forceVariant` previews work there and dev traffic stays out of
    experiment results.
- React Native and Kotlin get the offline queue fixes Swift had:
  - A full queue drops a new event batch rather than an older request, and
    a request that needs room evicts the oldest event batch first, so a
    backlog of events never takes a purchase's place.
  - A queued attribution goes out under the user its transaction was last
    reported for, so one replayed after identify's re-attribution no longer
    hands the purchase back to the anonymous id.
  - The queue is read again after each delivery and only the delivered
    request is removed.
  - `sendFeedback` returns rejected rather than queued when the feedback
    could not be saved for later.
- Swift (on main since 0.5.3, now noted here): the same queue fixes, plus
  `flush()` no longer writes a stale copy of the queue over requests queued
  during a delivery, and a queued AdServices token is dropped once
  `enableAdServicesAttribution` is off.

## 0.5.3 (2026-11-12)

### Fixed
- React Native: automatic attribution now works with react-native-iap 14
  and 15. On iOS those versions carry the StoreKit 2 signed transaction in
  the unified `purchaseToken`, which the SDK now sends as `jws` (when it looks
  like a JWS) and no longer mistakes for the transaction id. The purchase's
  `platform`, platform-suffixed fields, then `Platform.OS` decide iOS versus
  Android; `jwsRepresentationIos` still wins on react-native-iap 13, and the
  unified `id` is a transaction id fallback. Android renewal state also reads
  the unified `isAutoRenewing` on purchases marked Android.
- React Native: `ChurnSurveyHost` and `ChurnSurveySheet` are typed to return
  a React element shape instead of `unknown`, so `<ChurnSurveyHost />`
  typechecks in an app without a cast (TS2786). React stays an optional peer.

### Added
- The install id is public, for StoreKit's `appAccountToken`:
  React Native `RevenueHog.getInstallId()`, Swift `await RevenueHog.installId`
  and `await RevenueHog.appAccountToken` (a `UUID`), Kotlin
  `RevenueHog.installId`. It is an uppercase UUID string on every platform.

## 0.5.2 (2026-11-12)

### Fixed
- Swift: automatic AdServices capture no longer re-sends the token for
  installs that reported it themselves before adopting the SDK. If any of the
  legacy `UserDefaults.standard` flags `revenuehog.adservices.reported`,
  `attribution.adservices.reported`, `adservices.attribution.reported` or
  `adservices.reported` is true, the SDK marks AdServices as sent and skips
  capture. Previously those installs created a duplicate attribution row
  under the SDK's new install id. The legacy keys are read only, never
  modified.

## 0.5.1 (2026-11-11)

### Fixed
- `reset()` no longer discards pending work on any SDK. It only rotates
  identity: queued feedback, AdServices and event requests, and buffered
  events, keep the `appUserId` they were recorded under and still deliver
  after logout. Previously `reset()` cleared the offline queue and the event
  buffer.
- AdServices (Swift automatic capture, React Native `sendAdServicesToken`):
  the once-per-install sent flag is now set only after the server answers
  (2xx, or a permanent rejection it will never accept), including when a
  queued request lands on a later flush. While a request is queued no
  duplicate is enqueued, and if the queue drops it the token is sent again
  on a later launch or call. Previously the flag was set as soon as the
  request was queued, so a dropped request was never retried.

## 0.5.0 (2026-11-11)

### Added
- Events on all three SDKs: `track(name, properties?)` records funnel
  milestones to `POST /api/sdk/v1/events`. Events are persisted, sent in
  batches of up to 50 (when 20 are waiting, about 10 seconds after the
  first, on `flush()` and on the next launch), and queued when offline.
  Names are validated on device (snake_case, max 48 characters, no `rh_`).
  Swift adds a `PropertyValue` type (string, int, double, bool literals).
- In-app feedback on all three SDKs: Swift `sendFeedback(kind:message:...)
  async -> FeedbackResult`, React Native `sendFeedback(input):
  Promise<FeedbackResult>`, Kotlin `sendFeedback(kind, message, ...,
  onResult)`. Kinds are bug, idea, question and praise; device context
  (OS version, model, locale, app version) is merged into `metadata`;
  offline feedback is queued and delivered later.
- Apple Ads attribution: the Swift SDK reads
  `AAAttribution.attributionToken()` once per install and sends it to
  `POST /api/sdk/v1/adservices` (`Options.enableAdServicesAttribution`,
  default `true`). React Native gains `sendAdServicesToken(token, options?)`
  for a token the app reads natively. Not applicable on Android.
- Swift: public `RevenueHog.flush() async`, and `attributePurchase` takes an
  optional `jws`, matching React Native.

### Changed
- `flush()` on all three SDKs also sends buffered events.
- Feedback and AdServices requests carry the app version (Swift
  `CFBundleShortVersionString`, Kotlin `versionName`, React Native via
  `expo-application` or `react-native-device-info`).

## 0.4.0

### Added
- React Native: optional built-in churn survey UI. Mount `<ChurnSurveyHost />`
  once and `presentChurnSurvey()` (and the Android auto-renew-off trigger)
  shows a modal sheet matching the native SDKs: randomized options, "Other"
  last with a text field, Skip and Send. `<ChurnSurveySheet />` is the same
  sheet as a controlled component. `react` and `react-native` are optional
  peer dependencies, loaded only when the sheet renders, so headless use is
  unaffected. A configured `churnSurveyPresenter` still takes precedence.
- React Native: `churnSurveyLabels(locale?, overrides?)` returns the bundled
  localized button labels for custom UIs.
- Localized "Other", "Skip" and "Send" labels in 17 locales (en, ar, de, es,
  fr, it, ja, ko, nl, pl, pt-BR, pt-PT, ru, sv, tr, zh-Hans, zh-Hant), with
  English fallback. Swift: `Localizable.strings` in the package bundle
  (`Bundle.module`; the package now declares `defaultLocalization: "en"`).
  Kotlin: `res/values-xx` strings named `revenuehog_churn_survey_*`, which
  host apps can override.
- Churn survey "Allow additional info": when the dashboard turns on
  `allowAdditionalInfo`, the built-in survey on all three SDKs shows an
  optional "Tell us more (optional)" field under any answer (localized into
  the same 17 locales) and sends it as `additionalInfo`. When it is off the
  field is hidden and nothing is sent. Swift `ChurnSurveyResult.option` and
  `.other` and Kotlin `ChurnSurveyResult.Option` and `.Other` gain an
  optional `additionalInfo`; React Native results gain `additionalInfo?`, and
  `ChurnSurveyLabels` gains `additionalInfo`.

### Changed
- React Native: the Android auto-renew-off check runs whenever
  `churnSurveyAutoTrigger` is not `false`, not only when a presenter is
  configured, so the built-in sheet can be used. With no presenter and no
  host mounted it stays silent and retries on the next launch.

### Fixed
- React Native docs referred to `autoRenewTurnedOff()`; the method is
  `autoRenewChanged()`.

## 0.3.0 (unreleased)

### Added
- Churn survey on all three SDKs: `presentChurnSurvey`, an auto-renew-off
  trigger, sampling and a per-user frequency cap, with answers and skips
  recorded.
- Daily customer open ping.
