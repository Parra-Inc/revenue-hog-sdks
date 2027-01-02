import { HogClient } from './client';
import { SDK_VERSION } from './version';
import { Logger } from './logger';
import { tryHookPurchases, tryReadAndroidRenewals, usesExpoIapOnAndroid } from './autoAttribution';
import { tryHookAppState, tryLaunchedInBackground, tryStartDayRollover } from './foreground';
import { tryHookPurchaseErrors } from './purchaseErrors';
import type { StoreHook } from './storeLibraries';
import { builtInChurnSurveyPresenter, isChurnSurveyHostMounted } from './ChurnSurveySheet';
import { detectAttestModule } from './attestation';
import { detectDevice } from './device';
import { detectAsyncStorage } from './storage';
import { messageHub, NO_MESSAGES, NO_NEWS } from './messageHub';
import { MessagesError } from './messages';
import { provideMessages } from './messagesModel';
import { secretStorage } from './messageStore';
import { presentInHost } from './MessagesView';
import { StopSwitch, erase, eraseKeys, reportUntracked, type UntrackedInstall } from './untracked';
import {
  automatedRunMessage,
  detectAutomatedRun,
  readAutomatedRunSignals,
  type AutomatedRun,
} from './automatedRun';
import type {
  AdServicesTokenOptions,
  AttributePurchaseInput,
  EventProperties,
  FeedbackInput,
  FeedbackKind,
  FeedbackResult,
  IdentifyOptions,
  PropertyValue,
  UserProperties,
  ChurnSurvey,
  ChurnSurveyOption,
  ChurnSurveyPresenter,
  ChurnSurveyResult,
  PresentChurnSurveyOptions,
  LogLevel,
  MessagesOptions,
  MessagesStatus,
  MessageState,
  MessageThread,
  Paywall,
  PaywallOptions,
  PaywallSku,
  PaywallSkuKind,
  RevenueHogConfig,
  SendMessageOptions,
  SendMessageResult,
  SignInProvider,
  SignInResult,
  StorageAdapter,
  ThreadMessage,
  UntrackedConfig,
} from './types';

let client: HogClient | undefined;
/** What the last configure() started. The next one ends it first. */
let running: (() => void)[] = [];
/** Our listeners in the store libraries, part of what is running. */
let storeHooks: StoreHook[] = [];
/**
 * The last `setAutomaticEventsEnabled` of this launch. Every configure() says it
 * again: it can come before the first one, and storage may not have kept it.
 */
let switched: boolean | undefined;
let presenter: ChurnSurveyPresenter | undefined;
/** Set when configure() found a test or a preview and stayed off. */
let offReason: AutomatedRun | undefined;
/** Sends nothing: it only answers getInstallId() while the SDK is off. */
let dormant: HogClient | undefined;
/** Set by startWithoutTracking() until configure() is called. */
let isUntracked = false;
/** What startWithoutTracking() uses. All clients share it until then. */
let stopSwitch = new StopSwitch();
/** Taking things off the device. A later client waits for it. */
let erasing: Promise<void> = Promise.resolve();
/** Telling the server of the install, one call after the other, or two would both count. */
let reporting: Promise<void> = Promise.resolve();

/** Nobody has to be told to call configure(). */
const isOffOnPurpose = (): boolean => isUntracked || offReason !== undefined;

function stopRunning(): void {
  running.forEach((stop) => stop());
  running = [];
  storeHooks = [];
}

function listenToStore(hook: StoreHook): void {
  storeHooks.push(hook);
  running.push(hook.stop);
}

/** A store library may have dropped our listeners when the app ended its last connection. */
function renewStoreHooks(): void {
  storeHooks.forEach((hook) => hook.renew());
}

async function presentWith(
  c: HogClient,
  automatic: boolean,
  productId: string | undefined
): Promise<ChurnSurveyResult> {
  const show = presenter ?? (isChurnSurveyHostMounted() ? builtInChurnSurveyPresenter : undefined);
  if (!show) {
    if (!automatic) {
      new Logger('warn').warn(
        'presentChurnSurvey needs <ChurnSurveyHost /> mounted or a churnSurveyPresenter in configure()'
      );
    }
    return { type: 'notShown' };
  }
  const survey = await c.churnSurvey(automatic);
  if (!survey) return { type: 'notShown' };
  await c.churnSurveyShown();
  let result: ChurnSurveyResult;
  try {
    result = await show(survey);
  } catch {
    result = { type: 'skipped' };
  }
  await c.submitChurnSurvey(survey, result, productId);
  return result;
}

async function autoRenewOff(
  c: HogClient,
  renewals: { originalId: string; productId?: string; willAutoRenew: boolean }[]
): Promise<void> {
  const fresh = await c.claimNewlyCancelled(renewals);
  if (!fresh) return;
  const productId = renewals.find((r) => r.originalId === fresh)?.productId;
  const result = await presentWith(c, true, productId);
  if (result.type !== 'notShown') await c.markChurnHandled(fresh);
}

/**
 * The survey check on Android. Resolves with whether the store library knew of
 * a subscription. Never rejects: a failure while reading purchases, claiming
 * the cancellation or presenting is dropped, so it cannot surface as an
 * unhandled promise rejection in the host app.
 */
async function autoTrigger(c: HogClient): Promise<boolean> {
  try {
    const renewals = await tryReadAndroidRenewals();
    if (renewals.length === 0) return false;
    await autoRenewOff(c, renewals);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the survey check, to call at launch and whenever the app comes
 * forward. It runs once, except with expo-iap, which knows no purchases until
 * the app has connected to the store: it is asked again until it knows one.
 */
function surveyCheck(c: HogClient): () => void {
  let due = true;
  return () => {
    if (!due) return;
    due = false;
    void autoTrigger(c).then((found) => {
      due = !found && usesExpoIapOnAndroid();
    });
  };
}

function withClient(name: string, work: (c: HogClient) => Promise<void>): Promise<void> {
  if (!client) {
    // A launch that is off on purpose stays quiet after its one line.
    if (!isOffOnPurpose()) {
      new Logger('warn').warn(
        `${name} called before configure, call RevenueHog.configure() first`
      );
    }
    return Promise.resolve();
  }
  return work(client);
}

provideMessages(() => client?.messages);

async function messagesOrThrow(name: string): Promise<HogClient['messages']> {
  await withClient(name, () => Promise.resolve());
  if (!client) throw new MessagesError('notRunning');
  return client.messages;
}

/**
 * RevenueHog user-level attribution. One required line at app startup:
 *
 * ```ts
 * RevenueHog.configure();
 * ```
 *
 * No API key: the SDK enrolls the device once per install (App Attest on
 * iOS, Play Integrity on Android) and sends the resulting device token.
 * Where it cannot attest (Expo Go, a simulator) requests go out
 * unattested and the server labels the resulting data unverified.
 * RevenueHog's revenue tracking works entirely server-side without this SDK
 * — install it only for user-level attribution.
 */
export const RevenueHog = {
  /** This SDK's version, sent on every request as `X-RevenueHog-SDK: react-native/<version>`. */
  sdkVersion: SDK_VERSION,

  /** Set up the SDK. Call once at app startup. Never throws. */
  configure(config: RevenueHogConfig = {}): void {
    try {
      stopRunning();
      isUntracked = false;
      offReason = detectAutomatedRun(
        readAutomatedRunSignals(detectAttestModule()),
        config.enableInTests === true
      );
      if (offReason) {
        client = undefined;
        presenter = undefined;
        dormant = new HogClient(config, { stopSwitch });
        messageHub.tell(NO_MESSAGES);
        new Logger(config.logLevel ?? 'warn').warn(automatedRunMessage(offReason));
        return;
      }
      dormant = undefined;
      const created = new HogClient(config, { stopSwitch });
      client = created;
      // What the last client knew, or that there was none.
      messageHub.tell(NO_NEWS);
      running.push(() => created.stop());
      presenter = config.churnSurveyPresenter;
      if (switched !== undefined) void created.setAutomaticEventsEnabled(switched);
      // Before the first request, so it rarely has to wait for the token.
      created.ensureEnrollmentStarted();
      void created.startCapture();
      const inForeground = !tryLaunchedInBackground();
      const checkSurvey =
        config.churnSurveyAutoTrigger !== false ? surveyCheck(created) : undefined;
      const unhookAppState = tryHookAppState((state) => {
        if (state === 'active') {
          // The once-per-UTC-day guard makes every other foreground a no-op.
          void created.sendDailyOpen();
          checkSurvey?.();
        } else {
          renewStoreHooks();
        }
        void created.appStateChanged(state);
      });
      // Without AppState nobody says when the app is left, so no session is counted.
      if (unhookAppState) {
        running.push(unhookAppState);
        // Ahead of the flush, which takes the new session along.
        if (inForeground) void created.appStateChanged('active');
      } else if (inForeground) {
        void created.messages.opened();
      }
      void created.flush();
      // Only the person bringing the app forward counts as an open: a
      // background launch waits for the first 'active' change instead.
      if (inForeground) void created.sendDailyOpen();
      // A session that runs across UTC midnight never comes back from the
      // background, so the new day gets its ping from a timer instead.
      const stopDayRollover = tryStartDayRollover(() => void created.sendDailyOpen());
      if (stopDayRollover) running.push(stopDayRollover);
      checkSurvey?.();
      if (config.autoAttribution !== false) {
        listenToStore(tryHookPurchases(created, new Logger(config.logLevel ?? 'warn')));
      }
      // Also without attribution: a cancelled purchase has nobody to attribute.
      if (created.mayRecord('purchases')) {
        listenToStore(
          tryHookPurchaseErrors((error, source, os) => void created.purchaseError(error, source, os))
        );
      }
    } catch (e) {
      new Logger('error').error(
        `configure failed: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  },

  /**
   * Start the SDK for somebody who must not be tracked, for example a child or a
   * person who said no. Call it instead of `configure()`, at every launch. Never
   * throws.
   *
   * No user, no install ID, no attestation, no automatic events. Once per install
   * it sends the bundle ID and the platform, so that RevenueHog can count how many
   * installs are not tracked. That request names neither the device nor the
   * person, and not the reason.
   *
   * If the SDK is running, it stops: what it has not sent is thrown away, and its
   * IDs and caches are erased from the device. A request that is on its way
   * already arrives. What the server knows from before stays there.
   *
   * Every other call does nothing from then on, and `getInstallId()` rejects.
   * Purchases are not affected. `configure()` starts tracking, with a new install
   * ID.
   *
   * Pass the `storage`, `bundleId`, `baseUrl` and `fetch` that you pass to
   * `configure()`, if any. In a test nothing is sent, as with `configure()`.
   */
  startWithoutTracking(config: UntrackedConfig = {}): void {
    // First of all, so that nothing goes out whatever fails below.
    const previous = client;
    const used = stopSwitch;
    isUntracked = true;
    client = dormant = presenter = undefined;
    messageHub.tell(NO_MESSAGES);
    const stopped = used.stop();
    try {
      stopRunning();
      previous?.leave();
      const native = detectAttestModule();
      offReason = detectAutomatedRun(readAutomatedRunSignals(native), config.enableInTests === true);
      const storage = config.storage ?? detectAsyncStorage();
      const storages = new Set(used.storages);
      // At every launch, because an earlier one may have tracked. A test that
      // never started the SDK has nothing of it.
      if (storage && !(offReason && storages.size === 0)) storages.add(storage);
      const secrets = storages.size > 0 ? secretStorage(native) : undefined;
      const before = erasing;
      erasing = (async () => {
        await before;
        await stopped;
        await Promise.all([...[...storages].map(erase), secrets && eraseKeys(secrets)]);
      })();
      if (offReason) return;
      const log = new Logger(config.logLevel ?? 'warn');
      const device = detectDevice();
      const install = {
        baseUrl: (config.baseUrl ?? 'https://revenuehog.dev').replace(/\/+$/, ''),
        bundleId: config.bundleId ?? device.bundleId,
        platform: device.platform,
        storage,
        fetch: config.fetch ?? ((url, init) => fetch(url, init)),
        log,
      } satisfies UntrackedInstall;
      log.info('started without tracking');
      reporting = reporting.then(() => reportUntracked(install));
    } catch (e) {
      new Logger('error').error(
        `startWithoutTracking failed: ${e instanceof Error ? e.message : String(e)}`
      );
    } finally {
      stopSwitch = new StopSwitch(erasing);
    }
  },

  /**
   * Tell RevenueHog who this user is. Purchases reported before this call
   * (under the persisted anonymous id) are re-attributed to `userId`.
   *
   * One person should have one ID here. Call `reset()` when somebody signs out.
   * A text that is no ID, such as `'null'`, is ignored.
   *
   * If your app also gives an ID to people who have not signed in, pass
   * `isGuest`: `true` with such an ID. When that person signs in, the next ID
   * takes over everything from the guest, and RevenueHog counts one user. The
   * anonymous IDs of RevenueCat and Superwall are recognized without this, and
   * so are the anonymous accounts of Firebase Authentication when your app uses
   * the native Firebase SDK, as `@react-native-firebase/auth` does. When a guest
   * account becomes a real one and keeps its ID, call `identify` with that ID
   * again.
   */
  identify(userId: string, options?: IdentifyOptions): Promise<void> {
    return withClient('identify', (c) => c.identify(userId, undefined, options));
  },

  /** Attach flat string key/values to the current user's profile. */
  setAttributes(attributes: Record<string, string>): Promise<void> {
    return withClient('setAttributes', (c) => c.setAttributes(attributes));
  },

  /**
   * Set typed user properties the dashboard can split by, e.g.
   * `{ cook_frequency: 'daily', sells_on: ['app_store', 'stripe'] }`. Keys
   * follow event-name rules (snake_case, no `rh_`). Values are strings,
   * numbers, booleans or string lists; `null` clears a key. Up to 20 per call
   * and 32 distinct keys per app. Retried and queued offline.
   */
  setUserProperties(properties: UserProperties): Promise<void> {
    return withClient('setUserProperties', (c) => c.setUserProperties(properties));
  },

  /**
   * Link a purchase to the current user. Call from your purchase flow's
   * success handler (e.g. react-native-iap's `purchaseUpdatedListener`)
   * when auto-attribution is off or unavailable.
   */
  attributePurchase(input: AttributePurchaseInput): Promise<void> {
    return withClient('attributePurchase', (c) => c.attributePurchase(input));
  },

  /**
   * Show the churn survey now, through your `churnSurveyPresenter` or, when
   * there is none, the built-in sheet of a mounted `<ChurnSurveyHost />`. Call it
   * right before opening subscription management. Respects the dashboard
   * switch, sampling and the once-per-90-days cap; resolves
   * `{ type: 'notShown' }` when any of them says no. The answer (or the
   * skip) is recorded automatically. Never rejects.
   */
  presentChurnSurvey(options: PresentChurnSurveyOptions = {}): Promise<ChurnSurveyResult> {
    if (!client) {
      if (!isOffOnPurpose()) new Logger('warn').warn('presentChurnSurvey called before configure');
      return Promise.resolve({ type: 'notShown' });
    }
    return presentWith(client, false, options.productId).catch(() => ({ type: 'notShown' as const }));
  },

  /**
   * Tell the SDK that auto-renew is off for a subscription (for example from
   * your iOS renewal info). The survey shows once per cancellation, the first
   * time this is called after auto-renew turned off. Pass
   * `willAutoRenew: true` when it is back on so a later cancel asks again.
   */
  autoRenewChanged(input: {
    originalTransactionId: string;
    productId?: string;
    willAutoRenew: boolean;
  }): Promise<void> {
    return withClient('autoRenewChanged', (c) =>
      autoRenewOff(c, [
        {
          originalId: input.originalTransactionId,
          productId: input.productId,
          willAutoRenew: input.willAutoRenew,
        },
      ]).catch(() => undefined)
    );
  },

  /**
   * This install's id: an uppercase UUID string (for example
   * `6F1C2A9E-1B7D-4E0A-9C3F-2D5B8A7E4C10`), minted on first use and kept
   * across logout and `reset()`. Pass it to StoreKit as `appAccountToken`
   * so App Store notifications join this install. Rejects when called
   * before `configure()` and after `startWithoutTracking()`.
   */
  getInstallId(): Promise<string> {
    // Off in a test, the id is still the real one: it comes from storage and
    // costs no request, so a purchase flow under test keeps working.
    const source = client ?? dormant;
    if (!source) {
      return Promise.reject(
        new Error(
          isUntracked
            ? 'started without tracking, so this install has no ID'
            : 'getInstallId called before configure: call RevenueHog.configure() first'
        )
      );
    }
    return source.installId();
  },

  /** Forget the current user (call on logout); issues a fresh anonymous id. */
  reset(): Promise<void> {
    return withClient('reset', (c) => c.reset());
  },

  /**
   * Send buffered events and retry anything sitting in the offline queue
   * (e.g. on connectivity regained). The SDK does this itself at launch and
   * when the app goes to the background.
   */
  flush(): Promise<void> {
    return withClient('flush', (c) => c.flush());
  },

  /**
   * Record a funnel milestone such as `onboarding_completed`. Names are
   * snake_case, start with a letter, at most 48 characters, and may not
   * start with `rh_` (invalid names are dropped with a warning). Properties
   * are a small flat map (2 KB of JSON at most). Events are persisted and
   * sent in batches of up to 50: when 20 are waiting, about 10 seconds after
   * the first, on `flush()`, when the app goes to the background, and on the
   * next launch. The reserved name
   * `onboarding_step` with `{ step, index }` feeds the onboarding funnel.
   */
  track(name: string, properties?: EventProperties): Promise<void> {
    return withClient('track', (c) => c.track(name, properties));
  },

  /**
   * Switch the events the SDK records by itself on or off, for apps that ask
   * for consent. Remembered across launches. `false` holds from this moment
   * and also throws away what was recorded and not sent yet; events from
   * `track` stay. `true` cannot switch on what `configure()` leaves out. Can be
   * called before `configure()`.
   */
  setAutomaticEventsEnabled(enabled: boolean): Promise<void> {
    switched = enabled;
    return client ? client.setAutomaticEventsEnabled(enabled) : Promise.resolve();
  },

  /**
   * Android: call it right before your app asks for the rating prompt, for
   * example before `requestReview()`. Google tells an app nothing about its
   * prompt; with this call the SDK records whether it came up, and how long it
   * was open. Does nothing on iOS, where the prompt is seen without it.
   */
  reviewPromptRequested(): Promise<void> {
    return withClient('reviewPromptRequested', (c) => c.reviewPromptRequested());
  },

  /**
   * Say which screen is showing, so that the dashboard can tell what people look
   * at and which screen they leave the app from. Counted only with `screens` in
   * `automaticEvents`. Use fixed words of your own, like `'Paywall'` or
   * `'user/[id]'`: never a title a person typed, a name or an ID. The first 30
   * names of a day are counted, each up to 60 characters.
   */
  screen(name: string): Promise<void> {
    return withClient('screen', (c) => c.screen(name));
  },

  /**
   * Record how a sign-in ended. On iOS the SDK sees Sign in with Apple, passkeys
   * and the system's web sign-in by itself, which is what most sign-in libraries
   * use; everywhere else it needs this call. One it saw in the past 30 seconds is
   * not counted again. When it could not tell with whom, it takes `provider` from
   * here.
   */
  signInFinished(provider: SignInProvider, result: SignInResult): Promise<void> {
    return withClient('signInFinished', (c) => c.signInFinished(provider, result));
  },

  /**
   * Record that a notification opened the app. Call it where your app handles the
   * tap. An app with `expo-notifications` does not need it, because the SDK reads
   * that by itself, and neither do the pushes that Firebase shows on Android.
   * Say what you know: `remote` is `true` for a push from a server and `false`
   * for a notification your app scheduled, and `button` is `true` when it was
   * opened with one of its buttons.
   */
  notificationOpened(options?: { remote?: boolean; button?: boolean }): Promise<void> {
    return withClient('notificationOpened', (c) => c.notificationOpened(options));
  },

  /**
   * Call it when a purchase begins, with the store's product ID. Records
   * `rh_purchase_started`. The product also completes a cancelled or failed
   * purchase that is reported without one in the next 30 minutes.
   */
  purchaseStarted(productId: string): Promise<void> {
    renewStoreHooks();
    return withClient('purchaseStarted', (c) => c.purchaseStarted(productId));
  },

  /**
   * Record that the user closed the purchase sheet. Only for purchases made
   * without `expo-iap` and `react-native-iap`, which the SDK listens to itself.
   */
  purchaseCancelled(productId?: string): Promise<void> {
    return withClient('purchaseCancelled', (c) => c.purchaseCancelled(productId));
  },

  /**
   * Record that a purchase failed. Pass the error as you got it: the SDK takes
   * only a reason from it, and records a cancelled purchase as cancelled. Only
   * for purchases made without `expo-iap` and `react-native-iap`.
   */
  purchaseFailed(productId?: string, error?: unknown): Promise<void> {
    return withClient('purchaseFailed', (c) => c.purchaseFailed(productId, error));
  },

  /** Record that restoring purchases worked, or did not. */
  restoreFinished(ok: boolean): Promise<void> {
    return withClient('restoreFinished', (c) =>
      c.recordAutomatic('rh_restore_finished', { ok: Boolean(ok) })
    );
  },

  /**
   * Record that the user went to manage their subscriptions. On iOS links to
   * the App Store's page are seen without it; Apple's own sheet, and Google
   * Play on Android, need this call.
   */
  manageSubscriptionOpened(): Promise<void> {
    return withClient('manageSubscriptionOpened', (c) =>
      c.recordAutomatic('rh_manage_subscription_opened')
    );
  },

  /**
   * Send in-app feedback (bug, idea, question or praise) attributed to the
   * current user, with device context added to `metadata`. Never rejects:
   * resolves `{ status: 'sent', id? }`, `{ status: 'queued' }` (offline; it
   * is persisted and delivered later) or `{ status: 'rejected', reason }`.
   */
  sendFeedback(input: FeedbackInput): Promise<FeedbackResult> {
    if (!client) {
      if (isUntracked) {
        return Promise.resolve({ status: 'rejected', reason: 'started without tracking' });
      }
      if (offReason) return Promise.resolve({ status: 'rejected', reason: 'off for this launch' });
      new Logger('warn').warn('sendFeedback called before configure');
      return Promise.resolve({ status: 'rejected', reason: 'not configured' });
    }
    return client
      .sendFeedback(input)
      .catch((): FeedbackResult => ({ status: 'rejected', reason: 'internal error' }));
  },

  /**
   * Show the messages between the person and your team over whatever is on the
   * screen. Needs `<MessagesHost />` near the root of your app. For your own
   * navigation there is `<MessagesView />`.
   */
  presentMessages(options: MessagesOptions = {}): void {
    void withClient('presentMessages', async () => {
      if (presentInHost(options)) return;
      new Logger('warn').warn('presentMessages needs <MessagesHost /> mounted near the root of the app');
    });
  },

  /**
   * The threads of the person who uses the app, the one with the newest message
   * first. Asks the server. Rejects with a `MessagesError`.
   *
   * They are the ones that were begun on this device, and with a `userHash` (see
   * `identify`) those of the same user on other devices. This call and the next
   * ones are for an app with a screen of its own.
   */
  async messageThreads(): Promise<MessageThread[]> {
    const messages = await messagesOrThrow('messageThreads');
    await messages.askForThreads();
    return (await messages.news()).threads;
  },

  /**
   * The messages of a thread, the oldest first, with the ones that are still on
   * their way. Asks the server for what is new. Rejects with a `MessagesError`.
   */
  async messages(threadId: string): Promise<ThreadMessage[]> {
    return (await messagesOrThrow('messages')).messagesOf(threadId);
  },

  /**
   * Send a message to the team, in a thread or, without one, as the first of a new
   * one. At most 5,000 characters. Never rejects: resolves `{ status: 'sent',
   * threadId }`, `{ status: 'queued', threadId }` or `{ status: 'rejected',
   * reason }`. What cannot be sent now is written down, and the SDK tries again
   * after a moment and whenever the app is opened, for a week.
   */
  async sendMessage(text: string, options?: SendMessageOptions): Promise<SendMessageResult> {
    await withClient('sendMessage', () => Promise.resolve());
    if (!client) return { status: 'rejected', reason: 'the SDK is not running' };
    return client.messages
      .sendMessage(text, options)
      .catch((): SendMessageResult => ({ status: 'rejected', reason: 'internal error' }));
  },

  /**
   * Say that the person has seen everything in a thread. The unread number goes
   * down at once, and the team sees how far they have read.
   */
  markSeen(threadId: string): Promise<void> {
    return withClient('markSeen', (c) => c.messages.markSeen(threadId).catch(() => undefined));
  },

  /**
   * How many messages of the team were never on the screen: `listener` gets the
   * number now and each time it changes. Returns what ends it. In a component,
   * `useUnreadMessages()` is the same.
   *
   * The SDK asks for news when the app is opened, if this person wrote or got an
   * answer in the last 60 days, and while `<MessagesView />` is on the screen. It
   * never touches the badge on the app's icon.
   */
  onUnreadMessages(listener: (count: number) => void): () => void {
    const stop = messageHub.listenToUnread(listener);
    messageHub.use();
    void client?.messages.startUsing();
    return stop;
  },

  /**
   * iOS only: store the Apple Ads attribution token from
   * `AAAttribution.attributionToken()` so RevenueHog can resolve which Apple
   * Ads campaign produced this install. The SDK does not read the token
   * itself; get it from a small native module (see the README)
   * and pass it here once at launch. Sent once per install; later calls are
   * no-ops. Ignored on Android.
   */
  sendAdServicesToken(token: string, options?: AdServicesTokenOptions): Promise<void> {
    return withClient('sendAdServicesToken', (c) => c.sendAdServicesToken(token, options));
  },

  /**
   * Which SKUs this install's paywall should offer for `entitlement`, as an
   * ORDERED list the RevenueHog dashboard controls (and can A/B test)
   * without an app update. Never rejects: fresh cache, then a short network
   * fetch, then stale cache, then your compiled-in `fallback` list — the
   * paywall is the money path and can never come back empty. Call it when
   * the paywall is about to show, render the SKUs in the returned order,
   * and call `paywallShown` once it is on screen.
   */
  paywall(
    entitlement: string,
    fallback: string[],
    options?: PaywallOptions
  ): Promise<Paywall> {
    if (!client) {
      if (!isOffOnPurpose()) {
        new Logger('warn').warn(
          'paywall called before configure, serving the compiled-in fallback'
        );
      }
      return Promise.resolve({
        entitlement,
        skus: fallback.map((productId) => ({ productId, kind: 'unknown' as const })),
        productIds: [...fallback],
        isFallback: true,
      });
    }
    return client.paywall(entitlement, fallback, options);
  },

  /**
   * Report that a paywall actually APPEARED, with the product ids that
   * really rendered (after store product loading). Keeps prefetched-but-
   * never-shown paywalls out of experiment denominators and surfaces a
   * variant whose SKU failed to load as a broken test. No-op outside an
   * experiment.
   */
  paywallShown(paywall: Paywall, rendered: string[]): Promise<void> {
    return withClient('paywallShown', (c) => c.paywallShown(paywall, rendered));
  },
};

export default RevenueHog;
export { HogClient } from './client';
export { memoryStorage } from './storage';
export {
  ChurnSurveyHost,
  ChurnSurveySheet,
  builtInChurnSurveyPresenter,
} from './ChurnSurveySheet';
export type {
  ChurnSurveyElement,
  ChurnSurveyHostProps,
  ChurnSurveySheetProps,
} from './ChurnSurveySheet';
export { churnSurveyLabels } from './churnSurveyLabels';
export type { ChurnSurveyLabels } from './churnSurveyLabels';
export { MessagesHost, MessagesView, useMessages, useUnreadMessages } from './MessagesView';
export type { MessagesColors, MessagesElement, MessagesViewProps } from './MessagesView';
export { MessagesError } from './messages';
export type { MessagesErrorCode } from './messages';
export { validEventName } from './client';
export { AutomaticEvent } from './automaticEvents';
export type {
  AdServicesTokenOptions,
  AttributePurchaseInput,
  EventProperties,
  FeedbackInput,
  FeedbackKind,
  FeedbackResult,
  IdentifyOptions,
  PropertyValue,
  UserProperties,
  ChurnSurvey,
  ChurnSurveyOption,
  ChurnSurveyPresenter,
  ChurnSurveyResult,
  PresentChurnSurveyOptions,
  LogLevel,
  MessagesOptions,
  MessagesStatus,
  MessageState,
  MessageThread,
  Paywall,
  PaywallOptions,
  PaywallSku,
  PaywallSkuKind,
  RevenueHogConfig,
  SendMessageOptions,
  SendMessageResult,
  SignInProvider,
  SignInResult,
  StorageAdapter,
  ThreadMessage,
  UntrackedConfig,
};
