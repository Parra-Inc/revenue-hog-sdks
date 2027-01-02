import { SDK_VERSION } from './version';
import {
  AutomaticEventGate,
  inTurn,
  isAutomatic,
  LAST_OPEN_KEY,
  LAUNCH_TIME,
  SESSIONS,
  trySupportedPlatform,
  WIDGETS,
  type AutomaticEvent,
  type AutomaticEventName,
  type Sighting,
} from './automaticEvents';
import { NativeCapture, type Seen } from './capture';
import { Echoes } from './echoes';
import { uuid } from './ids';
import type { ShortLink } from './links';
import { Logger } from './logger';
import { messageHub, type MessageHub } from './messageHub';
import { ACCESS_KEY_HEADER, Changes, Messages, type Me } from './messages';
import { KeyRing, Outbox, secretStorage } from './messageStore';
import { Openings, type OpeningProcess } from './openings';
import { readOwnPages } from './ownPages';
import {
  cleanProductId,
  isAttempt,
  productOf,
  PurchaseAttempts,
  purchaseOutcome,
  type PurchaseOutcome,
} from './purchaseErrors';
import {
  EVENTS_PATH,
  IDENTIFY_PATH,
  isLogin,
  LINK_TAP_PATH,
  MAX_QUEUED,
  PersistentQueue,
  sameRequest,
} from './queue';
import { deviceEvents } from './reactNative';
import { tryLaunchedInBackground } from './foreground';
import { screenName } from './sessionRecords';
import { SessionTracker, type SessionProcess, type SessionTotals } from './sessions';
import { byteLength, detectAsyncStorage, IdentityStorage, memoryStorage, readJson } from './storage';
import { detectDevice, type DeviceContext } from './device';
import {
  isHash,
  isMadeUp,
  isNobody,
  personBehind,
  SECONDS_FOR_SOON,
  type CurrentUser,
  type Guest,
} from './logins';
import {
  detectRuntimeContext,
  nonEmpty,
  readNativeContext,
  type RuntimeContext,
  withDeadline,
  withSdkHeader,
} from './context';
import { StopSwitch } from './untracked';
import {
  Attestation,
  attestationHeaders,
  detectAttestModule,
  DEVICE_TOKEN_KEY,
  type AttestationOutcome,
  type AttestModule,
} from './attestation';
import {
  inSample,
  isCapped,
  newlyCancelled,
  OTHER_KEY,
  parseSurvey,
  utcDay,
  type ParsedSurvey,
} from './churnSurvey';
import type {
  AdServicesTokenOptions,
  AttributePayload,
  EventProperties,
  PropertyValue,
  UserProperties,
  FeedbackInput,
  FeedbackResult,
  ChurnSurvey,
  ChurnSurveyResult,
  AttributePurchaseInput,
  FetchLike,
  HttpResponse,
  IdentifyOptions,
  IdentifyPayload,
  Paywall,
  PaywallOptions,
  PaywallSku,
  PaywallSkuKind,
  PendingRequest,
  RevenueHogConfig,
  SignInProvider,
  SignInResult,
  StorageAdapter,
} from './types';

const ATTRIBUTE_PATH = '/api/sdk/v1/attribute';
const PAYWALL_PATH = '/api/sdk/v1/paywall';
const IMPRESSION_PATH = '/api/sdk/v1/paywall/impression';
const OPEN_PATH = '/api/sdk/v1/open';
const CHURN_SURVEY_PATH = '/api/sdk/v1/churn-survey';
const CHURN_RESPONSE_PATH = '/api/sdk/v1/churn-survey/response';
const LINK_DOMAINS_PATH = '/api/sdk/v1/links';
const FEEDBACK_PATH = '/api/sdk/v1/feedback';
const PROPERTIES_PATH = '/api/sdk/v1/properties';
const MAX_PROPERTIES_PER_CALL = 20;
const ADSERVICES_PATH = '/api/sdk/v1/adservices';
const EVENT_BUFFER_KEY = 'rh_event_buffer';
const ADSERVICES_SENT_KEY = 'rh_adservices_sent';
const INSTALL_SOURCE_KEY = 'rh_install_source';
const MAX_BATCH = 50;
const BATCH_THRESHOLD = 20;
const MAX_BUFFERED = 1000;
const MAX_PROPERTIES_JSON = 2048;
const MAX_FEEDBACK_MESSAGE = 5000;
const MAX_FEEDBACK_JSON = 8192;
/** Longest a login waits for requests that carry the ID from before it. */
const LONGEST_LANDING = 10_000;
const EVENT_NAME_RE = /^[a-z][a-z0-9_]*$/;
const MAX_ATTEMPTS = 3;
const PAYWALL_CACHE_KEY = 'rh_paywall_cache';
const USER_KEY = 'rh_user_id';
const ANON_KEY = 'rh_anon_id';
const GUEST_KEY = 'rh_guest';
const HASH_KEY = 'rh_user_hash';
const EARLIER_IDS_KEY = 'rh_earlier_ids';
const LOGINS_KEY = 'rh_logins';
const PURCHASES_KEY = 'rh_purchases';
/** Earlier IDs that are kept at most. */
const MAX_REMEMBERED = 20;
/** Logins that are kept at most. Each one that goes makes two users of one person. */
const MAX_LOGINS = 100;
/** By transaction. The app reported them, and neither the server nor the queue has them yet. */
type NotedPurchases = Record<string, Omit<AttributePurchaseInput, 'originalTransactionId'>>;
const SIGN_IN_PROVIDERS: readonly SignInProvider[] = [
  'google',
  'apple',
  'facebook',
  'microsoft',
  'github',
  'x',
  'discord',
  'passkey',
  'other',
];
const SIGN_IN_RESULTS: readonly SignInResult[] = ['finished', 'cancelled', 'failed'];
const SIGN_IN = 'rh_sign_in_finished';
const LINK = 'rh_opened_from_link';
const LINK_DOMAINS_KEY = 'rh_link_domains';
/** Short links on a new domain count a day later at the latest. */
const LINK_DOMAINS_LAST_MS = 86_400_000;

export interface ClientSeams {
  /** What ends this client when nothing may be tracked any more. */
  stopSwitch?: StopSwitch;
  device?: DeviceContext;
  /** ms before retry n (0-indexed). Tests inject `() => 0`. */
  backoffMs?: (attempt: number) => number;
  /** Deadline for the paywall fetch (the money path resolves fast). */
  paywallTimeoutMs?: number;
  /** Wall clock in ms. Tests inject a fixed one. */
  now?: () => number;
  /** How long a tracked event may wait before its batch goes out. Negative disables the timer. */
  eventFlushDelayMs?: number;
  /** The attestation native module. Tests inject a fake, or `null` for a binary without it. */
  attestModule?: AttestModule | null;
  /** Longest a request waits for enrollment before going out unattested. */
  enrollmentWaitMs?: number;
  /** Time zone and framework versions for the open ping. Tests inject fixed ones. */
  runtimeContext?: () => RuntimeContext;
  /** Longest the open ping waits for the native context before going without it. */
  nativeContextWaitMs?: number;
  /** What sessions share between two `configure()` calls. Tests start with a new one. */
  sessionProcess?: SessionProcess;
  /** The same for what opened the app. */
  openingProcess?: OpeningProcess;
  /** What the screen with the messages listens to. Tests start with a new one. */
  messageHub?: MessageHub;
  /** Whether the app is in front. Tests say it themselves. */
  isForeground?: () => boolean;
}

/** An event of the app or of the SDK itself, persisted until the server or the queue has it. */
interface BufferedEvent {
  /** The server stores each id once. Events stored before 0.11.0 get theirs in `flushEvents`. */
  id: string;
  name: string;
  properties?: EventProperties;
  /** epoch ms */
  at: number;
  appUserId: string;
}

/** A login as it is written down: what the server hears, and what this device remembers. */
interface Login {
  request: IdentifyPayload;
  guest?: Guest;
}

/** snake_case, starts with a letter, max 48 chars, `rh_` reserved. */
export function validEventName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (!name || name.length > 48 || name.startsWith('rh_') || !EVENT_NAME_RE.test(name)) return null;
  return name;
}

declare const __DEV__: boolean | undefined;

/** One cached paywall answer, persisted per entitlement. */
interface CachedPaywall {
  entitlement: string;
  skus: PaywallSku[];
  experimentId?: string;
  variantKey?: string;
  ttlSeconds: number;
  fetchedAt: number;
  appUserId: string;
}

function fallbackPaywall(entitlement: string, productIds: string[]): Paywall {
  return {
    entitlement,
    skus: productIds.map((productId) => ({ productId, kind: 'unknown' as const })),
    productIds: [...productIds],
    isFallback: true,
  };
}

/**
 * What a request sends. Events come as a function that is asked right before
 * every attempt, because somebody can say no while a request waits. It answers
 * null when nothing is left to send.
 */
type Body = string | (() => string | null);

/**
 * How often somebody has said no to automatic events, whichever client heard
 * it. What was recorded before the last time never goes out, also when a yes
 * follows while it is still on its way to storage or to the server.
 */
let refusals = 0;

export class HogClient {
  private readonly baseUrl: string;
  private readonly storage: StorageAdapter;
  /** For everything that belongs to the current user. */
  private readonly identity: IdentityStorage;
  private readonly queue: PersistentQueue;
  private readonly fetchFn: FetchLike;
  private readonly log: Logger;
  private readonly device: DeviceContext;
  private readonly backoffMs: (attempt: number) => number;
  private readonly paywallTimeoutMs: number;
  private readonly storeEnvironment?: string;
  private readonly now: () => number;
  private readonly eventFlushDelayMs: number;
  private eventTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly attestation: Attestation;
  private readonly enrollmentWaitMs: number;
  private enrollment: Promise<void> | undefined;
  /** `Date.now()` past which requests stop waiting for the enrollment under way. */
  private enrollmentDeadline = 0;
  private attestationOutcome: AttestationOutcome | undefined;
  private reenrolledAfter401 = false;
  private readonly runtimeContext: () => RuntimeContext;
  private readonly nativeContextWaitMs: number;
  /** Where the app was installed from, as the last open found it. */
  private installSource?: string;
  private readonly nativeModule: () => AttestModule | undefined;
  private readonly gate: AutomaticEventGate;
  private readonly sessions: SessionTracker;
  private readonly capture: NativeCapture;
  private readonly openings: Openings;
  private readonly purchases = new PurchaseAttempts();
  private readonly signIns = new Echoes();
  /** When the current user ID came, if it came in this launch. */
  private loggedInAt: number | undefined;
  /**
   * Logins the server has not heard of. Storage has them too, in case the app
   * ends. Undefined until storage was read.
   */
  private logins: Login[] | undefined;
  /** Purchases that this launch was told of and that wait for their turn. */
  private readonly purchasesAhead = new Set<string>();
  /** Set while the anonymous id is looked up or made, so that everyone who asks gets the same one. */
  private anonIdLookup: Promise<string> | undefined;
  /** The same for the install ID. */
  private installIdLookup: Promise<string> | undefined;
  /** Messages between the person and the team. */
  readonly messages: Messages;
  /** The user ID is being replaced. */
  private readonly handover = new Changes();
  /** Calls of `identify` and `reset` whose turn has not come. */
  private readonly comingLogins = new Changes();
  /** The keys that the current ID had on this device before it came. Another ID right after it leaves them there. */
  private earlierKeys: ReadonlySet<string> = new Set();
  /** serializes all operations so identify/attribute keep their order */
  private ops: Promise<void> = Promise.resolve();

  constructor(config: RevenueHogConfig = {}, seams: ClientSeams = {}) {
    this.baseUrl = (config.baseUrl ?? 'https://revenuehog.dev').replace(/\/+$/, '');
    const stopSwitch = seams.stopSwitch ?? new StopSwitch();
    const ownStorage = config.storage ?? detectAsyncStorage();
    this.storage = stopSwitch.storage(ownStorage ?? memoryStorage());
    this.identity = new IdentityStorage(this.storage);
    this.queue = new PersistentQueue(this.storage);
    // Every request, attestation included, carries the SDK header.
    this.fetchFn = withSdkHeader(
      stopSwitch.fetch(config.fetch ?? ((url, init) => fetch(url, init)))
    );
    this.log = new Logger(config.logLevel ?? 'warn');
    this.device = seams.device ?? detectDevice();
    if (config.bundleId) this.device.bundleId = config.bundleId;
    this.backoffMs = seams.backoffMs ?? ((attempt) => 500 * 2 ** attempt);
    this.paywallTimeoutMs = seams.paywallTimeoutMs ?? 2500;
    this.storeEnvironment = config.storeEnvironment;
    this.now = seams.now ?? (() => Date.now());
    this.eventFlushDelayMs = seams.eventFlushDelayMs ?? 10_000;
    if (!this.device.bundleId) {
      this.log.warn(
        'bundleId not detected — pass { bundleId } to configure() ' +
          '(or install expo-application / react-native-device-info)'
      );
    }
    this.enrollmentWaitMs = seams.enrollmentWaitMs ?? 10_000;
    this.runtimeContext = seams.runtimeContext ?? detectRuntimeContext;
    this.nativeContextWaitMs = seams.nativeContextWaitMs ?? 1000;
    const attestModule = seams.attestModule;
    this.nativeModule = () =>
      attestModule === undefined ? detectAttestModule() : attestModule ?? undefined;
    this.attestation = new Attestation({
      module: () => (attestModule === undefined ? detectAttestModule() : attestModule ?? undefined),
      fetch: this.fetchFn,
      baseUrl: this.baseUrl,
      platform: this.device.platform,
      bundleId: this.device.bundleId,
      installId: () => this.installId(),
      storage: this.storage,
      log: this.log,
      now: this.now,
      backoff: (attempt) => sleep(this.backoffMs(attempt)),
    });
    this.gate = new AutomaticEventGate({
      enabled: config.enableAutomaticEvents,
      events: config.automaticEvents,
      storage: this.storage,
      now: this.now,
      supported: () => this.recordsHere(),
    });
    this.sessions = new SessionTracker({
      storage: this.storage,
      now: this.now,
      log: this.log,
      gate: this.gate,
      appUserId: () => this.appUserId(),
      isReload: () => this.capture.isReload,
      process: seams.sessionProcess,
    });
    const { pages, ignored } = readOwnPages(config.ownPages);
    for (const page of ignored) {
      this.log.warn(`ownPages: "${page}" is no page, or one too many, ignored`);
    }
    this.capture = new NativeCapture({
      module: this.nativeModule,
      events: deviceEvents,
      storage: this.storage,
      gate: this.gate,
      configuredAt: this.now(),
      methodWrapping: config.enableMethodWrapping !== false,
      ownPages: pages,
      log: this.log,
      report: (seen) => this.seen(seen),
      isAndroid: this.device.platform === 'android',
      moved: (state, at) => void this.appMoved(state, at),
    });
    this.openings = new Openings({
      gate: this.gate,
      now: this.now,
      log: this.log,
      os: this.device.platform,
      native: this.capture,
      record: (name, properties, at, sighting, short) =>
        void this.recordAutomatic(name, properties, at, sighting, short),
      process: seams.openingProcess,
    });
    // Without a storage nobody who has not signed in is the same person at the
    // next launch, so an answer would find nobody.
    const secrets = ownStorage && secretStorage(this.nativeModule());
    this.messages = new Messages(
      {
        device: this.device,
        log: this.log,
        now: this.now,
        me: () => this.me(),
        post: (path, body, keys) => this.exchange(path, body, keys),
        isForeground: seams.isForeground ?? (() => !tryLaunchedInBackground()),
        handover: this.handover,
        logins: this.comingLogins,
      },
      seams.messageHub ?? messageHub,
      secrets && new KeyRing(stopSwitch.guard(secrets), secrets.newKey),
      new Outbox(this.storage)
    );
  }

  /** `configure()` runs again, and another client takes over. */
  stop(): void {
    this.clearEventTimer();
    this.gate.stop();
    this.capture.stop();
    this.openings.stop();
    this.messages.stop();
    void this.sessions.stop();
  }

  /** Nothing may be tracked any more. The switch of this client was used already. */
  leave(): void {
    this.messages.leave();
    this.stop();
    void this.sessions.end().catch(() => undefined);
  }

  /** Begins to look out for the automatic events that are allowed. Never rejects. */
  startCapture(): Promise<void> {
    this.openings.start();
    return this.capture.update();
  }

  /**
   * Starts device enrollment (App Attest on iOS, Play Integrity on Android)
   * unless it is under way or has resolved. Called once from `configure()`;
   * the first request starts it otherwise.
   */
  ensureEnrollmentStarted(): void {
    if (this.enrollment || this.attestationOutcome) return;
    this.enrollmentDeadline = Date.now() + this.enrollmentWaitMs;
    this.enrollment = this.attestation
      .enroll()
      .catch((): AttestationOutcome => ({ unattested: 'enroll-failed' }))
      .then((outcome) => {
        // Storage did not answer. It may when the next request asks.
        if ('unattested' in outcome && outcome.unattested === 'pending') this.enrollment = undefined;
        else this.attestationOutcome = outcome;
      });
  }

  /** Enqueue an operation; never rejects. */
  private run(work: () => Promise<void>): Promise<void> {
    this.ops = this.ops.then(work).catch((e) => this.swallow(e));
    return this.ops;
  }

  private swallow(e: unknown): void {
    this.log.error(`swallowed: ${e instanceof Error ? e.message : String(e)}`);
  }

  identify(userId: string, attributes?: Record<string, string>, options?: IdentifyOptions): Promise<void> {
    const id = String(userId ?? '').trim();
    const isGuest = options?.isGuest;
    const hash = String(options?.userHash ?? '').trim();
    const userHash = isHash(hash) ? hash : undefined;
    if (!userHash && options?.userHash != null) {
      this.log.warn('identify: userHash ignored, it has to be an HMAC-SHA256 in hex (64 characters)');
    }
    // Now, not when its turn comes: Firebase only knows who is signed in at the
    // moment, and two IDs in one go are one person.
    const at = this.now();
    const found = typeof isGuest === 'boolean' ? undefined : this.guestAccount(id);
    const isHere = this.expectLogin(id);
    return this.run(async () => {
      let guest: Guest | undefined;
      if (typeof isGuest === 'boolean') guest = isGuest ? 'yes' : 'no';
      else if ((await found) || isMadeUp(id)) guest = 'found';
      await this.logIn(id, guest, userHash, at, isHere, attributes);
    }).finally(isHere);
  }

  /**
   * A message that is written from now on belongs to whoever comes with this call,
   * also while the call waits behind a slow request. Most apps name the same user
   * at every launch, and nobody waits for that. Returns what says that they are here.
   */
  private expectLogin(id?: string): () => void {
    const isNext = this.comingLogins.isUnderway;
    const isHere = this.comingLogins.begin();
    if (id && !isNext) {
      void this.identity
        .getItem(USER_KEY)
        .then((current) => {
          if (current === id) isHere();
        })
        .catch(() => undefined);
    }
    return isHere;
  }

  setAttributes(attributes: Record<string, string>): Promise<void> {
    return this.run(async () => {
      await this.send(IDENTIFY_PATH, await this.currentUserPayload(attributes));
    });
  }

  setUserProperties(properties: UserProperties): Promise<void> {
    return this.run(async () => {
      if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return;
      const clean: Record<string, PropertyValue> = {};
      for (const [rawKey, value] of Object.entries(properties)) {
        const key = validEventName(rawKey);
        if (!key) {
          this.log.warn(
            `setUserProperties: invalid key "${rawKey}" (snake_case, max 48 chars, no rh_ prefix), dropped`
          );
          continue;
        }
        clean[key] = value === undefined ? null : value;
      }
      const count = Object.keys(clean).length;
      if (count === 0) return;
      if (count > MAX_PROPERTIES_PER_CALL) {
        this.log.warn(
          `setUserProperties: more than ${MAX_PROPERTIES_PER_CALL} properties, the server keeps the first ${MAX_PROPERTIES_PER_CALL}`
        );
      }
      await this.send(PROPERTIES_PATH, {
        appUserId: await this.appUserId(),
        bundleId: this.device.bundleId,
        platform: this.device.platform,
        userHash: await this.userHash(),
        properties: clean,
      });
    });
  }

  attributePurchase(input: AttributePurchaseInput): Promise<void> {
    this.purchases.close();
    // Its turn can take a while to come, and the app may end before that.
    const noted = this.notePurchase(input);
    return this.run(async () => {
      await noted;
      this.purchasesAhead.delete(input?.originalTransactionId?.trim());
      await this.attributeNow(input);
    });
  }

  reset(): Promise<void> {
    const isHere = this.expectLogin();
    return this.run(async () => {
      await this.startOver();
      this.log.info('reset, new anonymous id issued');
      void this.messages.changedHands();
    }).finally(isHere);
  }

  /** Sends buffered events, then replays the offline queue. */
  flush(): Promise<void> {
    return this.run(async () => {
      await this.identity.tryAgain();
      // The app ended in the middle of a login.
      await this.sendLogins();
      if (await this.flushEvents()) await this.flushQueue();
      await this.finishPurchases();
    });
  }

  /**
   * Buffers a signpost event. Batches (max 50) go out when 20 are waiting,
   * after `eventFlushDelayMs`, on `flush()`, when the app goes to the
   * background and on the next launch.
   */
  track(name: string, properties?: EventProperties): Promise<void> {
    // Now, not when its turn comes: a request may be on its way.
    const at = this.now();
    return this.run(async () => {
      const valid = validEventName(name);
      if (!valid) {
        this.log.warn(
          `track: invalid event name "${String(name)}" (snake_case, max 48 chars, no rh_ prefix), dropped`
        );
        return;
      }
      let props: EventProperties | undefined =
        properties && typeof properties === 'object' && !Array.isArray(properties)
          ? properties
          : undefined;
      if (props && byteLength(props) > MAX_PROPERTIES_JSON) {
        this.log.warn(`track(${valid}): properties over ${MAX_PROPERTIES_JSON} bytes, sent without them`);
        props = undefined;
      }
      await this.bufferEvent(valid, props, at);
    });
  }

  /** Whether `configure()` left this group of automatic events on. */
  mayRecord(group: AutomaticEvent): boolean {
    return this.gate.configures(group);
  }

  /**
   * Records something the SDK noticed by itself, if every switch allows it and
   * its limits are not used up. A `sighting` tells whether it is known already,
   * and `short` which short link it was, if it was one. Never rejects.
   */
  recordAutomatic(
    name: AutomaticEventName,
    properties?: EventProperties,
    at: number = this.now(),
    sighting?: Sighting,
    short?: ShortLink
  ): Promise<void> {
    // Asked now and when its turn comes: what happened while it was off stays
    // unrecorded, also when somebody switches it on in between.
    if (this.gate.forbids(name)) return Promise.resolve();
    const since = refusals;
    return this.run(async () => {
      if (!(await this.gate.admit(name, at, sighting))) return;
      this.log.debug(`recorded ${name}`);
      await this.bufferEvent(name, properties, at, since);
      // Nothing waits for the list of domains.
      if (short) void this.countTap(short, at, since);
    });
  }

  /**
   * iOS opens the app for one of its own short links without asking the
   * browser, and Android may, so the server only hears of the tap from here.
   * Any other link stays on the phone. Never rejects.
   */
  private async countTap({ host, key, clickId }: ShortLink, at: number, since: number): Promise<void> {
    const domains = await this.linkDomains();
    if (!domains.includes(host)) return;
    await this.run(async () => {
      if (!this.maySend(LINK, since)) return;
      await this.recallInstallSource();
      const environment = this.paywallEnvironment();
      await this.send(LINK_TAP_PATH, {
        bundleId: this.device.bundleId ?? 'unknown',
        platform: this.device.platform,
        host,
        key,
        // The server counts a tap once, however often it hears of it.
        id: uuid(),
        openedAt: new Date(at).toISOString(),
        ...(clickId ? { clickId } : {}),
        ...(environment ? { environment } : {}),
        ...(this.installSource ? { installSource: this.installSource } : {}),
        ...(this.device.deviceModel ? { deviceModel: this.device.deviceModel } : {}),
      });
    });
  }

  /**
   * The domains whose links open this app. Asked for when a web link opened it,
   * at most once a day, so an app without such links never asks. Without an
   * answer the last one counts. Never rejects.
   */
  private async linkDomains(): Promise<unknown[]> {
    type Stored = { at?: unknown; domains?: unknown } | null | undefined;
    const { at, domains: known } = ((await readJson(this.storage, LINK_DOMAINS_KEY)) as Stored) ?? {};
    const isFresh = typeof at === 'number' && Math.abs(this.now() - at) < LINK_DOMAINS_LAST_MS;
    const domains = isFresh ? undefined : (await this.ask(LINK_DOMAINS_PATH))?.domains;
    if (!Array.isArray(domains)) return Array.isArray(known) ? known : [];
    try {
      await this.storage.setItem(LINK_DOMAINS_KEY, JSON.stringify({ at: this.now(), domains }));
    } catch {
      // it is asked for again then
    }
    return domains;
  }

  private seen(seen: Seen): void {
    const { name, properties = {}, at } = seen;
    if (name === WIDGETS) void this.sessions.widgets(properties.count);
    else if (name === LAUNCH_TIME) void this.sessions.launched(properties.ms);
    else if (name === SIGN_IN) void this.signInEnded(properties, 'sdk', at);
    else if (name === 'rh_notification_opened' || name === 'rh_opened_from_link') {
      void this.openings.seen(seen);
    } else void this.recordAutomatic(name as AutomaticEventName, properties, at);
    const isPageOrApp = properties.kind === 'web' || properties.kind === 'app';
    if (name === 'rh_outside_link_opened' && isPageOrApp) this.openings.leftForLink(at);
  }

  /**
   * Switches automatic events on or off at run time, for consent. Holds from
   * this moment on and is remembered. Switching off also throws away what was
   * recorded and not sent yet. `configure()` decides which ones there are, so
   * this cannot switch on what is off there.
   */
  setAutomaticEventsEnabled(enabled: boolean): Promise<void> {
    const on = Boolean(enabled);
    if (!on) refusals++;
    const stored = this.gate.setEnabled(on);
    const dropped = on ? undefined : this.dropAutomatic();
    const sessions = on ? this.sessions.switched() : this.sessions.discard();
    const opened = this.openings.switched();
    const captured = this.capture.update();
    return this.run(async () => {
      await Promise.all([stored, dropped, sessions, opened, captured]);
    });
  }

  /**
   * What AppState says about the app: `active`, `inactive` or `background`. On
   * Android it also says `background` behind a purchase sheet or a permission
   * question, so it is not listened to once the native module is heard.
   */
  appStateChanged(state: string): Promise<void> {
    const { followsApp } = this.capture;
    // Only finds something to do when storage could not be read before: a phone
    // that was locked while the app started in the background, for example.
    if (state === 'active') void this.capture.update();
    const moved = followsApp ? Promise.resolve() : this.appMoved(state);
    // Also when nobody has left: Android says it after a tap on a banner above the app.
    if (state === 'active') {
      void this.openings.becameActive();
      void this.messages.opened();
    }
    return moved;
  }

  /** The app was left or came back. Leaving sends what is waiting, because it may not come back. */
  private appMoved(state: string, at: number = this.now()): Promise<void> {
    this.openings.appState(state);
    const counted = this.sessions.appState(state, at);
    if (state === 'active') void this.run(() => this.lookAgainAtGuest());
    // JavaScript can be stopped at any moment in the background, so the
    // session is stored before anything is sent.
    return state === 'background' ? counted.then(() => this.flush()) : counted;
  }

  /**
   * Android: the app is about to ask Google for the rating prompt, which tells
   * nobody whether it came. Nothing to do on iOS, where the system shows it.
   */
  reviewPromptRequested(): Promise<void> {
    if (this.device.platform === 'android') this.capture.reviewPromptRequested();
    return Promise.resolve();
  }

  /** The app shows this screen now. Counted in the session totals, when the app asked for `screens`. */
  screen(name: string): Promise<void> {
    const clean = screenName(name);
    if (!clean) {
      this.log.warn('screen called without a name, ignored');
      return Promise.resolve();
    }
    return this.sessions.screen(clean);
  }

  /** A sign-in ended, says the app. `other` stands for a provider that has no name here. */
  signInFinished(provider: SignInProvider, result: SignInResult): Promise<void> {
    if (!SIGN_IN_RESULTS.includes(result)) {
      this.log.warn(`signInFinished ignored: the result has to be one of ${SIGN_IN_RESULTS.join(', ')}`);
      return Promise.resolve();
    }
    const known = SIGN_IN_PROVIDERS.includes(provider) ? provider : 'other';
    return this.signInEnded({ provider: known, result }, 'app', this.now());
  }

  private signInEnded(
    properties: EventProperties,
    by: 'sdk' | 'app',
    at: number
  ): Promise<void> {
    if (this.gate.forbids(SIGN_IN)) return Promise.resolve();
    // Behind the page of a sign-in service, for example, the SDK cannot tell who it was.
    const provider = properties.provider === 'other' ? undefined : String(properties.provider);
    const told = this.signIns.echoOf(String(properties.result), by, at, provider);
    if (!told) return this.recordAutomatic(SIGN_IN, properties, at);
    // The app knows.
    return by === 'app' && provider && !told.about ? this.nameSignIn(told.at, provider) : Promise.resolve();
  }

  /** Only one that is still in the buffer. Once it is on its way, it stays as it is. */
  private nameSignIn(at: number, provider: string): Promise<void> {
    return this.run(() =>
      inTurn(async () => {
        const waiting = (await this.eventBuffer()) ?? [];
        const one = waiting.find(
          (event) => event.name === SIGN_IN && event.at === at && event.properties?.provider === 'other'
        );
        if (!one) return;
        one.properties = { ...one.properties, provider };
        await this.saveEventBuffer(waiting);
      })
    );
  }

  /** A notification opened the app, says the app. */
  notificationOpened(options?: { remote?: boolean; button?: boolean }): Promise<void> {
    return this.openings.notificationOpened(options?.remote, options?.button);
  }

  purchaseStarted(productId?: string): Promise<void> {
    const at = this.now();
    const product = cleanProductId(productId);
    this.purchases.start(product, at);
    return this.recordAutomatic('rh_purchase_started', product ? { product } : undefined, at);
  }

  purchaseCancelled(productId?: string): Promise<void> {
    return this.purchaseEnded('cancelled', cleanProductId(productId), 'app');
  }

  /** `error` is whatever the purchase threw. One that says it was cancelled is recorded as that. */
  purchaseFailed(productId?: string, error?: unknown): Promise<void> {
    const product = cleanProductId(productId) ?? productOf(error);
    return this.purchaseEnded(purchaseOutcome(error), product, 'app');
  }

  /** An error that the listener of the store library `source` was given. */
  purchaseError(error: unknown, source: string, os: string | undefined): Promise<void> {
    if (!isAttempt(error, os, this.purchases.isOpen(this.now()))) return Promise.resolve();
    return this.purchaseEnded(purchaseOutcome(error), productOf(error), source);
  }

  private purchaseEnded(
    outcome: PurchaseOutcome,
    product: string | undefined,
    source: string
  ): Promise<void> {
    if (outcome === 'none') return Promise.resolve();
    const at = this.now();
    const purchase = this.purchases.end(product, source, at);
    if (!purchase) return Promise.resolve();
    return outcome === 'cancelled'
      ? this.recordAutomatic('rh_purchase_cancelled', purchase, at)
      : this.recordAutomatic('rh_purchase_failed', { ...purchase, reason: outcome }, at);
  }

  /**
   * Sends in-app feedback attributed to the current user, with device
   * context merged into `metadata`. Never rejects.
   */
  sendFeedback(input: FeedbackInput): Promise<FeedbackResult> {
    let result: FeedbackResult = { status: 'rejected', reason: 'internal error' };
    return this.run(async () => {
      result = await this.sendFeedbackNow(input);
    }).then(() => result);
  }

  /**
   * Stores the Apple Ads AdServices token for this install. Sent once per
   * install; later calls are no-ops. iOS only.
   */
  sendAdServicesToken(token: string, options: AdServicesTokenOptions = {}): Promise<void> {
    return this.run(async () => {
      const trimmed = typeof token === 'string' ? token.trim() : '';
      if (!trimmed) {
        this.log.warn('sendAdServicesToken called with an empty token, ignored');
        return;
      }
      if (this.device.platform !== 'ios') {
        this.log.warn('sendAdServicesToken is iOS only (Apple Ads), ignored');
        return;
      }
      if ((await this.storage.getItem(ADSERVICES_SENT_KEY)) === '1') {
        this.log.debug('AdServices token already sent for this install, skipped');
        return;
      }
      // Already waiting in the queue: flushQueue sets the flag when it lands.
      // If the queue later drops it, the flag stays unset and a later call
      // sends the token again.
      if ((await this.queue.load())?.some((p) => p.path === ADSERVICES_PATH)) {
        this.log.debug('AdServices token already queued, skipped');
        return;
      }
      const appVersion = options.appVersion ?? this.device.appVersion;
      const body = JSON.stringify({
        bundleId: this.device.bundleId ?? 'unknown',
        platform: this.device.platform,
        installId: await this.installId(),
        token: trimmed,
        environment: options.environment ?? this.adServicesEnvironment(),
        ...(appVersion ? { appVersion } : {}),
        ...(options.storefront ? { storefront: options.storefront } : {}),
      });
      // The flag is set only once the server answered (2xx, or a permanent
      // rejection it will never accept).
      if (await this.deliver(ADSERVICES_PATH, body, MAX_ATTEMPTS)) {
        await this.storage.setItem(ADSERVICES_SENT_KEY, '1');
        await this.flushQueue();
      } else {
        await this.enqueue(ADSERVICES_PATH, body);
      }
    });
  }

  /**
   * Which SKUs this install's paywall should offer, as an ORDERED list the
   * dashboard controls (and can A/B test). Never rejects and never blocks
   * long: fresh cache, then a short network fetch, then stale cache, then
   * the compiled-in `fallback`. Deliberately NOT serialized behind
   * identify/attribute — the money path must not wait for a queue flush.
   */
  async paywall(
    entitlement: string,
    fallback: string[],
    options: PaywallOptions = {}
  ): Promise<Paywall> {
    try {
      return await this.paywallNow(entitlement.trim(), fallback, options);
    } catch (e) {
      this.log.error(
        `paywall failed: ${e instanceof Error ? e.message : String(e)}`
      );
      return fallbackPaywall(entitlement, fallback);
    }
  }

  /**
   * Reports that a paywall actually APPEARED, with the product ids that
   * really rendered. Fetching assigns; impressions expose. No-op outside
   * an experiment. Best-effort and never queued (a replayed impression
   * would count an exposure that may never have happened).
   */
  async paywallShown(paywall: Paywall, rendered: string[]): Promise<void> {
    try {
      if (!paywall.experimentId || paywall.isPreview) return;
      const body = JSON.stringify({
        bundleId: this.device.bundleId ?? 'unknown',
        experimentId: paywall.experimentId,
        installId: await this.installId(),
        platform: this.device.platform,
        renderedSkus: rendered.slice(0, 50),
      });
      await this.deliver(IMPRESSION_PATH, body, 2);
    } catch (e) {
      this.log.debug(
        `paywallShown failed: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  /**
   * One `POST /api/sdk/v1/open` per device per UTC day (and one more after
   * an app or SDK update that day), under the current app user id
   * (anonymous before login). The server creates the user on
   * first open and records the day as active. Called each time the app
   * returns to the foreground, and at launch unless the app was started in
   * the background, so a session resumed on a new day still counts and a
   * background launch does not. Carries the app version and, when known, the store
   * environment, which keeps dev and TestFlight opens out of production user
   * counts. Best-effort, never queued: a missed day retries on the next
   * launch or foreground.
   */
  sendDailyOpen(): Promise<void> {
    return this.run(async () => {
      const today = openKey(utcDay(this.now()), this.device);
      if ((await this.storage.getItem(LAST_OPEN_KEY)) === today) {
        this.log.debug('open already sent today, skipped');
        return;
      }
      const context = await this.openContext();
      const body = JSON.stringify({
        ...(await this.userWithProof()),
        bundleId: this.device.bundleId ?? 'unknown',
        platform: this.device.platform,
        ...(this.device.osVersion ? { osVersion: this.device.osVersion } : {}),
        ...(this.device.deviceModel ? { deviceModel: this.device.deviceModel } : {}),
        ...(this.device.locale ? { locale: this.device.locale } : {}),
        ...(this.device.appVersion ? { appVersion: this.device.appVersion } : {}),
        ...(this.paywallEnvironment() ? { environment: this.paywallEnvironment() } : {}),
        ...context,
        ...(await this.withInstall()),
      });
      if (await this.deliver(OPEN_PATH, body, 2)) {
        await this.storage.setItem(LAST_OPEN_KEY, today);
      }
      await this.keepInstallSource(context.installSource);
    });
  }

  /**
   * The churn survey for this user, or null when it should not show: none
   * configured, disabled, outside the sample, or shown on this device inside
   * the frequency cap (90 days by default). `automatic` also requires the
   * dashboard's "Ask when auto-renew turns off" switch.
   */
  async churnSurvey(automatic = false): Promise<ChurnSurvey | null> {
    try {
      const answer = await this.fetchChurnSurvey();
      if (!answer) return null;
      const parsed: ParsedSurvey | null = parseSurvey(answer.survey);
      if (!parsed) return null;
      if (typeof answer.show === 'boolean') {
        if (!answer.show) {
          this.log.debug(`churn survey not shown: ${String(answer.reason ?? 'server said no')}`);
          return null;
        }
      } else if (!inSample(parsed.sampleRate, await this.appUserId())) {
        return null;
      }
      if (automatic && !parsed.autoRenewTrigger) return null;
      const last = Number(await this.storage.getItem('rh_churn_shown_at'));
      if (isCapped(Number.isFinite(last) && last > 0 ? last : null, this.now(), parsed.maxPerUserDays)) {
        this.log.debug('churn survey shown recently on this device, skipped');
        return null;
      }
      return parsed.survey;
    } catch (e) {
      this.log.debug(`churnSurvey failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** Stamps the local frequency cap. Called as the survey appears. */
  async churnSurveyShown(): Promise<void> {
    await this.storage.setItem('rh_churn_shown_at', String(this.now()));
  }

  /** Records the answer or the skip. Queued and retried like identify. */
  submitChurnSurvey(
    survey: ChurnSurvey,
    result: ChurnSurveyResult,
    productId?: string
  ): Promise<void> {
    return this.run(async () => {
      if (result.type === 'notShown') return;
      let answer: Record<string, unknown>;
      if (result.type === 'option' && result.key !== OTHER_KEY) answer = { optionKey: result.key };
      else if (result.type === 'other' && result.text.trim()) {
        answer = { otherText: result.text.trim().slice(0, 1000) };
      } else answer = { skipped: true };
      // Only with an answer, and only when the survey allows it: the server
      // rejects additional info on a survey that has it turned off.
      const extra = 'additionalInfo' in result ? result.additionalInfo?.trim() : undefined;
      if (survey.allowAdditionalInfo && !answer.skipped && extra) {
        answer.additionalInfo = extra.slice(0, 1000);
      }
      await this.send(CHURN_RESPONSE_PATH, {
        bundleId: this.device.bundleId ?? 'unknown',
        platform: this.device.platform,
        appUserId: await this.appUserId(),
        responseId: uuid(),
        ...answer,
        surveyVersion: survey.version,
        shownOrder: survey.shownOrder,
        ...(productId ? { productId } : {}),
        store: this.device.platform === 'android' ? 'google' : 'apple',
        ...(this.storeEnvironment ? { environment: this.storeEnvironment } : {}),
        occurredAt: new Date(this.now()).toISOString(),
      });
    });
  }

  /**
   * Given the current auto-renew states, returns the first subscription
   * whose auto-renew newly turned off (not yet surveyed), updating the
   * bookkeeping so an id that renews again can trigger a later survey.
   */
  async claimNewlyCancelled(
    renewals: { originalId: string; willAutoRenew: boolean }[]
  ): Promise<string | null> {
    const handled = await this.churnHandled();
    if (!handled) return null; // better not to ask than to ask twice
    const result = newlyCancelled(renewals, handled);
    await this.storage.setItem('rh_churn_handled', JSON.stringify(result.handled));
    return result.fresh[0] ?? null;
  }

  async markChurnHandled(originalId: string): Promise<void> {
    const before = await this.churnHandled();
    if (!before) return;
    const handled = new Set(before).add(originalId);
    await this.storage.setItem('rh_churn_handled', JSON.stringify([...handled].sort()));
  }

  // ── logins ───────────────────────────────────────────────────────────────

  private async logIn(
    id: string,
    guest: Guest | undefined,
    userHash: string | undefined,
    at: number,
    isHere: () => void,
    attributes?: Record<string, string>
  ): Promise<void> {
    if (isNobody(id)) {
      this.log.warn(`identify: "${id}" is no user ID, ignored. If somebody signed out, call reset()`);
      return;
    }
    await this.recallLogins();
    const current = await this.currentUser(at);
    const person = personBehind(id, guest && guest !== 'no', current);
    switch (person) {
      case 'known':
        // The app speaks about this ID now. A guest who made it an account is
        // none any more.
        if (id === current?.id) {
          await this.keep(GUEST_KEY, guest);
          if (userHash) await this.keep(HASH_KEY, userHash);
        }
        isHere();
        await this.send(IDENTIFY_PATH, await this.currentUserPayload(attributes));
        await this.reattributeSentTransactions();
        return;
      case 'first':
        break;
      case 'guest':
        this.log.info('identify: the guest signed in, both IDs are one user');
        break;
      case 'soon':
        this.log.info(
          `identify: a second ID within ${SECONDS_FOR_SOON} seconds, taken for the same user`
        );
        break;
      case 'signedOut':
        this.log.info('identify: a guest after a user with an account, so somebody new');
        await this.startOver();
        break;
      case 'another':
        this.log.warn(
          'identify: another user ID without reset(), so this device now counts as another user. ' +
            'If somebody signed out, call reset() at that moment. If it is the same person, pass ' +
            '{ isGuest: true } with the ID they have before they sign in, or call identify only after that.'
        );
        await this.startOver({ keepsPurchases: true });
    }
    const request: IdentifyPayload = {
      ...(await this.identifyPayload(id, attributes, userHash)),
      // The server merges the user it knows under this ID (opens, purchases)
      // into the new one. It is also the proof that a previous user is ours.
      anonymousAppUserId: await this.anonymousId(),
    };
    if (current && (person === 'guest' || person === 'soon')) {
      request.previousAppUserId = current.id;
      request.previousReason = person;
      const earlier = [...(current.earlier ?? []), current.id].slice(-MAX_REMEMBERED);
      await this.identity.setItem(EARLIER_IDS_KEY, JSON.stringify(earlier));
    }
    // Written down first, because JavaScript can be stopped at any moment, and
    // a person whose login gets lost counts twice.
    const login: Login = guest ? { request, guest } : { request };
    await this.saveLogins([...(this.logins ?? []), login]);
    const keysOfNew = await this.messages.keysOf(id);
    await this.become(login, person === 'soon' ? this.earlierKeys : undefined);
    this.earlierKeys = keysOfNew;
    this.loggedInAt = at;
    isHere();
    void this.messages.changedHands();
    await this.sendLogins();
  }

  /**
   * Makes the one who logged in the current user. The ID comes last: as long as
   * it is not there, the next launch sees that something is missing, and does
   * all of this again. `staying` is there when it is only a guess that this is the
   * same person: the keys to messages that the ID until now does not hand over.
   */
  private async become({ request, guest }: Login, staying?: ReadonlySet<string>): Promise<void> {
    // The appUserId sent on paywall fetches is how purchases join experiment
    // results; a cached answer from the old identity would leave the new one
    // unlinked.
    await this.identity.removeItem(PAYWALL_CACHE_KEY);
    const idSoFar = (await this.identity.getItem(USER_KEY)) || (await this.anonymousId());
    await this.sessions.userChanged(request.appUserId, idSoFar);
    const isOver = this.handover.begin();
    try {
      // What they wrote as a guest stays theirs.
      await this.messages.hand(idSoFar, request.appUserId, staying ?? new Set());
      // Nobody may be taken for a guest because of the one who was here until now.
      await this.keep(GUEST_KEY, guest);
      await this.keep(HASH_KEY, request.userHash);
      if (staying) this.messages.startOver();
      await this.identity.setItem(USER_KEY, request.appUserId);
    } finally {
      isOver();
    }
  }

  /** Sends the logins that were written down, or puts them in the request queue. */
  private async sendLogins(): Promise<void> {
    await this.recallLogins();
    if (!this.logins?.length) return;
    for (let login = this.logins[0]; login; login = this.logins[0]) {
      // Events tracked before login, and anything still queued, must reach
      // the server before this identify does: the merge moves what the
      // anonymous user has at that moment, and anything later would land on
      // a new anonymous user nothing merges. Session totals can wait for the
      // next batch: their key ties them together before and after a login.
      await this.flushEvents({ withSessions: false });
      // So must messages that are on their way under the old ID.
      await withDeadline(() => this.messages.landed(), LONGEST_LANDING);
      if (!(await this.sendBehindQueue(IDENTIFY_PATH, login.request))) return;
      await this.renameEvents(login.request);
      await this.saveLogins(this.logins.slice(1));
    }
    await this.reattributeSentTransactions();
  }

  /**
   * Events that a full queue did not take are still in the buffer. They come
   * after the login now, when the user they name is gone.
   */
  private async renameEvents(login: IdentifyPayload): Promise<void> {
    const old = [login.anonymousAppUserId, login.previousAppUserId];
    await inTurn(async () => {
      const buffer = await this.eventBuffer();
      if (!buffer?.some((event) => old.includes(event.appUserId))) return;
      await this.saveEventBuffer(
        buffer.map((event) => (old.includes(event.appUserId) ? { ...event, appUserId: login.appUserId } : event))
      );
    }).catch((e) => this.swallow(e));
  }

  /**
   * Reads what an earlier launch wrote down, once storage answers, and brings
   * to an end what it did not get to.
   */
  private async recallLogins(): Promise<void> {
    if (this.logins) return;
    const stored = await readJson(this.identity, LOGINS_KEY);
    if (stored === undefined) return;
    const logins: Login[] = Array.isArray(stored)
      ? stored.filter((login) => typeof login?.request?.appUserId === 'string')
      : [];
    const user = await this.identity.getItem(USER_KEY);
    // Up to 0.12.0 everybody without an ID could become the user "null".
    if (user && isNobody(user)) {
      this.log.info(`"${user}" is no user ID, so this device starts over`);
      await this.startOver({ keepsPurchases: true });
    }
    const last = logins[logins.length - 1];
    if (last && last.request.appUserId !== user && last.request.anonymousAppUserId === (await this.anonymousId())) {
      // What the previous ID had before is not known any more, so all of it stays.
      const isGuess = last.request.previousReason === 'soon';
      await this.become(last, isGuess ? await this.messages.keysOf(user ?? '') : undefined);
    }
    this.logins = logins;
  }

  private async saveLogins(logins: Login[]): Promise<void> {
    this.logins = logins.slice(-MAX_LOGINS);
    if (this.logins.length === 0) await this.identity.removeItem(LOGINS_KEY);
    else await this.identity.setItem(LOGINS_KEY, JSON.stringify(this.logins));
  }

  /**
   * Whoever comes next is not the one who was here. JavaScript can be stopped
   * between any two of these, and nothing of the old user may be left once
   * their ID is gone, so that one goes last. Their anonymous ID is removed and
   * not written over, because storage that is full still takes things away.
   */
  private async startOver({ keepsPurchases = false } = {}): Promise<void> {
    if (!keepsPurchases) {
      await this.changeNotedPurchases(() => ({}));
      await this.identity.removeItem('rh_sent_txns');
    }
    await this.identity.removeItem(PAYWALL_CACHE_KEY);
    const isOver = this.handover.begin();
    try {
      await this.identity.removeItem(GUEST_KEY);
      await this.identity.removeItem(HASH_KEY);
      await this.identity.removeItem(EARLIER_IDS_KEY);
      // Nothing of theirs stays on the screen. Their keys stay under their ID.
      this.messages.startOver();
      // With the old one the server would take the next user for the same person.
      await this.identity.removeItem(ANON_KEY);
      await this.identity.removeItem(USER_KEY);
    } finally {
      isOver();
    }
    this.earlierKeys = new Set();
    this.loggedInAt = undefined;
    // rh_install_id survives on purpose: it names the device, not a person,
    // for paywall experiments and Apple Ads. Device enrollment (the device
    // token and the App Attest key id) survives too: it is not tied to a
    // user. Queued requests and buffered events keep the appUserId they were
    // created with and still deliver.
    await this.sessions.userChanged(await this.anonymousId());
  }

  private async currentUser(at: number): Promise<CurrentUser | undefined> {
    const id = await this.identity.getItem(USER_KEY);
    if (!id) return undefined;
    const guest = await this.identity.getItem(GUEST_KEY);
    return {
      id,
      // A version before 0.13.0 did not write it down.
      isGuest: guest ? guest !== 'no' : isMadeUp(id) || undefined,
      earlier: await this.earlierIds(),
      seconds: this.loggedInAt === undefined ? undefined : (at - this.loggedInAt) / 1000,
    };
  }

  /** The IDs that the current user had on this device before. The app may go on reporting them. */
  private async earlierIds(): Promise<string[]> {
    const stored = await readJson(this.identity, EARLIER_IDS_KEY);
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  }

  private async keep(key: string, value: string | undefined): Promise<void> {
    if (value) await this.identity.setItem(key, value);
    else await this.identity.removeItem(key);
  }

  /** What the app's server signed the current user's ID with. */
  private async userHash(): Promise<string | undefined> {
    return (await this.identity.getItem(HASH_KEY)) ?? undefined;
  }

  /** Whether this is the ID of an anonymous Firebase account. Undefined when Firebase does not know it. */
  private async guestAccount(id: string): Promise<boolean | undefined> {
    const native = this.nativeModule();
    const ask = native?.isGuestAccount;
    if (typeof ask !== 'function') return undefined;
    return (await withDeadline(() => ask.call(native, id), this.nativeContextWaitMs)) ?? undefined;
  }

  /**
   * Someone can turn a guest account of Firebase into a real one and keep the
   * ID, and the app has no reason to tell. The next person must not be taken
   * for them then.
   */
  private async lookAgainAtGuest(): Promise<void> {
    try {
      if ((await this.identity.getItem(GUEST_KEY)) !== 'found') return;
      const id = await this.identity.getItem(USER_KEY);
      if (!id || (await this.guestAccount(id)) !== false) return;
      await this.identity.removeItem(GUEST_KEY);
      this.log.debug('the guest has an account now');
    } catch {
      // storage does not answer; the next look may find out
    }
  }

  // ── internals ────────────────────────────────────────────────────────────

  /**
   * The open ping's device and app context: the native module's fields (a
   * build without it, such as Expo Go, sends none of them) plus the time
   * zone and framework versions read here. Native values win; the build
   * number falls back to what expo-application or react-native-device-info
   * reported. Unknown fields are omitted.
   */
  private async openContext(): Promise<Record<string, string>> {
    const native = await readNativeContext(this.nativeModule(), this.nativeContextWaitMs);
    let runtime: RuntimeContext = {};
    try {
      runtime = this.runtimeContext();
    } catch {
      // best-effort
    }
    const merged: Record<string, string | undefined> = {
      buildNumber: native.buildNumber ?? this.device.buildNumber,
      storefront: native.storefront,
      timeZone: runtime.timeZone,
      framework: runtime.framework,
      appLanguage: native.appLanguage,
      pushPermission: native.pushPermission,
      deviceClass: native.deviceClass,
      installSource: native.installSource,
    };
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(merged)) {
      const clean = nonEmpty(value);
      if (clean) out[key] = clean;
    }
    return out;
  }

  /** The environment declared on paywall fetches and the open ping (see `storeEnvironment`). */
  private paywallEnvironment(): string | undefined {
    if (this.storeEnvironment) return this.storeEnvironment;
    return typeof __DEV__ !== 'undefined' && __DEV__ ? 'Xcode' : undefined;
  }

  private adServicesEnvironment(): 'production' | 'sandbox' | 'debug' {
    if (this.storeEnvironment === 'Sandbox') return 'sandbox';
    if (this.storeEnvironment === 'Xcode') return 'debug';
    if (this.storeEnvironment === 'Production') return 'production';
    return typeof __DEV__ !== 'undefined' && __DEV__ ? 'debug' : 'production';
  }

  private async sendFeedbackNow(input: FeedbackInput): Promise<FeedbackResult> {
    const reject = (reason: string): FeedbackResult => {
      this.log.warn(`sendFeedback: ${reason}`);
      return { status: 'rejected', reason };
    };
    const kinds = ['bug', 'idea', 'question', 'praise'];
    if (!input || !kinds.includes(input.kind)) return reject('invalid kind');
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!message) return reject('message is required');
    if (message.length > MAX_FEEDBACK_MESSAGE) {
      return reject(`message is too long (max ${MAX_FEEDBACK_MESSAGE})`);
    }
    if (
      input.rating != null &&
      (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5)
    ) {
      return reject('rating must be an integer from 1 to 5');
    }
    const metadata: Record<string, unknown> = {
      ...(this.device.osVersion ? { osVersion: this.device.osVersion } : {}),
      ...(this.device.deviceModel ? { deviceModel: this.device.deviceModel } : {}),
      ...(this.device.locale ? { locale: this.device.locale } : {}),
      ...(this.device.appVersion ? { appVersion: this.device.appVersion } : {}),
      ...(input.metadata ?? {}),
    };
    if (input.data != null && byteLength(input.data) > MAX_FEEDBACK_JSON) {
      return reject(`data is too large (max ${MAX_FEEDBACK_JSON} bytes)`);
    }
    if (byteLength(metadata) > MAX_FEEDBACK_JSON) {
      return reject(`metadata is too large (max ${MAX_FEEDBACK_JSON} bytes)`);
    }
    const user = await this.userWithProof();
    // With it the person can read the answer. Without it the feedback arrives all the same.
    const writer = await this.messages.markForWriting(user.appUserId);
    const body = JSON.stringify({
      bundleId: this.device.bundleId ?? 'unknown',
      platform: this.device.platform,
      ...user,
      // The server stores feedback with a key once, however often it arrives.
      ...(writer ? { clientId: uuid() } : {}),
      kind: input.kind,
      message,
      ...(input.rating != null ? { rating: input.rating } : {}),
      ...(input.data != null ? { data: input.data } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });
    const res = await this.deliverResponse(FEEDBACK_PATH, body, MAX_ATTEMPTS, await this.keysOf(writer));
    if (!res) {
      return (await this.enqueue(FEEDBACK_PATH, body, writer))
        ? { status: 'queued' }
        : reject('could not be saved for later');
    }
    if (res.status < 200 || res.status >= 300) return { status: 'rejected', reason: `HTTP ${res.status}` };
    await this.flushQueue();
    let id: string | undefined;
    try {
      const parsed = typeof res.text === 'function' ? (JSON.parse(await res.text()) as unknown) : null;
      const raw = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).id : undefined;
      if (typeof raw === 'string') id = raw;
    } catch {
      // body is optional
    }
    return id ? { status: 'sent', id } : { status: 'sent' };
  }

  /** Adds an event to the buffer and makes sure that a batch goes out soon. */
  private async bufferEvent(
    name: string,
    properties: EventProperties | undefined,
    at: number,
    since = refusals
  ): Promise<void> {
    const appUserId = await this.appUserId();
    const waiting = await inTurn(async () => {
      const buffer = await this.eventBuffer();
      if (buffer && !this.maySend(name, since)) return buffer.length;
      buffer?.push({
        id: uuid(),
        name,
        ...(properties && Object.keys(properties).length > 0 ? { properties } : {}),
        at,
        appUserId,
      });
      if (buffer) await this.saveEventBuffer(buffer.slice(-MAX_BUFFERED));
      return buffer?.length;
    });
    if (waiting === undefined) {
      this.log.warn(`${name} is lost: storage cannot be read`);
      return;
    }
    // Not with every event above that, for when nobody takes them.
    if (waiting % BATCH_THRESHOLD === 0) await this.flushEvents();
    else this.scheduleEventFlush();
  }

  /** Undefined when storage does not answer. Nothing is written then: it would replace what is there. */
  private async eventBuffer(): Promise<BufferedEvent[] | undefined> {
    const stored = await readJson(this.storage, EVENT_BUFFER_KEY);
    if (stored === undefined) return undefined;
    // One damaged entry must not hold up the others.
    return Array.isArray(stored) ? stored.filter((event) => typeof event?.name === 'string') : [];
  }

  private async saveEventBuffer(events: BufferedEvent[]): Promise<void> {
    if (events.length === 0) await this.storage.removeItem(EVENT_BUFFER_KEY);
    else await this.storage.setItem(EVENT_BUFFER_KEY, JSON.stringify(events));
  }

  /**
   * Sends the buffer in batches of at most 50, the first one with the session
   * totals the server does not have yet; those also go alone. Undeliverable
   * batches are queued. An event stays in the buffer until the server or the
   * queue has it, because JavaScript can be stopped while a request is on its
   * way, and an event that arrives twice is stored once. So do the events of
   * somebody whose login is still to be sent. Returns false when a login still
   * waits in the queue, which has just been tried then.
   */
  private async flushEvents({ withSessions = true } = {}): Promise<boolean> {
    this.clearEventTimer();
    await this.lookAgainAtGuest();
    const since = refusals;
    await this.gate.load();
    await this.recallInstallSource();
    const loggedIn = await this.sendQueuedLogin();
    const loggingIn = new Set(this.logins?.map((login) => login.request.appUserId));
    let sessions = withSessions && loggedIn && loggingIn.size === 0 ? await this.sessions.unsent() : [];
    const stored = await inTurn(async () => {
      const buffer = (await this.eventBuffer()) ?? [];
      if (buffer.some((event) => !event.id)) {
        for (const event of buffer) event.id ??= uuid();
        // Stored first, so that they are the same when they are sent again.
        await this.saveEventBuffer(buffer);
      }
      return buffer;
    });
    // While nobody knows the switches, automatic events stay where they are.
    const waiting = stored.filter(
      (event) => !loggingIn.has(event.appUserId) && (this.gate.isKnown || !isAutomatic(event.name))
    );
    for (let i = 0; i < waiting.length || sessions.length > 0; i += MAX_BATCH) {
      const batch = waiting.slice(i, i + MAX_BATCH);
      const totals = sessions;
      let sent: SessionTotals[] = [];
      const allowed = (): BufferedEvent[] => batch.filter((event) => this.maySend(event.name, since));
      const body = (): string | null => {
        const events = allowed();
        sent = this.maySend(SESSIONS, since) ? totals : [];
        return events.length + sent.length > 0 ? this.eventsBody(events, sent) : null;
      };
      // The network is gone when a login is still in the queue, and nothing may
      // get there before it. Totals alone need no second attempt, the next
      // request has them again.
      const attempts = allowed().length > 0 ? MAX_ATTEMPTS : 1;
      if (loggedIn && (await this.deliver(EVENTS_PATH, body, attempts))) {
        await this.sessions.accepted(sent);
      } else if (allowed().length > 0 && !(await this.enqueue(EVENTS_PATH, this.eventsBody(allowed())))) {
        return loggedIn; // nobody took them, so they stay in the buffer
      }
      sessions = [];
      await this.unbuffer(batch);
    }
    return loggedIn;
  }

  /**
   * Sends a login that could not be sent when it happened. What came after it
   * names the new user already, and the server renames the anonymous one only
   * as long as it has not heard of the new one. Returns whether none is left.
   */
  private async sendQueuedLogin(): Promise<boolean> {
    if (!(await this.loginIsQueued())) return true;
    await this.flushQueue();
    return !(await this.loginIsQueued());
  }

  private async loginIsQueued(): Promise<boolean> {
    return (await this.queue.load())?.some(isLogin) === true;
  }

  /**
   * Only this tells a TestFlight build from one of the App Store. The open says
   * it for its own user, and somebody who logs in later that day has none.
   */
  private async recallInstallSource(): Promise<void> {
    try {
      this.installSource ??= nonEmpty(await this.storage.getItem(INSTALL_SOURCE_KEY));
    } catch {
      // the server goes by the user then
    }
  }

  private async keepInstallSource(source: string | undefined): Promise<void> {
    await this.recallInstallSource();
    if (!source || source === this.installSource) return;
    this.installSource = source;
    await this.storage.setItem(INSTALL_SOURCE_KEY, source);
  }

  private eventsBody(events: BufferedEvent[], sessions: SessionTotals[] = []): string {
    const environment = this.paywallEnvironment();
    return JSON.stringify({
      bundleId: this.device.bundleId ?? 'unknown',
      platform: this.device.platform,
      ...(environment ? { environment } : {}),
      ...(this.installSource ? { installSource: this.installSource } : {}),
      events,
      ...(sessions.length > 0 ? { sessions } : {}),
    });
  }

  /** Takes these events out of the buffer, as it is by now. */
  private async unbuffer(events: BufferedEvent[]): Promise<void> {
    if (events.length === 0) return;
    const ids = new Set(events.map((event) => event.id));
    await inTurn(async () => {
      const left = (await this.eventBuffer())?.filter((event) => !ids.has(event.id));
      // Left there they are sent again, and the server stores each id once.
      if (left) await this.saveEventBuffer(left);
    });
  }

  /**
   * The app's own events always, automatic ones only while the switches allow
   * them, and only if nobody has said no `since` they were recorded or read.
   */
  private maySend(name: string, since: number): boolean {
    return !isAutomatic(name) || (since === refusals && this.gate.allows(name));
  }

  /**
   * Throws away the automatic events that were not sent yet. What the app
   * tracked itself stays. Not behind the requests that are under way, because
   * what comes after them in the same flush must not find any. Never rejects.
   */
  private async dropAutomatic(): Promise<void> {
    const buffered = inTurn(async () => {
      const waiting = (await this.eventBuffer()) ?? [];
      const own = waiting.filter((event) => !isAutomatic(event.name));
      if (own.length < waiting.length) await this.saveEventBuffer(own);
    });
    const queued = this.queue.rewrite((item) => {
      if (item.path === LINK_TAP_PATH) return null;
      if (item.path !== EVENTS_PATH) return item;
      const body = filterEvents(item.body, (name) => !isAutomatic(name));
      if (body === null) return null;
      return body === item.body ? item : { ...item, body };
    });
    await Promise.all([buffered, queued]).catch((e) => this.swallow(e));
  }

  /**
   * Automatic events are recorded on iPhone, iPad and Android only. JavaScript
   * takes an iPhone app on a Mac for one on an iPad; the native module knows.
   */
  private async recordsHere(): Promise<boolean> {
    if (!trySupportedPlatform()) return false;
    if (this.device.platform !== 'ios') return true;
    const native = this.nativeModule();
    const supported = native?.automaticEventsSupported;
    if (typeof supported === 'function') {
      return (await withDeadline(() => supported.call(native), this.nativeContextWaitMs)) !== false;
    }
    // A build from before 0.11.0 names the device in its context.
    const { deviceClass = '' } = await readNativeContext(native, this.nativeContextWaitMs);
    return !['mac', 'desktop', 'vision', 'tv', 'watch'].includes(deviceClass);
  }

  private scheduleEventFlush(): void {
    if (this.eventTimer !== undefined || this.eventFlushDelayMs < 0) return;
    try {
      this.eventTimer = setTimeout(() => {
        this.eventTimer = undefined;
        void this.run(async () => void (await this.flushEvents()));
      }, this.eventFlushDelayMs);
    } catch {
      this.eventTimer = undefined;
    }
  }

  private clearEventTimer(): void {
    if (this.eventTimer !== undefined) clearTimeout(this.eventTimer);
    this.eventTimer = undefined;
  }

  private async paywallNow(
    entitlement: string,
    fallback: string[],
    options: PaywallOptions
  ): Promise<Paywall> {
    if (!entitlement) {
      this.log.warn('paywall called with an empty entitlement — serving the fallback');
      return fallbackPaywall(entitlement, fallback);
    }

    const user = await this.appUserId();
    const cache = await this.paywallCache();
    const cached = cache[entitlement];
    const fresh =
      cached &&
      cached.appUserId === user &&
      Date.now() - cached.fetchedAt < cached.ttlSeconds * 1000;
    if (fresh && !options.forceVariant) {
      this.log.debug(`paywall(${entitlement}) served from cache`);
      return this.resolvePaywall(cachedToPaywall(cached), fallback);
    }

    const payload = {
      appUserId: user,
      bundleId: this.device.bundleId ?? 'unknown',
      entitlement,
      installId: await this.installId(),
      // Which store's app the bundle id means: an Android build must not
      // resolve to an App Store app that shares the package name.
      platform: this.device.platform,
      ...(this.paywallEnvironment() ? { environment: this.paywallEnvironment() } : {}),
      ...(options.forceVariant ? { forceVariant: options.forceVariant } : {}),
    };
    const answer = await this.fetchPaywall(JSON.stringify(payload));
    if (answer) {
      const paywall: Paywall = {
        entitlement: typeof answer.entitlement === 'string' ? answer.entitlement : entitlement,
        skus: wireSkus(answer.skus),
        productIds: wireSkus(answer.skus).map((s) => s.productId),
        ...(typeof answer.experimentId === 'string'
          ? { experimentId: answer.experimentId }
          : {}),
        ...(typeof answer.variantKey === 'string' ? { variantKey: answer.variantKey } : {}),
        isFallback: wireSkus(answer.skus).length === 0,
        ...(answer.forced === true ? { isPreview: true } : {}),
      };
      // Forced previews are QA-only: never cached, never the real menu.
      if (!options.forceVariant) {
        const ttl = typeof answer.ttlSeconds === 'number' ? answer.ttlSeconds : 3600;
        cache[entitlement] = {
          entitlement: paywall.entitlement,
          skus: paywall.skus,
          ...(paywall.experimentId ? { experimentId: paywall.experimentId } : {}),
          ...(paywall.variantKey ? { variantKey: paywall.variantKey } : {}),
          ttlSeconds: Math.min(Math.max(ttl, 60), 86_400),
          fetchedAt: Date.now(),
          appUserId: user,
        };
        await this.identity.setItem(PAYWALL_CACHE_KEY, JSON.stringify(cache));
      }
      return this.resolvePaywall(paywall, fallback);
    }

    // Network failure: stale beats empty, however old.
    if (cached) {
      this.log.info(`paywall(${entitlement}) network failed — serving stale cache`);
      return this.resolvePaywall(cachedToPaywall(cached), fallback);
    }
    this.log.info(`paywall(${entitlement}) unreachable with no cache — serving the fallback`);
    return fallbackPaywall(entitlement, fallback);
  }

  /** Undefined when storage does not answer. */
  private async churnHandled(): Promise<string[] | undefined> {
    const stored = await readJson(this.storage, 'rh_churn_handled');
    if (stored === undefined) return undefined;
    return Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : [];
  }

  private async fetchChurnSurvey(): Promise<Record<string, unknown> | null> {
    return this.ask(CHURN_SURVEY_PATH, { appUserId: await this.appUserId(), locale: this.device.locale });
  }

  /**
   * What the server says about this app. Null without an answer, which is never
   * worth a second try: nothing is lost by asking later. Never rejects.
   */
  private async ask(
    path: string,
    more: Record<string, string | undefined> = {}
  ): Promise<Record<string, unknown> | null> {
    const params = Object.entries({
      bundleId: this.device.bundleId ?? 'unknown',
      platform: this.device.platform,
      ...more,
    })
      .flatMap(([name, value]) => (value ? `${name}=${encodeURIComponent(value)}` : []))
      .join('&');
    try {
      const res = await this.fetchFn(`${this.baseUrl}${path}?${params}`, {
        method: 'GET',
        headers: attestationHeaders(await this.resolveAttestation()),
      });
      if (res.status < 200 || res.status >= 300 || typeof res.text !== 'function') {
        this.log.warn(`${res.status} from ${path}`);
        return null;
      }
      const parsed = JSON.parse(await res.text()) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch (e) {
      this.log.debug(`no answer from ${path}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** A server answer with SKUs passes through; an empty one becomes the fallback. */
  private resolvePaywall(paywall: Paywall, fallback: string[]): Paywall {
    return paywall.skus.length > 0 ? paywall : fallbackPaywall(paywall.entitlement, fallback);
  }

  /**
   * One UUID per install. Paywall experiments stick to it, and the server finds
   * the Apple Ads install of a user and of a purchase by it. It names a device,
   * not a person, and survives `reset()`. AsyncStorage doesn't survive a
   * reinstall, unlike the iOS Keychain, so a new install gets a new one.
   */
  installId(): Promise<string> {
    this.installIdLookup ??= this.loadInstallId().finally(() => {
      this.installIdLookup = undefined;
    });
    return this.installIdLookup;
  }

  private async loadInstallId(): Promise<string> {
    const existing = await this.storage.getItem('rh_install_id');
    if (existing) return existing;
    const fresh = uuid().toUpperCase();
    await this.storage.setItem('rh_install_id', fresh);
    return fresh;
  }

  /** For reports, which go out without it when storage does not answer. */
  private async withInstall(): Promise<{ installId?: string }> {
    try {
      return { installId: await this.installId() };
    } catch {
      return {};
    }
  }

  private async paywallCache(): Promise<Record<string, CachedPaywall>> {
    const stored = await readJson(this.identity, PAYWALL_CACHE_KEY);
    return stored && typeof stored === 'object' ? (stored as Record<string, CachedPaywall>) : {};
  }

  /**
   * One attempt against a short deadline; null on any failure. No enrollment
   * wait either: on a fresh install that grace would block the paywall, and
   * the server answers unattested calls fine.
   */
  private async fetchPaywall(body: string): Promise<Record<string, unknown> | null> {
    try {
      const request = this.fetchFn(`${this.baseUrl}${PAYWALL_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...attestationHeaders(this.currentAttestation()),
        },
        body,
      });
      const res = await Promise.race([
        request,
        sleep(this.paywallTimeoutMs).then(() => null),
      ]);
      if (!res || res.status < 200 || res.status >= 300) {
        if (res) this.log.warn(`${res.status} from ${PAYWALL_PATH}`);
        return null;
      }
      if (typeof res.text !== 'function') return null;
      const parsed = JSON.parse(await res.text()) as unknown;
      return parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)
        : null;
    } catch (e) {
      this.log.debug(
        `network error on ${PAYWALL_PATH}: ${e instanceof Error ? e.message : String(e)}`
      );
      return null;
    }
  }

  private async appUserId(): Promise<string> {
    const user = await this.identity.getItem(USER_KEY);
    if (user) return user;
    const anonymousId = await this.anonymousId();
    // It would be another user at every launch.
    if (this.identity.isRefused(ANON_KEY)) throw new Error('the anonymous ID cannot be stored');
    return anonymousId;
  }

  /**
   * The current user, for the requests that do not wait for a login. The server
   * keeps the anonymous ID with a user they create, as on identify.
   */
  private async userWithProof(): Promise<Pick<IdentifyPayload, 'appUserId' | 'anonymousAppUserId'>> {
    const appUserId = await this.appUserId();
    const anonymousAppUserId = await this.anonymousId();
    return appUserId === anonymousAppUserId ? { appUserId } : { appUserId, anonymousAppUserId };
  }

  private anonymousId(): Promise<string> {
    this.anonIdLookup ??= this.anonId().finally(() => {
      this.anonIdLookup = undefined;
    });
    return this.anonIdLookup;
  }

  private async anonId(): Promise<string> {
    const anon = await this.identity.getItem(ANON_KEY);
    if (anon) return anon;
    const fresh = freshAnonId();
    await this.identity.setItem(ANON_KEY, fresh);
    return fresh;
  }

  private async identifyPayload(
    appUserId: string,
    attributes: Record<string, string> | undefined,
    userHash: string | undefined
  ): Promise<IdentifyPayload> {
    return {
      appUserId,
      bundleId: this.device.bundleId ?? 'unknown',
      platform: this.device.platform,
      ...(this.device.osVersion ? { osVersion: this.device.osVersion } : {}),
      ...(this.device.deviceModel ? { deviceModel: this.device.deviceModel } : {}),
      ...(this.device.locale ? { locale: this.device.locale } : {}),
      ...(attributes ? { attributes } : {}),
      ...(userHash ? { userHash } : {}),
      ...(await this.withInstall()),
    };
  }

  private async currentUserPayload(attributes: Record<string, string> | undefined): Promise<IdentifyPayload> {
    return this.identifyPayload(await this.appUserId(), attributes, await this.userHash());
  }

  private async attributeNow(input: AttributePurchaseInput): Promise<void> {
    const txn = input.originalTransactionId?.trim();
    if (!txn) {
      this.log.warn('attributePurchase called without originalTransactionId — ignored');
      return;
    }
    const user = await this.appUserId();
    if ((await this.sentTransactions())?.[txn] === user) {
      this.log.debug(`txn ${txn} already attributed to ${user} — skipped`);
      await this.changeNotedPurchases(({ [txn]: _known, ...others }) => others);
      return;
    }
    const payload: AttributePayload = {
      appUserId: user,
      bundleId: this.device.bundleId ?? 'unknown',
      platform: this.device.platform,
      originalTransactionId: txn,
      ...(input.productId ? { productId: input.productId } : {}),
      ...(input.jws ? { jws: input.jws } : {}),
      ...(await this.withInstall()),
    };
    await this.send(ATTRIBUTE_PATH, payload, async () => {
      // Said any earlier, a purchase would be lost with an app that ends in
      // between, because nobody would report it again.
      const sent = await this.sentTransactions();
      if (sent) await this.identity.setItem('rh_sent_txns', JSON.stringify({ ...sent, [txn]: user }));
      await this.changeNotedPurchases(({ [txn]: _kept, ...others }) => others);
    });
  }

  /** Writes down a purchase that neither the server nor the queue has yet. */
  private async notePurchase(input: AttributePurchaseInput): Promise<void> {
    const { originalTransactionId, productId, jws } = input ?? {};
    const txn = originalTransactionId?.trim();
    if (!txn) return;
    this.purchasesAhead.add(txn);
    await this.changeNotedPurchases((noted) => ({ ...noted, [txn]: { productId, jws } }));
  }

  /**
   * Reports what was cut off when an earlier launch ended: purchases whose turn
   * did not come, and those that a login was about to hand on.
   */
  private async finishPurchases(): Promise<void> {
    for (const [originalTransactionId, rest] of Object.entries((await this.notedPurchases()) ?? {})) {
      if (!this.purchasesAhead.has(originalTransactionId)) await this.attributeNow({ ...rest, originalTransactionId });
    }
    await this.reattributeSentTransactions();
  }

  private changeNotedPurchases(change: (noted: NotedPurchases) => NotedPurchases): Promise<void> {
    return inTurn(async () => {
      const before = await this.notedPurchases();
      if (!before) return;
      const after = change(before);
      if (Object.keys(after).length > 0) await this.identity.setItem(PURCHASES_KEY, JSON.stringify(after));
      else if (Object.keys(before).length > 0) await this.identity.removeItem(PURCHASES_KEY);
    }).catch((e) => this.swallow(e));
  }

  /** Undefined when storage does not answer. */
  private async notedPurchases(): Promise<NotedPurchases | undefined> {
    const stored = await readJson(this.identity, PURCHASES_KEY);
    if (stored === undefined) return undefined;
    return stored && typeof stored === 'object' ? (stored as NotedPurchases) : {};
  }

  /** Undefined when storage does not answer. */
  private async sentTransactions(): Promise<Record<string, string> | undefined> {
    const stored = await readJson(this.identity, 'rh_sent_txns');
    if (stored === undefined) return undefined;
    return stored && typeof stored === 'object' ? (stored as Record<string, string>) : {};
  }

  private async reattributeSentTransactions(): Promise<void> {
    const user = await this.appUserId();
    const sent = await this.sentTransactions();
    for (const [txn, sentAs] of Object.entries(sent ?? {})) {
      if (sentAs !== user) {
        await this.attributeNow({ originalTransactionId: txn });
      }
    }
  }

  /**
   * Writes a request down, and sends everything up to and with it in the order
   * of the calls. So it is not lost with an app that ends, and no older property
   * ever replaces a newer one. It is never ahead of a login either: the server
   * would hear of the new user from this request, and only then that it is the
   * one it knows.
   *
   * Only for requests the server may get twice. `kept` runs as soon as the
   * queue or the server has it.
   */
  private async send(path: string, payload: unknown, kept?: () => Promise<void>): Promise<void> {
    await this.sendLogins();
    const request: PendingRequest = { path, body: JSON.stringify(payload) };
    if (!(await this.queue.append(request))) {
      // Storage did not take it, so the server gets it now or nobody does.
      await this.flushQueue();
      const isNext = !this.logins?.length && !(await this.loginIsQueued());
      if (isNext && (await this.deliver(path, request.body, MAX_ATTEMPTS))) await kept?.();
      else this.log.warn(`${path} is lost: it cannot be written down, and the server does not get it`);
      return;
    }
    await kept?.();
    if (this.logins?.length) return;
    await this.flushQueue(MAX_ATTEMPTS);
    const left = (await this.queue.load()) ?? [];
    const place = left.findIndex((item) => sameRequest(item, request));
    if (place === -1) return;
    this.log.info(`queued ${path} for later delivery`);
    if (place === 0 || left.some(isLogin)) return;
    // The server may fail on an older one, and go on doing so. That must not
    // hold up everything new, so this one gets a try of its own. It stays in
    // the queue, because it has to come after the older ones in the end.
    await this.deliver(path, await this.currentBody(request, refusals), 1);
  }

  /**
   * For what is written down elsewhere until then. Never ahead of the queue:
   * with a backlog that will not drain right now, the request joins the end of
   * it. Returns false when neither the server nor the queue took it.
   */
  private async sendBehindQueue(path: string, payload: unknown): Promise<boolean> {
    await this.flushQueue();
    const body = JSON.stringify(payload);
    const hasBacklog = Boolean((await this.queue.load())?.length);
    if (hasBacklog || !(await this.deliver(path, body, MAX_ATTEMPTS))) return this.enqueue(path, body);
    await this.flushQueue();
    return true;
  }

  /** Keeps a request that could not be delivered for the next flush. Returns whether it was kept. */
  private async enqueue(path: string, body: string, writer?: string): Promise<boolean> {
    if (!(await this.queue.append({ path, body, ...(writer ? { writer } : {}) }))) {
      this.log.warn(`${path} not queued: the queue is full or cannot be written`);
      return false;
    }
    this.log.info(`queued ${path} for later delivery`);
    return true;
  }

  /**
   * Delivers queued requests head first; stops at the first failure. The
   * queue is read again after each delivery rather than held across it, so
   * nothing appended meanwhile is lost to a stale copy, and only what was
   * delivered is removed. One flush sends no more than the queue can hold, so
   * it ends whatever storage does.
   */
  private async flushQueue(attempts = 1): Promise<void> {
    for (let left = MAX_QUEUED; left > 0; left--) {
      const since = refusals;
      const item = await this.queue.head();
      if (!item) return;
      this.log.debug(`flushing queued ${item.path}`);
      const body = await this.currentBody(item, since);
      if (!(await this.deliver(item.path, body, attempts, await this.keysOf(item.writer)))) return;
      if (item.path === ADSERVICES_PATH) await this.storage.setItem(ADSERVICES_SENT_KEY, '1');
      if (!(await this.queue.removeHead(item))) {
        // Left at the head, it would be sent again on every flush.
        this.log.error('could not rewrite the queue in storage; the rest waits for later');
        return;
      }
    }
  }

  /**
   * What a queued request sends now. A purchase that was reported for the
   * current user already goes out under that user: the server keeps whichever
   * link lands last, and one that was queued before 0.13.0 may land after a newer
   * one that was not. That would hand the purchase back to a user the server has
   * merged away. Not while a login waits behind it: the server would hear of the
   * new user from this request, and only then that it is the one it knows. An
   * event batch goes out without the automatic events that were switched off
   * `since` it was read, and a tap on a link not at all when those are.
   */
  private async currentBody(item: PendingRequest, since: number): Promise<Body> {
    if (item.path === EVENTS_PATH) {
      await this.gate.load();
      return () => filterEvents(item.body, (name) => this.maySend(name, since));
    }
    if (item.path === LINK_TAP_PATH) {
      await this.gate.load();
      return () => (this.maySend(LINK, since) ? item.body : null);
    }
    if (item.path !== ATTRIBUTE_PATH || (await this.loginIsQueued())) return item.body;
    try {
      const payload = JSON.parse(item.body) as AttributePayload;
      const owner = (await this.sentTransactions())?.[payload.originalTransactionId];
      if (owner === payload.appUserId || owner !== (await this.appUserId())) return item.body;
      return JSON.stringify({ ...payload, appUserId: owner });
    } catch {
      return item.body;
    }
  }

  /**
   * True when delivered — or permanently rejected (a request the server
   * will never accept is dropped, not retried forever).
   */
  private async deliver(path: string, body: Body, attempts: number, keys?: string[]): Promise<boolean> {
    const res = await this.deliverResponse(path, body, attempts, keys);
    if (res && (path === EVENTS_PATH || path === OPEN_PATH)) await this.readSwitches(res);
    return res !== null;
  }

  /** The server can switch automatic events off with its answer to a batch or an open ping. */
  private async readSwitches(res: HttpResponse): Promise<void> {
    try {
      if (res.status < 200 || res.status >= 300 || typeof res.text !== 'function') return;
      const answer = JSON.parse(await res.text()) as { automaticOff?: unknown } | null;
      if (!(await this.gate.serverSaid(answer?.automaticOff))) return;
      await Promise.all([
        this.sessions.switched(),
        this.openings.switched(),
        this.capture.update(),
      ]);
    } catch {
      // the body is optional
    }
  }

  /**
   * The session's attestation outcome, waiting for an enrollment under way
   * until `enrollmentWaitMs` after it started. Past that the answer is
   * `pending`: the request goes unattested, and a later one can still pick
   * up the token. The deadline belongs to the enrollment, not the request:
   * requests run one at a time, so a slow enrollment would otherwise hold
   * up every queued call for the full wait in turn.
   */
  private async resolveAttestation(): Promise<AttestationOutcome> {
    if (this.attestationOutcome) return this.attestationOutcome;
    this.ensureEnrollmentStarted();
    const enrollment = this.enrollment;
    const left = this.enrollmentDeadline - Date.now();
    if (enrollment && left > 0) {
      // Whichever lands first lets the request go; enrollment keeps running.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        void enrollment.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.currentAttestation();
  }

  /** The outcome as it stands right now, no waiting. The paywall path uses this. */
  private currentAttestation(): AttestationOutcome {
    return this.attestationOutcome ?? { unattested: 'pending' };
  }

  /**
   * A 401 with a token means the server no longer accepts it. Clear it and
   * re-enroll once per session; a second 401 goes unattested.
   */
  private async handleUnauthorized(): Promise<void> {
    try {
      await this.storage.removeItem(DEVICE_TOKEN_KEY);
    } catch {
      // the outcome below still drops the token for this session
    }
    this.enrollment = undefined;
    if (this.reenrolledAfter401) {
      this.log.error('401 after re-enrollment, continuing unattested this session');
      this.attestationOutcome = { unattested: 'enroll-failed' };
    } else {
      this.reenrolledAfter401 = true;
      this.log.warn('401 with device token, re-enrolling once');
      this.attestationOutcome = undefined;
      this.ensureEnrollmentStarted();
    }
  }

  /**
   * The final response when delivered (2xx) or permanently rejected; null
   * when the request should be queued (network error, 429, 5xx).
   */
  private async deliverResponse(
    path: string,
    body: Body,
    attempts: number,
    keys?: string[]
  ): Promise<HttpResponse | null> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(this.backoffMs(attempt - 1));
      const res = await this.exchange(path, body, keys);
      if (!res) continue;
      if (res.status >= 200 && res.status < 300) return res;
      if (res.status !== 429 && res.status < 500) {
        this.log.error(`${res.status} from ${path}, dropped`);
        return res;
      }
      this.log.warn(`${res.status} from ${path}, backing off`);
    }
    return null;
  }

  /**
   * One try, and another one right away when the server no longer takes the device
   * token. Null when nobody answered. `keys` open what was written with them.
   */
  private async exchange(path: string, body: Body, keys: string[] = []): Promise<HttpResponse | null> {
    for (;;) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...attestationHeaders(await this.resolveAttestation()),
        ...(keys.length > 0 ? { [ACCESS_KEY_HEADER]: keys.join(',') } : {}),
      };
      const current = typeof body === 'string' ? body : body();
      if (current === null) return { status: 204 }; // nothing of it may be sent any more
      try {
        const res = await this.fetchFn(`${this.baseUrl}${path}`, { method: 'POST', headers, body: current });
        if (res.status !== 401 || !('Authorization' in headers)) return res;
      } catch (e) {
        this.log.debug(`network error on ${path}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
      // Again with fresh credentials. It sees to it that this ends.
      await this.handleUnauthorized();
    }
  }

  /** The keys of whoever wrote this feedback, who need not be the current user any more. */
  private async keysOf(writer: string | undefined): Promise<string[]> {
    return writer ? this.messages.keysFor(writer) : [];
  }

  private async me(): Promise<Me> {
    const { appUserId, anonymousAppUserId } = await this.userWithProof();
    return { id: appUserId, anonymousId: anonymousAppUserId, userHash: await this.userHash() };
  }
}

function cachedToPaywall(cached: CachedPaywall): Paywall {
  return {
    entitlement: cached.entitlement,
    skus: cached.skus,
    productIds: cached.skus.map((s) => s.productId),
    ...(cached.experimentId ? { experimentId: cached.experimentId } : {}),
    ...(cached.variantKey ? { variantKey: cached.variantKey } : {}),
    isFallback: cached.skus.length === 0,
  };
}

const SKU_KINDS: PaywallSkuKind[] = ['subscription', 'iap'];

/** Lenient wire decode: unknown kinds pass through as 'unknown', junk drops. */
function wireSkus(raw: unknown): PaywallSku[] {
  if (!Array.isArray(raw)) return [];
  const out: PaywallSku[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const { productId, kind } = row as Record<string, unknown>;
    if (typeof productId !== 'string' || productId.length === 0) continue;
    out.push({
      productId,
      kind: SKU_KINDS.includes(kind as PaywallSkuKind)
        ? (kind as PaywallSkuKind)
        : 'unknown',
    });
  }
  return out;
}

/** An event batch with only the events `keep` allows by name, or null when none is left. */
function filterEvents(body: string, keep: (name: string) => boolean): string | null {
  try {
    const batch = JSON.parse(body) as { events: { name: string }[] };
    const events = batch.events.filter((event) => keep(event.name));
    if (events.length === batch.events.length) return body;
    return events.length > 0 ? JSON.stringify({ ...batch, events }) : null;
  } catch {
    return body;
  }
}

function freshAnonId(): string {
  return `$anon_${uuid()}`;
}

function sleep(ms: number): Promise<void> {
  return ms <= 0
    ? Promise.resolve()
    : new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The once-a-day key: the UTC day plus the app version, build and SDK
 * version, so an update installed during the day sends one more ping and the
 * dashboard shows the new versions at once, not tomorrow.
 */
export function openKey(day: string, device: Pick<DeviceContext, 'appVersion' | 'buildNumber'>): string {
  return `${day}|${device.appVersion ?? ''}|${device.buildNumber ?? ''}|${SDK_VERSION}`;
}
