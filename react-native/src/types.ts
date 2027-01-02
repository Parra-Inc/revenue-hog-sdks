import type { AutomaticEvent } from './automaticEvents';

/** Who a person signed in with. `other` stands for everyone else, and is recorded as that. */
export type SignInProvider =
  | 'google'
  | 'apple'
  | 'facebook'
  | 'microsoft'
  | 'github'
  | 'x'
  | 'discord'
  /** A passkey for the app itself. */
  | 'passkey'
  | 'other';

/** How a sign-in ended. `finished` says that the provider sent the person back, not that your app let them in. */
export type SignInResult = 'finished' | 'cancelled' | 'failed';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

/**
 * Anything with the AsyncStorage shape works. The default is
 * `@react-native-async-storage/async-storage` when installed, otherwise an
 * in-memory store (attribution still works; the anonymous id and offline
 * queue just don't survive relaunches).
 *
 * `getItem` has to reject when a value cannot be read, because `null` means
 * that there is none.
 */
export interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface RevenueHogConfig {
  /** Override for self-hosted deployments or local dev. */
  baseUrl?: string;
  /**
   * Your app's bundle id / application id. Auto-detected via
   * `expo-application` or `react-native-device-info` when installed;
   * pass explicitly otherwise.
   */
  bundleId?: string;
  /**
   * Default `true`: if `react-native-iap` or `expo-iap` is installed, its
   * purchase listener is hooked lazily and purchases are attributed
   * automatically. Never throws if both are absent.
   */
  autoAttribution?: boolean;
  /**
   * Default `true`: on iOS and Android the SDK records a short list of events
   * by itself, such as whether the rating prompt appeared, how often and how
   * long the app is used, and which purchases were cancelled. The README lists
   * all of them. `false` records none, and `setAutomaticEventsEnabled(true)`
   * cannot switch them on then. An app that has to ask for consent leaves this
   * alone and calls `setAutomaticEventsEnabled(false)` until it has it.
   */
  enableAutomaticEvents?: boolean;
  /**
   * The groups of automatic events to record. Default `AutomaticEvent.standard`,
   * which is all of them but `screens`, `launchTime`, `stability` and `copies`.
   * One more is `[...AutomaticEvent.standard, 'screens']`.
   */
  automaticEvents?: readonly AutomaticEvent[];
  /**
   * iOS only: pages of yours that your app opens in the browser, to tell them
   * apart in `rh_outside_link_opened`. An entry is a host, or a host with the
   * start of a path, without `https://`, like `'help.example.com'` and
   * `'example.com/terms'`. The longest one that fits is recorded, and no other
   * address ever is. At most 50 entries of 80 characters: lowercase letters,
   * digits, dots, slashes, underscores and hyphens.
   */
  ownPages?: readonly string[];
  /**
   * iOS only, default `true`: the SDK wraps a few public methods, because no
   * notification reports what they do: asking for a rating, opening a link,
   * showing the share sheet or the App Store's sheet, and the system's sheets
   * for a sign-in. `false` leaves them alone. A rating prompt that did not
   * appear, sharing, sign-ins and the ways out of the app are not recorded
   * then.
   */
  enableMethodWrapping?: boolean;
  /** Custom persistence. */
  storage?: StorageAdapter;
  /** Default `'warn'`. */
  logLevel?: LogLevel;
  /**
   * StoreKit environment for paywall experiment health and user counts
   * (`'Production' | 'Sandbox' | 'Xcode'`). React Native cannot read
   * AppTransaction, so pass it when you know it (e.g. a TestFlight build
   * config). Unset, a `__DEV__` build declares `'Xcode'` on paywall fetches
   * and the open ping (so `forceVariant` previews work and dev traffic stays
   * out of results and user counts)
   * and a release build declares nothing, which the server reads as
   * Production.
   */
  storeEnvironment?: 'Production' | 'Sandbox' | 'Xcode';
  /**
   * Renders the churn survey with your own UI: a function that shows
   * `survey` (options in the given order, "Other" last) and resolves with
   * the user's answer. Leave it out to use the built-in sheet by mounting
   * `<ChurnSurveyHost />`; with neither, `presentChurnSurvey()` resolves
   * `{ type: 'notShown' }`.
   */
  churnSurveyPresenter?: ChurnSurveyPresenter;
  /**
   * Default `true`: on Android with `react-native-iap` or `expo-iap`,
   * configure() checks the user's subscriptions and shows the survey on the
   * first launch after auto-renew turns off. On iOS call `autoRenewChanged()`
   * yourself.
   */
  churnSurveyAutoTrigger?: boolean;
  /**
   * Default `false`: the SDK turns itself off in unit tests (Jest, Vitest),
   * under UI tests (XCUITest, Detox, Maestro on iOS, Espresso), in Xcode
   * previews and in Firebase Test Lab. `configure()` then sends nothing,
   * every call is a no-op and `paywall()` resolves your fallback list. Set
   * it to `true` to exercise the integration from a test.
   * `REVENUEHOG_DISABLED=1` in the environment turns the SDK off for any
   * launch.
   */
  enableInTests?: boolean;
  /** Test seam — custom fetch implementation. */
  fetch?: FetchLike;
}

/** What `startWithoutTracking()` takes. Everything in it means the same as in `configure()`. */
export type UntrackedConfig = Pick<
  RevenueHogConfig,
  'baseUrl' | 'bundleId' | 'storage' | 'logLevel' | 'enableInTests' | 'fetch'
>;

export type PaywallSkuKind = 'subscription' | 'iap' | 'unknown';

export interface PaywallSku {
  productId: string;
  kind: PaywallSkuKind;
}

/**
 * The answer to "which SKUs should this paywall offer": an ORDERED list.
 * Render in this order — under an experiment the order is part of what is
 * being tested. Never absent: on any failure it carries the compiled-in
 * fallback with `isFallback: true`.
 */
export interface Paywall {
  entitlement: string;
  skus: PaywallSku[];
  /** The ordered product ids, ready for your store's product loader. */
  productIds: string[];
  /** Present while an A/B experiment is serving this install. */
  experimentId?: string;
  /** This install's variant, for the app's own analytics. */
  variantKey?: string;
  isFallback: boolean;
  /**
   * True for a QA preview served through `forceVariant`. Previews are not
   * the install's real assignment, so `paywallShown` records nothing.
   */
  isPreview?: boolean;
}

export interface PaywallOptions {
  /**
   * QA preview of a named variant. Honored by the server only for
   * non-Production store environments; never cached, never recorded.
   */
  forceVariant?: string;
}

export interface AttributePurchaseInput {
  /**
   * StoreKit `originalTransactionId` (iOS). On Android, pass the Play
   * purchase token, which links the purchase to its Google Play customer.
   */
  originalTransactionId: string;
  productId?: string;
  /**
   * StoreKit 2 signed transaction (`jwsRepresentationIos` on a
   * react-native-iap purchase). When present the server verifies the
   * transaction against Apple's signature, so the purchase link is trusted
   * even from a device that is not attested.
   */
  jws?: string;
}

export interface ChurnSurveyOption {
  /** Stable key from the dashboard, e.g. `too_expensive`. */
  key: string;
  /** Localized title to show. */
  title: string;
}

/** The survey to render: options already in display order, "Other" last. */
export interface ChurnSurvey {
  version: number;
  title: string;
  options: ChurnSurveyOption[];
  otherEnabled: boolean;
  otherPlaceholder: string;
  /**
   * Show an optional free-text field that goes with any answer. When false
   * the field is hidden and additional info is never sent.
   */
  allowAdditionalInfo: boolean;
  /** Keys in shown order, "other" last when enabled. Sent with the answer. */
  shownOrder: string[];
}

export type ChurnSurveyResult =
  | { type: 'option'; key: string; additionalInfo?: string }
  | { type: 'other'; text: string; additionalInfo?: string }
  | { type: 'skipped' }
  | { type: 'notShown' };

export type ChurnSurveyPresenter = (survey: ChurnSurvey) => Promise<ChurnSurveyResult>;

export interface PresentChurnSurveyOptions {
  productId?: string;
}

export interface IdentifyPayload {
  appUserId: string;
  bundleId: string;
  platform: 'ios' | 'android';
  osVersion?: string;
  deviceModel?: string;
  locale?: string;
  attributes?: Record<string, string>;
  /** What the app's server signed the ID with, for identity verification. */
  userHash?: string;
  /** Pre-login `$anon_` id, sent with every login so the server merges it. */
  anonymousAppUserId?: string;
  /** The ID this person had until now: they were a guest, or it came a moment ago. */
  previousAppUserId?: string;
  previousReason?: 'guest' | 'soon';
  /**
   * This install, so a purchase finds the Apple Ads install it came from. What an
   * older version stored has none.
   */
  installId?: string;
}

export interface IdentifyOptions {
  /**
   * Whether this ID belongs to somebody who has not signed in, in an app that
   * gives such people an ID as well.
   */
  isGuest?: boolean;
  /**
   * For an app that has identity verification switched on in the dashboard. It is
   * what your server signed: the HMAC-SHA256 of the user ID with the app's
   * signing secret, in hex. RevenueHog ignores an ID or user properties that come
   * without it from an install it did not verify, and it verifies none on
   * Android. The SDK remembers it for this user, so later calls can leave it out.
   */
  userHash?: string | null;
}

export interface AttributePayload {
  appUserId: string;
  bundleId: string;
  /** Tells the server which store the id belongs to (Play token vs Apple id). */
  platform?: 'ios' | 'android';
  originalTransactionId: string;
  productId?: string;
  jws?: string;
  /** See `IdentifyPayload.installId`. */
  installId?: string;
}

export interface PendingRequest {
  path: string;
  body: string;
  /** Feedback that can be answered: the mark of its writer's key (`AccessKey`), never the key itself. */
  writer?: string;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    /** Absent on GET (the churn survey config read). */
    body?: string;
    /** No cookies. Only the request of `startWithoutTracking()` says so. */
    credentials?: 'omit';
  }
) => Promise<HttpResponse>;

/** `text` and `headers` are optional so old mocks stay valid; the real fetch Response satisfies it. */
export interface HttpResponse {
  status: number;
  text?: () => Promise<string>;
  headers?: { get(name: string): string | null };
}

/**
 * A flat JSON value for event properties, user properties and feedback
 * data/metadata. A string array is a list (the server keeps the first 10
 * distinct non-empty values); `null` clears a user property.
 */
export type PropertyValue = string | number | boolean | string[] | null;

export type EventProperties = Record<string, PropertyValue>;

/** Values for `setUserProperties`; `null` (or `undefined`) clears a key. */
export type UserProperties = Record<string, PropertyValue | undefined>;

export type FeedbackKind = 'bug' | 'idea' | 'question' | 'praise';

export interface FeedbackInput {
  kind: FeedbackKind;
  /** Required, at most 5000 characters (trimmed). */
  message: string;
  /** Optional integer 1 to 5. */
  rating?: number;
  /** Optional small structured payload (max 8 KB of JSON), e.g. a repro blob. */
  data?: Record<string, unknown>;
  /** Optional extra context (max 8 KB of JSON). Device context is added for you. */
  metadata?: Record<string, unknown>;
}

/** Outcome of `sendFeedback`. The promise never rejects. */
export type FeedbackResult =
  | { status: 'sent'; id?: string }
  /** Offline or rate limited: persisted and delivered on a later flush or launch. */
  | { status: 'queued' }
  /** Invalid input, or a request the server will never accept. Not retried. */
  | { status: 'rejected'; reason: string };

/** What a message is for the one who wrote it. */
export type MessageState =
  /** The team has it. */
  | 'sent'
  | 'sending'
  /** It did not arrive yet. The SDK goes on trying when the app is opened. */
  | 'waiting'
  /** It did not arrive, and the SDK stopped trying. */
  | 'notSent';

/** A message of the person or of the team. */
export interface ThreadMessage {
  /** Stays the same while the message is being sent. */
  id: string;
  /** `customer` is the person who uses the app. */
  author: 'customer' | 'team';
  text: string;
  date: Date;
  /** `sent` for what the team wrote. */
  state: MessageState;
}

/** One subject between the person and the team. A person can have several. */
export interface MessageThread {
  /** Begins with `new:` until the first message has arrived. */
  id: string;
  /** How many messages of the team were never on the screen. */
  unread: number;
  /** The newest message. The server sends the first 300 characters of it. */
  last: ThreadMessage;
}

/** What the app decides about `MessagesView` and `presentMessages()`. Shown as it is, so translate it yourself. */
export interface MessagesOptions {
  /** Above the sheet. "Messages" in the person's language if left out. */
  title?: string;
  /** Above the first message. */
  greeting?: string;
  /** One sentence under the text field, such as "We usually answer within a day." Left out while nobody can answer in the app. */
  note?: string;
  /** Lets the person say whether the first message is a question, a problem, an idea or praise. */
  asksForKind?: boolean;
  /** The color of the buttons and of the person's own messages: `'#6750a4'`, or a `PlatformColor`. */
  tint?: string | object;
  /** Language and region for the texts of the SDK and for dates, such as `'en-US'`. Those of the device if left out. */
  locale?: string;
  /** More to keep with the first message, for the one who answers. Device context is added for you. */
  metadata?: Record<string, string>;
}

export interface SendMessageOptions {
  /** The thread it belongs to. Without one it begins a new one. */
  threadId?: string;
  /** What it is about. For the first message only. */
  kind?: FeedbackKind;
  /** More to keep with it, for the one who answers. For the first message only. */
  metadata?: Record<string, string>;
}

/** Outcome of `sendMessage`. The promise never rejects. */
export type SendMessageResult =
  /** The team has it. */
  | { status: 'sent'; threadId: string }
  /** It is written down, and the SDK goes on trying. */
  | { status: 'queued'; threadId: string }
  /** It will not arrive. Nothing is tried again by itself. */
  | { status: 'rejected'; reason: string };

/** What is known of the messages right now, from `useMessages()`. */
export interface MessagesStatus {
  /**
   * Whether your app takes new messages. Undefined until the server has said so
   * since the app was started. `false` also in a build without the native part
   * that keeps the key for the answer, such as Expo Go.
   */
  isOn: boolean | undefined;
  /** Whether somebody can answer in the app. */
  replies: boolean;
  /** The one with the newest message first. */
  threads: MessageThread[];
  /** How many messages of the team were never on the screen. */
  unread: number;
}

export interface AdServicesTokenOptions {
  /** Defaults from `storeEnvironment` in configure(), else `__DEV__` ? 'debug' : 'production'. */
  environment?: 'production' | 'sandbox' | 'debug';
  /** App Store storefront country code, e.g. 'USA'. */
  storefront?: string;
  /** Defaults to the detected app version. */
  appVersion?: string;
}
