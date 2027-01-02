import type { Logger } from './logger';
import { nativeModule } from './reactNative';
import type { FetchLike, StorageAdapter } from './types';

const CHALLENGE_PATH = '/api/sdk/v1/attest/challenge';
const ATTEST_PATH = '/api/sdk/v1/attest';
export const DEVICE_TOKEN_KEY = 'rh_device_token';
const ATTEST_KEY_ID_KEY = 'rh_attest_key_id';
const BACKOFF_UNTIL_KEY = 'rh_attest_backoff_until';
const DAY_MS = 24 * 60 * 60 * 1000;
/** In-session attempts when the platform's attestation service is unavailable. */
const MAX_ATTEMPTS = 3;

/**
 * The `RevenueHogAttest` native module: platform primitives only, so the
 * enrollment state machine below is testable without a device. Rejections
 * carry a stable `code`: `server_unavailable` and `invalid_key` on iOS,
 * `transient`, `unsupported` and `failed` on Android.
 */
export interface AttestModule {
  isSupported(): Promise<boolean>;
  /** An iOS simulator build or an Android emulator. */
  isSimulator(): Promise<boolean>;
  /** iOS. A new App Attest key id. */
  generateKey(): Promise<string>;
  /** iOS. `challenge` is the server's base64url string; resolves standard base64. */
  attestKey(keyId: string, challenge: string): Promise<string>;
  /** Android. A classic Play Integrity token for `nonce`. */
  requestIntegrityToken(nonce: string, cloudProjectNumber: string): Promise<string>;
  /**
   * Device and app context for the open ping (see src/context.ts). Optional:
   * binaries built before 0.8.0 do not have it.
   */
  getDeviceContext?(): Promise<Record<string, unknown>>;
  /**
   * Synchronous. Why this launch looks like a test (`ui-test`, `unit-test`,
   * `preview`, `switched-off`, `test-lab`, `monkey`) or `''` for an ordinary
   * launch. See src/automatedRun.ts. Optional: binaries built before 0.10.0
   * do not have it.
   */
  automatedRun?(): string;
  /**
   * Whether this device and process are ones automatic events are recorded on:
   * an iPhone, an iPad or an Android device, not an iPhone app on a Mac and not
   * an app extension. This one and the next three are optional: binaries built
   * before 0.11.0 do not have them. See src/capture.ts.
   */
  automaticEventsSupported?(): Promise<boolean>;
  /**
   * Watches the system for `names`, or carries on with other names. On Android
   * `rh_session` among them asks for the `RevenueHogAppState` events. `statuses`
   * is the last `RevenueHogPermissionStatuses` event, or `''`. Since 0.12.0 it
   * also forgets what it remembers for names that are missing, so it is called
   * with none as well.
   */
  startAutomaticEvents?(names: string[], methodWrapping: boolean, statuses: string): void;
  stopAutomaticEvents?(): void;
  /** Android: the app is about to ask for the rating prompt. */
  reviewPromptRequested?(): void;
  /**
   * JavaScript called `configure()` at `at` (epoch ms) and has said what to watch
   * for. Now the module looks up what began with the process, once: how long the
   * launch took, and on Android the push or the link behind it. This one and the
   * next three are optional: binaries built before 0.12.0 do not have them.
   */
  configured?(at: number): void;
  /**
   * Synchronous, from memory. Whether an earlier JavaScript of this process came
   * as far as `configured`. What this one finds has not started the app then.
   */
  isReload?(): boolean;
  /** Synchronous, from memory. iOS: whether the app opens every web address, like a browser. */
  isBrowser?(): boolean;
  /** iOS. The app's own pages, to tell apart in `rh_outside_link_opened`. Comes before `startAutomaticEvents`. */
  setOwnPages?(pages: string[]): void;
  /**
   * Whether this ID belongs to an anonymous account of Firebase Authentication,
   * says the native Firebase SDK. Null when that is not in the app or knows
   * another user. Optional: binaries built before 0.13.0 do not have it.
   */
  isGuestAccount?(userId: string): Promise<boolean | null>;
  /**
   * The keys that open the messages of the people who wrote on this device, as
   * one text, and `''` when there are none. Rejects when they cannot be read now,
   * as before the first unlock. Kept in the Keychain on iOS and sealed with the
   * Keystore on Android. This one and the next two are optional: binaries built
   * before 0.16.0 do not have them. See src/messageStore.ts.
   */
  messageKeys?(): Promise<string>;
  /** Replaces them, and removes them with `''`. Rejects when they are not kept. */
  keepMessageKeys?(text: string): Promise<void>;
  /** 32 random bytes as base64url without padding. JavaScript has none that nobody can guess. */
  newMessageKey?(): Promise<string>;
}

/**
 * Why a request is going out without a device token. Sent as the value of
 * `X-RevenueHog-Unattested` so the server can label the write.
 */
export type UnattestedReason = 'pending' | 'unsupported' | 'simulator' | 'enroll-failed';

/** How enrollment resolved for this session. */
export type AttestationOutcome =
  | { deviceToken: string }
  | { unattested: UnattestedReason };

const unattested = (reason: UnattestedReason): AttestationOutcome => ({ unattested: reason });

/** Enrolled requests carry the device token; everything else says why it doesn't. */
export function attestationHeaders(outcome: AttestationOutcome): Record<string, string> {
  return 'deviceToken' in outcome
    ? { Authorization: `Bearer ${outcome.deviceToken}` }
    : { 'X-RevenueHog-Unattested': outcome.unattested };
}

/**
 * Looks up the native module shipped in this package. Absent in Expo Go, on
 * the web and in any binary built before the package was installed; the
 * session then goes out unattested, exactly as before.
 */
export function detectAttestModule(): AttestModule | undefined {
  const found = nativeModule('RevenueHogAttest') as AttestModule | undefined;
  return typeof found?.isSupported === 'function' ? found : undefined;
}

/** A non-2xx answer from the attest endpoints. */
class ServerRejected extends Error {
  constructor(
    readonly status: number,
    readonly path: string
  ) {
    super(`HTTP ${status}`);
  }
}

/** Storage did not answer. A secure store does not while the phone is locked. */
class StorageSilent extends Error {}

/** The stable `code` of a native module rejection, if it has one. */
function errorCode(e: unknown): string | undefined {
  const code = e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

export interface AttestationDeps {
  /** Looked up when enrollment runs, not before. */
  module: () => AttestModule | undefined;
  fetch: FetchLike;
  baseUrl: string;
  platform: 'ios' | 'android';
  bundleId?: string;
  installId: () => Promise<string>;
  storage: StorageAdapter;
  log: Logger;
  now: () => number;
  /** Waits out the SDK's backoff before retry n (0-indexed). */
  backoff: (attempt: number) => Promise<void>;
}

/**
 * One-time device enrollment: challenge, then App Attest (iOS) or Play
 * Integrity (Android), then a device token. Run once per install by
 * `HogClient`; every outcome is final for the session, except `pending`: then
 * storage did not answer, and nothing was made in place of what may be there.
 * `enroll` never rejects.
 */
export class Attestation {
  constructor(private readonly deps: AttestationDeps) {}

  async enroll(): Promise<AttestationOutcome> {
    try {
      return await this.enrollNow();
    } catch (e) {
      if (e instanceof StorageSilent) {
        this.deps.log.debug('storage cannot be read, no device token for now');
        return unattested('pending');
      }
      this.deps.log.warn(`enrollment failed (${reasonOf(e)}), will retry next launch`);
      return unattested('enroll-failed');
    }
  }

  private async enrollNow(): Promise<AttestationOutcome> {
    const { log } = this.deps;
    const token = await this.read(DEVICE_TOKEN_KEY);
    if (token) return { deviceToken: token };
    const native = this.deps.module();
    if (!native) return unattested('unsupported');
    if (await native.isSimulator()) return unattested('simulator');
    if (!(await native.isSupported())) return unattested('unsupported');
    if (!this.deps.bundleId) {
      // The server could only answer "no such app", which would cost a day
      // of backoff for what is a configuration mistake.
      log.warn('bundleId unknown, enrollment skipped');
      return unattested('enroll-failed');
    }
    const until = Number(await this.read(BACKOFF_UNTIL_KEY));
    if (Number.isFinite(until) && until > this.deps.now()) {
      log.debug(`enrollment backing off until ${new Date(until).toISOString()}`);
      return unattested('enroll-failed');
    }
    let regenerated = false;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        return this.deps.platform === 'android'
          ? await this.attemptPlayIntegrity(native)
          : await this.attemptAppAttest(native);
      } catch (e) {
        const code = errorCode(e);
        if (code === 'server_unavailable' || code === 'transient') {
          // Apple guidance: keep the key, try again later. Play Integrity's
          // transient errors get the same treatment.
          log.warn('attestation service temporarily unavailable, retrying');
          if (attempt < MAX_ATTEMPTS - 1) await this.deps.backoff(attempt);
        } else if (code === 'invalid_key' && !regenerated) {
          log.warn('App Attest key rejected, regenerating once');
          regenerated = true;
          await this.remove(ATTEST_KEY_ID_KEY);
        } else if (code === 'unsupported') {
          log.debug('attestation is not available on this device');
          return unattested('unsupported');
        } else if (e instanceof ServerRejected && this.backsOff(e)) {
          log.warn(`${e.status} from ${e.path}, backing off 24h`);
          await this.write(BACKOFF_UNTIL_KEY, String(this.deps.now() + DAY_MS));
          return unattested('enroll-failed');
        } else {
          throw e;
        }
      }
    }
    return unattested('enroll-failed');
  }

  /** Whether a rejection is worth a day without trying again. */
  private backsOff(e: ServerRejected): boolean {
    // App not connected to any org yet. Back off so a pre-launch install
    // does not hammer the endpoint.
    if (e.status === 404 || e.status === 409) return true;
    // A build Play will not vouch for (debug, sideloaded, rooted) fails the
    // same way on every launch, and each try spends a Play Integrity request
    // from a daily quota. On iOS a 401 is just retried next launch.
    return this.deps.platform === 'android' && e.status === 401 && e.path === ATTEST_PATH;
  }

  private async attemptAppAttest(native: AttestModule): Promise<AttestationOutcome> {
    let keyId = await this.read(ATTEST_KEY_ID_KEY);
    if (!keyId) {
      keyId = await native.generateKey();
      await this.write(ATTEST_KEY_ID_KEY, keyId);
    }
    // Challenges are single-use, so every attempt fetches a fresh one.
    const { challenge } = await this.fetchChallenge();
    const attestation = await native.attestKey(keyId, challenge);
    return this.exchange({ keyId, attestation, challenge, bundleId: this.deps.bundleId });
  }

  private async attemptPlayIntegrity(native: AttestModule): Promise<AttestationOutcome> {
    const { challenge, cloudProjectNumber } = await this.fetchChallenge();
    if (!cloudProjectNumber) {
      // Nothing is persisted: the next launch asks again.
      this.deps.log.debug('the server has no Play Integrity project, staying unattested');
      return unattested('unsupported');
    }
    const integrityToken = await native.requestIntegrityToken(challenge, cloudProjectNumber);
    return this.exchange({
      platform: 'android',
      bundleId: this.deps.bundleId,
      challenge,
      integrityToken,
      installId: await this.deps.installId(),
    });
  }

  private async fetchChallenge(): Promise<{ challenge: string; cloudProjectNumber?: string }> {
    const answer = await this.post(CHALLENGE_PATH, '{}');
    const { challenge, playIntegrity } = answer;
    if (typeof challenge !== 'string' || !challenge) throw new Error('bad challenge response');
    const project =
      playIntegrity && typeof playIntegrity === 'object'
        ? (playIntegrity as Record<string, unknown>).cloudProjectNumber
        : undefined;
    return {
      challenge,
      ...(typeof project === 'string' && project ? { cloudProjectNumber: project } : {}),
    };
  }

  private async exchange(payload: Record<string, unknown>): Promise<AttestationOutcome> {
    const { deviceToken } = await this.post(ATTEST_PATH, JSON.stringify(payload));
    if (typeof deviceToken !== 'string' || !deviceToken) throw new Error('bad attest response');
    await this.write(DEVICE_TOKEN_KEY, deviceToken);
    this.deps.log.info('device enrolled');
    return { deviceToken };
  }

  private async post(path: string, body: string): Promise<Record<string, unknown>> {
    const res = await this.deps.fetch(`${this.deps.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    if (res.status < 200 || res.status >= 300) throw new ServerRejected(res.status, path);
    const parsed = typeof res.text === 'function' ? (JSON.parse(await res.text()) as unknown) : null;
    if (!parsed || typeof parsed !== 'object') throw new Error(`bad response from ${path}`);
    return parsed as Record<string, unknown>;
  }

  private async read(key: string): Promise<string | null> {
    try {
      return await this.deps.storage.getItem(key);
    } catch {
      throw new StorageSilent();
    }
  }

  // A write that fails must not stop enrollment: the outcome still holds
  // for the session, it just is not there on the next launch.

  private async write(key: string, value: string): Promise<void> {
    try {
      await this.deps.storage.setItem(key, value);
    } catch {
      this.deps.log.debug(`could not persist ${key}`);
    }
  }

  private async remove(key: string): Promise<void> {
    try {
      await this.deps.storage.removeItem(key);
    } catch {
      this.deps.log.debug(`could not remove ${key}`);
    }
  }
}

function reasonOf(e: unknown): string {
  return errorCode(e) ?? (e instanceof Error ? e.message : String(e));
}
