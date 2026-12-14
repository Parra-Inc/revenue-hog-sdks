import { SDK_VERSION } from './version';
import { Logger } from './logger';
import { EVENTS_PATH, PersistentQueue } from './queue';
import { detectAsyncStorage, memoryStorage } from './storage';
import { detectDevice, type DeviceContext } from './device';
import { detectRuntimeContext, nonEmpty, readNativeContext, type RuntimeContext, withSdkHeader } from './context';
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
  IdentifyPayload,
  Paywall,
  PaywallOptions,
  PaywallSku,
  PaywallSkuKind,
  PendingRequest,
  RevenueHogConfig,
  StorageAdapter,
} from './types';

const IDENTIFY_PATH = '/api/sdk/v1/identify';
const ATTRIBUTE_PATH = '/api/sdk/v1/attribute';
const PAYWALL_PATH = '/api/sdk/v1/paywall';
const IMPRESSION_PATH = '/api/sdk/v1/paywall/impression';
const OPEN_PATH = '/api/sdk/v1/open';
const CHURN_SURVEY_PATH = '/api/sdk/v1/churn-survey';
const CHURN_RESPONSE_PATH = '/api/sdk/v1/churn-survey/response';
const FEEDBACK_PATH = '/api/sdk/v1/feedback';
const PROPERTIES_PATH = '/api/sdk/v1/properties';
const MAX_PROPERTIES_PER_CALL = 20;
const ADSERVICES_PATH = '/api/sdk/v1/adservices';
const EVENT_BUFFER_KEY = 'rh_event_buffer';
const ADSERVICES_SENT_KEY = 'rh_adservices_sent';
const MAX_BATCH = 50;
const BATCH_THRESHOLD = 20;
const MAX_BUFFERED = 1000;
const MAX_PROPERTIES_JSON = 2048;
const MAX_FEEDBACK_MESSAGE = 5000;
const MAX_FEEDBACK_JSON = 8192;
const EVENT_NAME_RE = /^[a-z][a-z0-9_]*$/;
const MAX_ATTEMPTS = 3;
const PAYWALL_CACHE_KEY = 'rh_paywall_cache';

export interface ClientSeams {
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
}

/** One `track` call, persisted until it goes out in a batch. */
interface BufferedEvent {
  name: string;
  properties?: EventProperties;
  /** epoch ms */
  at: number;
  appUserId: string;
}

/** snake_case, starts with a letter, max 48 chars, `rh_` reserved. */
export function validEventName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (!name || name.length > 48 || name.startsWith('rh_') || !EVENT_NAME_RE.test(name)) return null;
  return name;
}

function byteLength(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    // UTF-8 byte count without TextEncoder (not guaranteed on every RN runtime).
    return encodeURIComponent(json).replace(/%[0-9A-F]{2}/g, 'x').length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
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

export class HogClient {
  private readonly baseUrl: string;
  private readonly storage: StorageAdapter;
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
  private readonly nativeModule: () => AttestModule | undefined;
  /** serializes all operations so identify/attribute keep their order */
  private ops: Promise<void> = Promise.resolve();

  constructor(config: RevenueHogConfig = {}, seams: ClientSeams = {}) {
    this.baseUrl = (config.baseUrl ?? 'https://revenuehog.dev').replace(/\/+$/, '');
    this.storage = config.storage ?? detectAsyncStorage() ?? memoryStorage();
    this.queue = new PersistentQueue(this.storage);
    // Every request, attestation included, carries the SDK header.
    this.fetchFn = withSdkHeader(config.fetch ?? ((url, init) => fetch(url, init)));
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
        this.attestationOutcome = outcome;
      });
  }

  /** Enqueue an operation; never rejects. */
  private run(work: () => Promise<void>): Promise<void> {
    this.ops = this.ops.then(work).catch((e) => {
      this.log.error(`swallowed: ${e instanceof Error ? e.message : String(e)}`);
    });
    return this.ops;
  }

  identify(userId: string, attributes?: Record<string, string>): Promise<void> {
    return this.run(async () => {
      const trimmed = userId?.trim();
      if (!trimmed) {
        this.log.warn('identify called with empty userId — ignored');
        return;
      }
      const previous = await this.storage.getItem('rh_user_id');
      // The first identify after anonymous use carries the anonymous id so
      // the server merges that customer (opens, purchases) into this one.
      const anonymousId = previous ? null : await this.appUserId();
      if (previous !== trimmed) {
        // The appUserId sent on paywall fetches is how purchases join
        // experiment results; a cached answer from the old identity would
        // leave the new one unlinked.
        await this.storage.removeItem(PAYWALL_CACHE_KEY);
      }
      await this.storage.setItem('rh_user_id', trimmed);
      const payload = await this.identifyPayload(attributes);
      if (anonymousId) payload.anonymousAppUserId = anonymousId;
      // Events tracked before login, and anything still queued, must reach
      // the server before this identify does: the merge moves what the
      // anonymous user has at that moment, and anything later would land on
      // a new anonymous user nothing merges.
      await this.flushEvents();
      await this.sendBehindQueue(IDENTIFY_PATH, payload);
      await this.reattributeSentTransactions(trimmed);
      await this.flushQueue();
    });
  }

  setAttributes(attributes: Record<string, string>): Promise<void> {
    return this.run(async () => {
      await this.send(IDENTIFY_PATH, await this.identifyPayload(attributes));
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
        properties: clean,
      });
    });
  }

  attributePurchase(input: AttributePurchaseInput): Promise<void> {
    return this.run(() => this.attributeNow(input));
  }

  reset(): Promise<void> {
    return this.run(async () => {
      await this.storage.removeItem('rh_user_id');
      await this.storage.removeItem('rh_sent_txns');
      await this.storage.removeItem(PAYWALL_CACHE_KEY);
      // rh_install_id survives on purpose: it keys experiment assignment
      // to the DEVICE, not to a user. Device enrollment (the device token
      // and the App Attest key id) survives too: it is not tied to a user.
      // Queued requests and buffered events keep the appUserId they were
      // created with and still deliver.
      await this.storage.setItem('rh_anon_id', freshAnonId());
      this.log.info('reset, new anonymous id issued');
    });
  }

  /** Sends buffered events, then replays the offline queue. */
  flush(): Promise<void> {
    return this.run(async () => {
      await this.flushEvents();
      await this.flushQueue();
    });
  }

  /**
   * Buffers a signpost event. Batches (max 50) go out when 20 are waiting,
   * after `eventFlushDelayMs`, on `flush()` and on the next launch.
   */
  track(name: string, properties?: EventProperties): Promise<void> {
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
      if (props && Object.keys(props).length === 0) props = undefined;
      const buffer = await this.eventBuffer();
      buffer.push({
        name: valid,
        ...(props ? { properties: props } : {}),
        at: this.now(),
        appUserId: await this.appUserId(),
      });
      await this.saveEventBuffer(buffer.slice(-MAX_BUFFERED));
      if (buffer.length >= BATCH_THRESHOLD) await this.flushEvents();
      else this.scheduleEventFlush();
    });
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
      if ((await this.queue.load()).some((p) => p.path === ADSERVICES_PATH)) {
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
      if ((await this.storage.getItem('rh_last_open_day')) === today) {
        this.log.debug('open already sent today, skipped');
        return;
      }
      const body = JSON.stringify({
        appUserId: await this.appUserId(),
        bundleId: this.device.bundleId ?? 'unknown',
        platform: this.device.platform,
        ...(this.device.osVersion ? { osVersion: this.device.osVersion } : {}),
        ...(this.device.deviceModel ? { deviceModel: this.device.deviceModel } : {}),
        ...(this.device.locale ? { locale: this.device.locale } : {}),
        ...(this.device.appVersion ? { appVersion: this.device.appVersion } : {}),
        ...(this.paywallEnvironment() ? { environment: this.paywallEnvironment() } : {}),
        ...(await this.openContext()),
      });
      if (await this.deliver(OPEN_PATH, body, 2)) {
        await this.storage.setItem('rh_last_open_day', today);
      }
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
        responseId: freshAnonId().slice('$anon_'.length),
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
    const result = newlyCancelled(renewals, await this.churnHandled());
    await this.storage.setItem('rh_churn_handled', JSON.stringify(result.handled));
    return result.fresh[0] ?? null;
  }

  async markChurnHandled(originalId: string): Promise<void> {
    const handled = new Set(await this.churnHandled());
    handled.add(originalId);
    await this.storage.setItem('rh_churn_handled', JSON.stringify([...handled].sort()));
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
    const body = JSON.stringify({
      bundleId: this.device.bundleId ?? 'unknown',
      platform: this.device.platform,
      appUserId: await this.appUserId(),
      kind: input.kind,
      message,
      ...(input.rating != null ? { rating: input.rating } : {}),
      ...(input.data != null ? { data: input.data } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });
    const res = await this.deliverResponse(FEEDBACK_PATH, body, MAX_ATTEMPTS);
    if (!res) {
      return (await this.enqueue(FEEDBACK_PATH, body))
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

  private async eventBuffer(): Promise<BufferedEvent[]> {
    try {
      const parsed = JSON.parse((await this.storage.getItem(EVENT_BUFFER_KEY)) ?? '[]') as unknown;
      return Array.isArray(parsed) ? (parsed as BufferedEvent[]) : [];
    } catch {
      return [];
    }
  }

  private async saveEventBuffer(events: BufferedEvent[]): Promise<void> {
    if (events.length === 0) await this.storage.removeItem(EVENT_BUFFER_KEY);
    else await this.storage.setItem(EVENT_BUFFER_KEY, JSON.stringify(events));
  }

  /** Moves the buffer out in batches of at most 50; undeliverable batches are queued. */
  private async flushEvents(): Promise<void> {
    this.clearEventTimer();
    for (;;) {
      const buffer = await this.eventBuffer();
      if (buffer.length === 0) return;
      const batch = buffer.slice(0, MAX_BATCH);
      await this.saveEventBuffer(buffer.slice(batch.length));
      const body = JSON.stringify({
        bundleId: this.device.bundleId ?? 'unknown',
        platform: this.device.platform,
        events: batch,
      });
      if (!(await this.deliver(EVENTS_PATH, body, MAX_ATTEMPTS))) {
        await this.enqueue(EVENTS_PATH, body);
      }
    }
  }

  private scheduleEventFlush(): void {
    if (this.eventTimer !== undefined || this.eventFlushDelayMs < 0) return;
    try {
      this.eventTimer = setTimeout(() => {
        this.eventTimer = undefined;
        void this.run(() => this.flushEvents());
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
        await this.storage.setItem(PAYWALL_CACHE_KEY, JSON.stringify(cache));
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

  private async churnHandled(): Promise<string[]> {
    try {
      const parsed = JSON.parse((await this.storage.getItem('rh_churn_handled')) ?? '[]') as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private async fetchChurnSurvey(): Promise<Record<string, unknown> | null> {
    const params = [
      ['bundleId', this.device.bundleId ?? 'unknown'],
      ['platform', this.device.platform],
      ['appUserId', await this.appUserId()],
      ...(this.device.locale ? [['locale', this.device.locale]] : []),
    ]
      .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
      .join('&');
    try {
      const res = await this.fetchFn(`${this.baseUrl}${CHURN_SURVEY_PATH}?${params}`, {
        method: 'GET',
        headers: attestationHeaders(await this.resolveAttestation()),
      });
      if (res.status < 200 || res.status >= 300 || typeof res.text !== 'function') {
        this.log.warn(`${res.status} from ${CHURN_SURVEY_PATH}`);
        return null;
      }
      const parsed = JSON.parse(await res.text()) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch (e) {
      this.log.debug(
        `network error on ${CHURN_SURVEY_PATH}: ${e instanceof Error ? e.message : String(e)}`
      );
      return null;
    }
  }

  /** A server answer with SKUs passes through; an empty one becomes the fallback. */
  private resolvePaywall(paywall: Paywall, fallback: string[]): Paywall {
    return paywall.skus.length > 0 ? paywall : fallbackPaywall(paywall.entitlement, fallback);
  }

  /**
   * One UUID per install, persisted so paywall experiment assignment sticks
   * to this device. AsyncStorage survives logout but not reinstall — the
   * documented degraded stickiness vs the iOS Keychain.
   */
  async installId(): Promise<string> {
    const existing = await this.storage.getItem('rh_install_id');
    if (existing) return existing;
    const fresh = freshAnonId().slice('$anon_'.length).toUpperCase();
    await this.storage.setItem('rh_install_id', fresh);
    return fresh;
  }

  private async paywallCache(): Promise<Record<string, CachedPaywall>> {
    try {
      const raw = await this.storage.getItem(PAYWALL_CACHE_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      return parsed && typeof parsed === 'object'
        ? (parsed as Record<string, CachedPaywall>)
        : {};
    } catch {
      return {};
    }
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
    const user = await this.storage.getItem('rh_user_id');
    if (user) return user;
    const anon = await this.storage.getItem('rh_anon_id');
    if (anon) return anon;
    const fresh = freshAnonId();
    await this.storage.setItem('rh_anon_id', fresh);
    return fresh;
  }

  private async identifyPayload(
    attributes?: Record<string, string>
  ): Promise<IdentifyPayload> {
    return {
      appUserId: await this.appUserId(),
      bundleId: this.device.bundleId ?? 'unknown',
      platform: this.device.platform,
      ...(this.device.osVersion ? { osVersion: this.device.osVersion } : {}),
      ...(this.device.deviceModel ? { deviceModel: this.device.deviceModel } : {}),
      ...(this.device.locale ? { locale: this.device.locale } : {}),
      ...(attributes ? { attributes } : {}),
    };
  }

  private async attributeNow(input: AttributePurchaseInput): Promise<void> {
    const txn = input.originalTransactionId?.trim();
    if (!txn) {
      this.log.warn('attributePurchase called without originalTransactionId — ignored');
      return;
    }
    const user = await this.appUserId();
    const sent = await this.sentTransactions();
    if (sent[txn] === user) {
      this.log.debug(`txn ${txn} already attributed to ${user} — skipped`);
      return;
    }
    sent[txn] = user;
    await this.storage.setItem('rh_sent_txns', JSON.stringify(sent));
    const payload: AttributePayload = {
      appUserId: user,
      bundleId: this.device.bundleId ?? 'unknown',
      platform: this.device.platform,
      originalTransactionId: txn,
      ...(input.productId ? { productId: input.productId } : {}),
      ...(input.jws ? { jws: input.jws } : {}),
    };
    await this.send(ATTRIBUTE_PATH, payload);
  }

  private async sentTransactions(): Promise<Record<string, string>> {
    try {
      const raw = await this.storage.getItem('rh_sent_txns');
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      return parsed && typeof parsed === 'object'
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  }

  private async reattributeSentTransactions(userId: string): Promise<void> {
    const sent = await this.sentTransactions();
    for (const [txn, sentAs] of Object.entries(sent)) {
      if (sentAs !== userId) {
        await this.attributeNow({ originalTransactionId: txn });
      }
    }
  }

  private async send(path: string, payload: unknown): Promise<void> {
    const body = JSON.stringify(payload);
    if (await this.deliver(path, body, MAX_ATTEMPTS)) {
      await this.flushQueue();
    } else {
      await this.enqueue(path, body);
    }
  }

  /**
   * Like `send`, but never ahead of the queue: with a backlog that will not
   * drain right now, the request joins the end of it.
   */
  private async sendBehindQueue(path: string, payload: unknown): Promise<void> {
    await this.flushQueue();
    if ((await this.queue.load()).length > 0) {
      await this.enqueue(path, JSON.stringify(payload));
      return;
    }
    await this.send(path, payload);
  }

  /** Keeps a request that could not be delivered for the next flush. Returns whether it was kept. */
  private async enqueue(path: string, body: string): Promise<boolean> {
    if (!(await this.queue.append({ path, body }))) {
      this.log.warn(`queue full or unwritable, dropped ${path}`);
      return false;
    }
    this.log.info(`queued ${path} for later delivery`);
    return true;
  }

  /**
   * Replays queued requests head first; stops at the first failure. The
   * queue is read again after each delivery rather than held across it, so
   * nothing appended meanwhile is lost to a stale copy, and only what was
   * delivered is removed.
   */
  private async flushQueue(): Promise<void> {
    for (;;) {
      const item = (await this.queue.load())[0];
      if (!item) return;
      this.log.debug(`flushing queued ${item.path}`);
      if (!(await this.deliver(item.path, await this.currentBody(item), 1))) return;
      if (item.path === ADSERVICES_PATH) await this.storage.setItem(ADSERVICES_SENT_KEY, '1');
      if (!(await this.queue.removeHead(item))) {
        // Left at the head, it would be sent again on every flush.
        this.log.error('could not rewrite the queue in storage; the rest waits for later');
        return;
      }
    }
  }

  /**
   * What a queued request sends now. An attribution goes out under the user
   * its transaction was last reported for: identify re-sends each one for
   * the new user straight away, and the server keeps whichever link lands
   * last, so an older one replayed after that would hand the purchase back
   * to a user the server has merged away.
   */
  private async currentBody(item: PendingRequest): Promise<string> {
    if (item.path !== ATTRIBUTE_PATH) return item.body;
    try {
      const payload = JSON.parse(item.body) as AttributePayload;
      const owner = (await this.sentTransactions())[payload.originalTransactionId];
      if (!owner || owner === payload.appUserId) return item.body;
      return JSON.stringify({ ...payload, appUserId: owner });
    } catch {
      return item.body;
    }
  }

  /**
   * True when delivered — or permanently rejected (a request the server
   * will never accept is dropped, not retried forever).
   */
  private async deliver(path: string, body: string, attempts: number): Promise<boolean> {
    return (await this.deliverResponse(path, body, attempts)) !== null;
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
    body: string,
    attempts: number
  ): Promise<{ status: number; text?: () => Promise<string> } | null> {
    let attempt = 0;
    while (attempt < attempts) {
      const headers = {
        'Content-Type': 'application/json',
        ...attestationHeaders(await this.resolveAttestation()),
      };
      try {
        const res = await this.fetchFn(`${this.baseUrl}${path}`, { method: 'POST', headers, body });
        if (res.status >= 200 && res.status < 300) return res;
        if (res.status === 401 && 'Authorization' in headers) {
          await this.handleUnauthorized();
          continue; // resend with refreshed auth; bounded by handleUnauthorized
        }
        if (res.status === 429 || res.status >= 500) {
          this.log.warn(`${res.status} from ${path}, backing off`);
        } else {
          this.log.error(`${res.status} from ${path}, dropped`);
          return res;
        }
      } catch (e) {
        this.log.debug(
          `network error on ${path}: ${e instanceof Error ? e.message : String(e)}`
        );
      }
      attempt++;
      if (attempt < attempts) await sleep(this.backoffMs(attempt - 1));
    }
    return null;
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

function freshAnonId(): string {
  const uuid =
    typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : fallbackUuid();
  return `$anon_${uuid.toLowerCase()}`;
}

function fallbackUuid(): string {
  let out = '';
  for (const c of 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx') {
    if (c === 'x' || c === 'y') {
      const r = (Math.random() * 16) | 0;
      out += (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    } else {
      out += c;
    }
  }
  return out;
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
