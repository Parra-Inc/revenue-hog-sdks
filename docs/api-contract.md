# API contract

All three SDKs speak the same endpoints under `/api/sdk/v1`. You can also
call them yourself with plain HTTP. The default host is
`https://revenuehog.dev`, and every SDK takes a base URL override.

A `?` marks an optional field. Every POST takes a JSON body, and a body
that is not valid JSON returns `400`.

## Endpoints

```
POST /attest/challenge   {}
                         -> { challenge, playIntegrity?: { cloudProjectNumber } }
POST /attest             iOS:     { keyId, attestation, challenge, bundleId }
                         Android: { platform: "android", bundleId, challenge,
                                    integrityToken, installId }
                         -> { deviceToken }

POST /untracked          { bundleId, platform }
                         -> { ok }

POST /identify           { appUserId, bundleId, platform?, userHash?,
                           anonymousAppUserId?,
                           previousAppUserId?, previousReason?,
                           osVersion?, deviceModel?, locale?, attributes?,
                           installId? }
                         -> { ok, id }
POST /attribute          { appUserId, bundleId, originalTransactionId,
                           platform?, productId?, jws?, installId? }
                         -> { ok }
POST /open               { appUserId, bundleId, platform?, osVersion?,
                           deviceModel?, locale?, appVersion?,
                           environment?, buildNumber?, storefront?,
                           timeZone?, framework?, appLanguage?,
                           pushPermission?, deviceClass?, installSource?,
                           anonymousAppUserId?, installId? }
                         -> { ok, id, counted, automaticOff? }

POST /paywall            { appUserId, bundleId, installId, entitlement,
                           platform?, environment?, forceVariant? }
                         -> { entitlement, skus: [{ productId, kind }],
                              experimentId?, variantKey?, forced?, ttlSeconds }
POST /paywall/impression { bundleId, installId, experimentId, renderedSkus?,
                           platform? }
                         -> { ok }

GET  /churn-survey?bundleId&platform&appUserId&locale
                         -> { survey | null, show, reason? }
POST /churn-survey/response
                         { bundleId, optionKey | otherText | skipped,
                           platform?, appUserId?, responseId?, additionalInfo?,
                           surveyVersion?, shownOrder?, productId?, store?,
                           environment?, occurredAt?, tenureDays?, ltvUsd?,
                           country? }
                         -> { ok, id }

POST /events             { bundleId, platform?, environment?, installSource?,
                           events: [{ name, appUserId, id?, properties?, at? }],
                           sessions?: [{ appUserId, day, key, sessions, cold,
                                         seconds, widgets?, launches?,
                                         launchMs?, screens? }] }
                         -> { ok, stored, sessionsStored?, dropped?,
                              rejectedNames?, automaticOff? }
POST /properties         { appUserId, bundleId, platform?, userHash?,
                           properties: { key: string | number | boolean
                                              | string[] | null } }
                         -> { ok, stored, dropped?, rejectedKeys?, readOnly? }
POST /feedback           { bundleId, kind, message, platform?, appUserId?, anonymousAppUserId?,
                           rating?, data?, metadata?, clientId? }
                         -> { ok, id }

POST /messages           { bundleId, clientId, message, platform?, appUserId?,
                           anonymousAppUserId?, userHash?, threadId?, kind?,
                           metadata? }
                         -> { ok, threadId?, replies?, message? }
POST /threads            { bundleId, platform?, appUserId?, userHash? }
                         -> { ok, on, replies, team,
                              threads: [{ id, rev, seenSeq, unread, last }] }
POST /threads/messages   { bundleId, threadId, after?, platform?, appUserId?,
                           userHash? }
                         -> { ok, on, replies, rev, seenSeq, messages }
POST /threads/seen       { bundleId, threadId, seq, platform?, appUserId?,
                           userHash? }
                         -> { ok }
                         a message is { id, seq, author, body, at, deleted,
                                        clientId }

POST /adservices         { bundleId, installId, token, platform?, environment?,
                           appVersion?, storefront? }
                         -> { ok }

GET  /links?bundleId&platform
                         -> { domains: [string] }
POST /links/open         { bundleId, id, host, key, platform?, openedAt?,
                           clickId?, environment?, installSource?,
                           deviceModel? }
                         -> { ok }
```

`platform` is `"ios"` or `"android"`. No endpoint rejects a request for
leaving it out, but Android callers should always send it: without it the
server only looks for App Store apps. The one exception is `/attribute`,
which treats a long ID that is not all digits as a Play purchase token.

## Installs without tracking

`startWithoutTracking` calls `/untracked` and nothing else, once per install. The
server adds one to a count per app, platform and day. It stores nothing about the
request, so the count is not verified, and a request that is repeated counts again.

The body has those two fields. Send nothing more: no `Authorization`, no ID, no
version, no device or locale, and no reason. A reason such as an age would itself
be a fact about a person. The HTTP client of the system adds some of that by
itself, so the SDKs replace its `User-Agent` and, on iOS, its `Accept-Language`, and
send no cookies. `X-RevenueHog-SDK` is the one header of our own.

A bundle ID that the server does not know, or that it cannot assign to one account,
gets `200 { ok: true }` and is counted nowhere.

The SDK remembers a success with a plain flag on the device. After a failure it
tries again at the next launch.

## Authentication

There is no API key.

**Attested.** Each install proves itself once and gets a device token.
Every later request carries it:

```
Authorization: Bearer dt_<32 hex characters>
```

- **iOS (Swift, and React Native on iOS).** The SDK asks `/attest/challenge`
  for a challenge, has Apple's App Attest service sign it, and posts the
  result to `/attest`. RevenueHog checks Apple's signature and matches the
  bundle ID to your account through your App Store Connect data.
- **Android (Kotlin, and React Native on Android).** The SDK asks
  `/attest/challenge` for a challenge and for the Google Cloud project
  number in `playIntegrity`, requests a classic Play Integrity token with
  the challenge as its nonce, and posts it to `/attest` with
  `platform: "android"` and its install ID. RevenueHog has Google decode
  the token and accepts it when the verdict names this package and this
  challenge, the binary is the one Google Play distributes, and the device
  is genuine. Debug builds, sideloaded rebuilds and emulators do not pass.
  The package must be a connected Google Play app.

A challenge works once and lasts 5 minutes. `/attest` answers `401` for a
bad challenge or a failed verification, `404` when no connected app has
that bundle ID, and `503` when Android verification is unavailable. After a
`404` the SDK waits 24 hours before trying again, and so does an Android
SDK after a `401` from `/attest`, because each try spends a Play Integrity
request. After anything else it tries again on the next launch. When `playIntegrity` is missing from the
challenge response, Android verification is off and the SDK does not try.

A request waits up to 10 seconds for an enrollment that is still running,
then goes out unattested. The paywall request never waits.

**Unattested (everything else).** Simulators, emulators, debug builds, an
app without the native module (Expo Go), older SDK versions and raw HTTP
calls carry no token. Such a request is matched to an app by `bundleId`
alone:

- With `platform: "android"`, the server looks for a connected Google Play
  app with that package name, then for an App Store app with the same ID.
  Otherwise it looks at App Store apps only.
- A child ID such as `com.example.app.debug` resolves to its nearest
  connected parent.
- The ID must match exactly one app. If it matches none, or more than one,
  the server answers `200 { ok: true }` and stores nothing.

The dashboard labels unattested data unverified. An unattested call cannot
change the device details or attributes of a user that an attested device
created, and it cannot move a purchase link that is verified or owned by an
attested user. Both cases still return `200`. Unattested feedback is held:
it is stored, but it stays out of the inbox and sends no notifications
unless the app's owner has chosen to accept it. The SDKs say why a request
is unattested in an `X-RevenueHog-Unattested` header (`pending`,
`unsupported`, `simulator` or `enroll-failed`). The server reads `simulator`
like an `environment` of `Sandbox`: a test user, who stays out of user counts,
experiment results and survey charts.

**Identity verification.** An app can have it switched on. An unattested
`/identify` or `/properties` then needs `userHash`: the HMAC-SHA256 of `appUserId`
with the signing secret, in hex. All apps of a project use the same secret, and
each app has its own switch. The app's own server makes the hash. Without the
right one the server answers `200 { ok: true }` and stores nothing. An
`appUserId` that is an anonymous ID needs none, because no server can sign it. The
SDKs take the hash in `identify` (0.13.0 and later), remember it for that user and
send it with both requests.

**SDK header.** Every request from 0.8.0 on, attestation included, carries
`X-RevenueHog-SDK: <name>/<version>`, where the name is `swift`, `android`
or `react-native`.

**Open context (0.8.0 and later).** All optional strings, never empty, left
out when unknown:

| Field | Values |
|---|---|
| `buildNumber` | `CFBundleVersion` on iOS, `longVersionCode` on Android |
| `storefront` | App Store country as StoreKit gives it, alpha-3 (`USA`). iOS only |
| `timeZone` | IANA id, `America/New_York` |
| `framework` | React Native only: `react-native/0.79.2`, plus ` expo/54.0.0` on Expo |
| `appLanguage` | The app's UI language: iOS `preferredLocalizations.first` (`en`, `pt-BR`), Android a BCP 47 tag (`de-DE`) |
| `pushPermission` | `authorized`, `denied`, `notDetermined`, `provisional` or `ephemeral`. Android sends only the first two |
| `deviceClass` | `phone`, `tablet`, `mac`, `vision`, `tv`, `watch`, `foldable` or `desktop` |
| `installSource` | iOS `app_store`, `testflight` or `xcode`: the first says `Production`, the other two make a test user. Android the installer package (`com.android.vending`) or `sideload`, which say neither |

**Install ID (0.14.0 and later).** `/identify`, `/open` and `/attribute` carry the
`installId` that `/paywall` and `/adservices` carry as well. With it a purchase
finds the Apple Ads install it came from, whatever the app passes as
`appAccountToken`. It has to be a UUID, and anything else is ignored. The server
keeps it only with proof: a device token, a `jws` that verifies, a valid
`userHash`, or a user known by an anonymous ID, which only that phone knows. For
`/attribute` only the first two count. Without proof the request counts as always,
and its install ID is not kept. The server keeps the install of a purchase's first
report. Later reports don't change that. The Android SDK sends the ID as well, but
Apple Ads is Apple's, so the server does not keep it.

The field is missing when the install ID cannot be read. A client must not make
one up for the moment: the phone would count as another install, and the purchase
would never find its ad. The Swift SDK sends nothing at all before the first unlock
after a restart. The React Native SDK leaves the field out while storage does not
answer.

**Signed transactions.** On iOS, `/attribute` takes the StoreKit 2 signed
transaction in `jws`. When Apple's signature verifies, the purchase link is
trusted even from an unattested caller, and the bundle ID, transaction ID
and product ID inside the signature replace the ones in the body. A `jws`
that does not verify, or is over 64 KB, is ignored. Transactions from Xcode
StoreKit testing never verify.

## Status codes

| Code | Meaning | What the SDKs do |
|---|---|---|
| `200` | Accepted, or dropped because the app could not be resolved | Done |
| `400` | Missing or invalid field | Log and drop, no retry |
| `401` | Unknown device token | Clear the token, re-enroll once, then run unattested for the session |
| `429` | Rate limited, with `retry-after: 60` | Back off, then queue |
| `5xx` | Server error | Back off, then queue |

Rate limits are per minute: 240 for an attested org, across all of its
devices, and 30 per client IP and bundle ID for unattested calls. `/open` and
`/events` have budgets of their own for attested devices, about 1,900 a minute
per org each, so that busy hours never crowd out purchases.
`/attest` and `/attest/challenge` allow 10 per IP each. `/feedback` also
allows 1 per attested device, or 1 per client IP and bundle ID when
unattested, and an app keeps at most 200 unattested feedback items a day.
Messages have limits of their own, see [Messages](#messages).

## Replays

A request whose response was lost may be sent again. What happens then:

| Endpoint | A repeat is |
|---|---|
| `/identify` | Merged. Attributes are shallow-merged into what is stored. What moved to the user the first time stays there. |
| `/attribute` | Merged. The last write for a transaction wins. The install is the one of the first. |
| `/open` | Counted once per user per UTC day |
| `/adservices` | Ignored after the first for an install |
| `/churn-survey/response` | Ignored when it carries the same `responseId` |
| `/events` | Ignored for events that carry the same `id` (0.11.0 and later), stored again without one. `sessions` are totals, and the highest numbers win. `widgets` and `screens` come from the later copy: the one with more sessions, or with as many and more seconds. |
| `/properties` | Merged. The last write for a key wins. |
| `/links/open` | Ignored when it carries the same `id` |
| `/feedback` | Ignored when it carries the same `clientId` and the same access key (0.16.0 and later), stored again without one |
| `/messages` | Ignored when it carries the same `clientId`. The answer is the one of the first. |
| `/paywall/impression` | Counted again |

## Logins

`/identify` says which user a device belongs to from now on. Three fields say
who that was until then:

| Field | What it holds |
|---|---|
| `anonymousAppUserId` | The `$anon_<uuid>` of the device. What was reported under it moves to `appUserId`. The server also keeps it with a user that this call or an `/open` creates. |
| `previousAppUserId` | The user ID the device sent until now, if it belongs to the same person: a guest of the app who signs in. What was reported under it moves, too. |
| `previousReason` | How the SDK knows that: `guest` or `soon`. For the server's log only. |

Anybody can send any ID, so the server wants proof that the previous user is
the device's own: the `anonymousAppUserId` has to be the one that user was
created with, and no second install may have reported the user since. Without
the proof nothing moves. The answer is `200` then too, and there are two users.

### The person behind an ID

What the SDKs do with an ID that an app passes to `identify`. The first line
that fits counts:

1. A text that stands for no ID, such as `null`, `undefined`, `anonymous` or a
   UUID of zeros: ignored, with a warning.
2. Nobody had an ID here: the first user of this install.
3. The same ID as before: the same user. Whether it is a guest is what this
   call says. A call that says nothing means an account.
4. An ID that the current user had here since the last `reset()`: the current
   user. Some apps pass the ID of the guest again at every launch.
5. The current user is a guest: the same person. `previousAppUserId` goes along,
   with the reason `guest`.
6. The new ID is a guest's, and the current user is none: somebody signed out.
   The SDK starts over as if `reset()` had been called.
7. The current ID came in this run of the app and no more than ten seconds ago,
   and the app did not say that it is an account: the same person.
   `previousAppUserId` goes along, with the reason `soon`.
8. Anything else is another user. The SDK makes a new anonymous ID first, so
   that two people never become one, and writes a warning to the console.

The current user is a guest when the app said so (`isGuest: true`), when
Firebase Authentication knows the ID as an anonymous account, or when a purchase
library made it up (`$RCAnonymousID:` of RevenueCat, `$SuperwallAlias:` of
Superwall). `isGuest: false` outweighs the last two. A Firebase account can stop
being anonymous without a new ID, so the SDK asks again each time it sends
events, and when the app comes to the front or leaves it.

The cases are in [logins.json](logins.json), and the tests of all three SDKs
run them.

### Order

- What was recorded before a login goes out before it, and what came after goes
  after it. A login that waits in the offline queue holds back attributes,
  properties, purchases, events and session totals. When the queue is full, a
  login is the last thing it gives up.
- The SDK writes a login down before it changes the user. If the app ends in
  between, the next launch finishes it and sends it.
- `/open`, `/feedback`, `/messages` and `/paywall` do not wait for a login. They carry
  the user of the moment they were called, and a message that waited carries the one
  who has its key by then. The first three send `anonymousAppUserId` with it, so the
  login can still find a user they created.
- `/identify`, `/attribute`, `/properties`, `/churn-survey/response` and
  `/links/open` may arrive twice, so the SDK writes them into the queue before it
  sends them (0.13.0 and later). They leave the queue once the server has them. They go out in the order of
  the calls, so an older value never replaces a newer one.
- When the server keeps failing on the request at the front, a new one behind it is
  tried once all the same. It stays in the queue and goes out again after the older
  one.
- A purchase counts as reported once the queue or the server has it. Until then the
  next launch reports it again.

## Messages

What somebody writes to the team, and what the team answers (0.16.0 and later). A
thread is one subject. Feedback sent with an access key is the first message of one.

### The access key

A user ID proves nothing, because anybody can send one. So the SDK makes a key when
somebody writes for the first time: 32 random bytes, base64url without padding, which
is 43 characters. Every request about messages shows it, and so does `/feedback`:

```
X-RevenueHog-Access-Key: <key>[,<key>...]
```

The server keeps a hash of it and opens the threads that were begun with that key. A
valid `userHash` opens all threads of that user as well, on every device. A thread
that is somebody else's and one that does not exist get the same answer, `410`.

Up to five keys may stand there. The first one is for what is written now, and each
opens what was begun with it.

The SDK keeps the keys where it keeps its credentials, each under the ID of its
owner, the anonymous one before a login. They never appear in a log or in a file with
requests. What happens to them follows [the person behind an ID](#the-person-behind-an-id):

- **The same person gets another ID** (lines 2, 5 and 7): the keys move to the new ID,
  behind the ones it has on this device already. Nothing stays under the old ID. An
  app may give the same guest ID to the next person.
- **Line 7 is only a guess**, and may be an app that changes the user without `reset()`.
  The keys that the previous ID had on this device before it came stay with it, and the
  screen starts over. Only what was written since then moves.
- **Somebody else is here** (lines 6 and 8, and `reset()`): the keys stay under the ID
  of their owner. The next person gets a new one when they write, and the owner gets
  theirs back with their ID.

The SDK keeps the keys of the last 20 people. Of more than five keys the first one and
the newest stay. A message that waits and whose key is lost is dropped, because nobody
could see it or the answer. Where nothing can be kept, feedback
goes out without a key, and messages do not go out.

### Writing

`clientId` is a UUID that the SDK makes, so a message that is sent twice is stored
once. Without `threadId` the message begins a thread, and only then `kind` (as on
`/feedback`, `question` if left out) and `metadata` count. `message` is at most 5,000
characters, counted in UTF-16 units.

A message is written down before it is sent, and the screen shows it at once:

| Answer | What the SDKs do |
|---|---|
| `200` with `message` | The team has it. |
| `200` without `message` | Done, and shown as sent. Nobody gets to see it: the team blocked this person, who is not told. |
| `200` that is no JSON with `ok: true` | The same as no answer. A company's proxy can send a page of its own. |
| `403` `messages_off` | The app takes no messages. The text stays, and the next start of the app tries again. `reason` is for the console. |
| `410` `gone` | The thread was deleted. The same text begins a new one, and what waits behind it goes along. |
| `429` with `retry-after` | Not before that time, also when the app is opened. |
| `429` without it, `5xx`, no answer | Again after 2, 10 and 60 seconds, then whenever the app is opened. |
| Anything else | "Not sent". Only the person sends it again. |

After a week a message that did not arrive is "Not sent", too, with a button. Within a
thread the messages keep their order, so a later one waits for the one before it. At
most 50 wait for one person.

Limits, for one access key: 10 messages a minute, 1 new thread a minute and 100
messages a day. Without an attested device or a `userHash` also 10 a minute per client
IP and app, and 200 a day for the app.

### Reading

`/threads` lists at most 50, the one with the newest message first. `last` is that
message with at most 300 characters. `on` is false when the app takes no new messages,
and `replies` is false when nobody can answer in the app. A screen says so.

`rev` goes up with each change in a thread. `/threads/messages` answers with everything
that changed after the `rev` in `after`, at most 300 messages, the oldest first. `seq`
is the number of a message in its thread, and the order. A message that comes again
replaces the one with its number. With `deleted` it has no text any more and
disappears. `author` is `customer` or `team`. `clientId` is only there for messages of
the customer.

`seq` on `/threads/seen` is the highest number that was on the screen for a second while
the app was in front. It only goes up. Unread are the messages of the team above it.

**When the SDKs ask.** Once when the app is opened, if it shows messages or their number,
and this person wrote or got an answer in the last 60 days. While the screen is open,
every 3 seconds at first, every 10 when nothing came or went for 30 seconds, and every 30
after two minutes. Nobody else causes a request. Reading is limited to 30 requests a
minute for one access key.

What the team wrote is kept in memory only. What waits to be sent is in a file, without
its key.

An answer to `/threads` can be older than a message that arrived while it was on its way.
So a thread that began after the question is kept, and only one that was known before it
and is missing was deleted.

The cases are in [messages.json](messages.json), and the tests of all three SDKs run
them.

## Limits

Strings are trimmed and capped at 191 characters unless listed here. A
required field over its cap counts as missing. An optional one is dropped.

**Identify and open.** `osVersion` 40 characters, `deviceModel` 80,
`locale` 40. `attributes` is a JSON object of at most 8,192 characters
serialized.

**Attribute.** `originalTransactionId` 1,024 characters. On Android it
carries the Play purchase token.

**Paywall.** `entitlement` 64 characters, `forceVariant` 32.
`environment` is `Production`, `Sandbox` or `Xcode`, and anything else
reads as `Production`. `kind` is `subscription` or `iap`. A list holds at
most 20 SKUs. `ttlSeconds` is 900 while an experiment exists and 3,600
otherwise. An empty `skus` answer means "render your compiled-in fallback".
The server reads the first 50 `renderedSkus`.

`forceVariant` previews a named variant. The server honors it only when
`environment` is `Sandbox` or `Xcode`, an experiment is running or paused,
and the variant exists. It answers with `forced: true` and records nothing.

Installs that declare `Sandbox` or `Xcode` are left out of experiment
results and shown as a separate count.

**Events.**

- At most 50 events per batch. A 51st rejects the whole batch with `400`.
- A name matches `^[a-z][a-z0-9_]*$`, is at most 48 characters, and may not
  start with `rh_`. An invalid name drops that event and lists it in
  `dropped`.
- An app keeps at most 32 distinct names. Further names are dropped and
  listed in `rejectedNames`.
- `properties` is a flat object of at most 2,048 characters serialized. A
  larger one is removed and the event is kept.
- `at` is clamped to between 7 days ago and 5 minutes ahead. Without it the
  server uses its own clock.
- `id` is made by the SDK when the event is recorded, at most 64 letters,
  digits and hyphens (0.11.0 and later). The server stores each one once.
- `environment` is the same as on `/open`. Events from anything but
  `Production` are kept apart in the dashboard. React Native does not send it
  from iOS. It sends the `installSource` of `/open` along (0.12.0 and later).
- The reserved `onboarding_step` event takes `{ step, index, value? }`.
  `step` follows the name rules, `index` is an integer from 0 to 99, and
  `value` is cut to 48 characters. An optional `answer` (a string or a
  list of up to 10 strings) is also written as a user property, keyed by
  `properties.property` or else the step name.

**Links** (0.13.0 and later). `/links` names the app's own link domains, and
those of the apps that belong to the same product. The list is empty when there
are none. `/links/open` reports a tap on a short link that opened the app without
a browser, see "Own short links" in [automatic-events.md](automatic-events.md).
`host` and `key` are the domain and the one part behind it, `id` is 8 to 64
letters, digits and hyphens, and `openedAt` is an ISO 8601 time: a tap older than
30 days is not counted, and one in the future counts for now. A tap counts for a
link on one of those domains, in `Production`. The answer is `{ ok: true }`
whether it counted or not.

**Automatic events** (0.11.0 and later). Names that start with `rh_` are
accepted from the fixed list in [automatic-events.md](automatic-events.md) and
do not count toward the 32. Properties that are not in the list for that name
are removed, and so is an optional one with a value outside the list. An
unknown `rh_` name, or a property the event needs with a missing or unknown
value, drops the event and lists it in `dropped`. An event that is switched off
is dropped with the reason `switched_off`.

- `sessions` holds at most 20 records. `day` is a UTC day (`YYYY-MM-DD`) from 7
  days ago to tomorrow. `key` is 1 to 32 letters, digits, hyphens or
  underscores. `sessions` is 1 to 1,000, `cold` at most `sessions`, `seconds` 0
  to 86,400. A record outside these is dropped. `events` may be empty when
  `sessions` is not.
- Four fields of a record are optional (0.12.0 and later), and one that is not
  usable is removed while the record is kept. `widgets` is 0 to 99. `launches` is
  1 to 1,000 and comes with `launchMs`, which is at most 20,000 for each of them.
  `screens` is an object of at most 30 names, each 1 to 60 characters, with
  `[views, exits]`: whole numbers, and no more exits than views. More than 100
  views count as 100, with the exits in proportion.
- `automaticOff` is a list of names the SDK must stop recording, `rh_session`
  for sessions, `rh_widgets`, `rh_screens` and `rh_launch_time` for these parts
  of them, `*` for all of them. Left out, nothing changes.

**Properties.**

- Keys follow the event name rules. Values are a string (trimmed, 64
  characters), a finite number, a boolean, a list of strings (the first 10
  distinct non-empty values, 64 characters each) or `null`, which clears the
  key. Values are shallow-merged into the user's attributes.
- At most 20 properties per call. An invalid key or value drops that entry
  and lists it in `dropped`.
- An app keeps at most 32 distinct keys. Further keys are dropped and listed
  in `rejectedKeys`. An unattested call cannot change an attested user and
  answers `readOnly: true`.

**Feedback.** `kind` is `bug`, `idea`, `question` or `praise`. `message`
is required, at most 5,000 characters. `rating` is an integer from 1 to 5.
`data` and `metadata` are objects of at most 8,192 bytes each. Any
violation rejects the request with `400`. With an access key and a `clientId` the
team can answer it, see [Messages](#messages).

**Churn survey.** The survey object is:

```
{ version, title, locale,
  options: [{ key, title }],
  other: { enabled, placeholder, key: "other" },
  randomize, allowAdditionalInfo, shownOrder,
  trigger: { onAutoRenewOff, maxPerUserDays },
  sampleRate }
```

`reason` says why `show` is false: `unknown_app`, `not_configured`,
`disabled`, `not_sampled` or `recently_answered`.

In a response, send exactly one of `optionKey`, `otherText` or `skipped`.
`otherText` and `additionalInfo` are cut to 1,000 characters, and
`additionalInfo` is rejected when the survey has it turned off or the
answer is a skip. `store` is `apple`, `google` or `stripe`. `occurredAt` is
an ISO 8601 string. A response with `environment` `Sandbox` or `Xcode` is
stored as test data.

**AdServices.** `token` 8,192 characters. `environment` is `production`,
`sandbox` or `debug` (lowercase, unlike the paywall's) and defaults to
`production`.
