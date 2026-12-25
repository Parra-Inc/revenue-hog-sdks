import { describe, expect, it, vi } from 'vitest';
import { detectAttestModule } from '../src/attestation';
import { SDK_HEADER_VALUE } from '../src/context';
import type { ClientSeams } from '../src/client';
import { memoryStorage } from '../src/storage';
import type { StorageAdapter } from '../src/types';
import {
  FAKE_ATTESTATION,
  fakeAttest,
  lockedStorage,
  makeClient,
  mockFetch,
  nativeError,
  type MockFetch,
  type ScriptedResponse,
} from './helpers';

// Enrollment state machine, driven end to end through `HogClient` with a
// fake native module and a scripted transport. "aGVsbG8" is base64url for
// "hello".

const challenge = (value = 'aGVsbG8'): ScriptedResponse => ({
  status: 200,
  json: JSON.stringify({ challenge: value }),
});

const playChallenge = (value = 'aGVsbG8'): ScriptedResponse => ({
  status: 200,
  json: JSON.stringify({ challenge: value, playIntegrity: { cloudProjectNumber: '123456789012' } }),
});

const token = (value = 'dt_new'): ScriptedResponse => ({
  status: 200,
  json: JSON.stringify({ deviceToken: value }),
});

const paths = (transport: MockFetch): string[] =>
  transport.requests.map((r) => new URL(r.url).pathname);

const challengeCount = (transport: MockFetch): number =>
  paths(transport).filter((p) => p === '/api/sdk/v1/attest/challenge').length;

const android: ClientSeams['device'] = {
  bundleId: 'com.example.app',
  platform: 'android',
  osVersion: '35',
  locale: 'en-US',
};

function client(
  transport: MockFetch,
  seams: ClientSeams,
  storage: StorageAdapter = memoryStorage(),
  now?: () => number
) {
  return makeClient(transport, {}, storage, now, seams).client;
}

async function enrolledStorage(deviceToken = 'dt_old'): Promise<StorageAdapter> {
  const storage = memoryStorage();
  await storage.setItem('rh_device_token', deviceToken);
  return storage;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('attestation: App Attest (iOS)', () => {
  it('enrolls, then sends an authorized request', async () => {
    const transport = mockFetch([challenge(), token('dt_abc')]);
    const storage = memoryStorage();
    const native = fakeAttest();
    const c = client(transport, { attestModule: native }, storage);

    await c.identify('user_42');

    expect(paths(transport)).toEqual([
      '/api/sdk/v1/attest/challenge',
      '/api/sdk/v1/attest',
      '/api/sdk/v1/identify',
    ]);
    expect(transport.requests[0]?.body).toEqual({});
    expect(transport.requests[0]?.headers).toEqual({
      'Content-Type': 'application/json',
      'X-RevenueHog-SDK': SDK_HEADER_VALUE,
    });
    expect(native.generateKeyCalls).toBe(1);
    expect(native.attestKeyCalls).toEqual([{ keyId: 'key_1', challenge: 'aGVsbG8' }]);
    expect(transport.requests[1]?.body).toEqual({
      keyId: 'key_1',
      attestation: FAKE_ATTESTATION,
      challenge: 'aGVsbG8',
      bundleId: 'com.example.app',
    });
    const identify = transport.requests[2];
    expect(identify?.headers.Authorization).toBe('Bearer dt_abc');
    expect(identify?.headers['X-RevenueHog-Unattested']).toBeUndefined();
    expect(await storage.getItem('rh_device_token')).toBe('dt_abc');

    await c.setAttributes({ plan: 'pro' });
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_abc');
    expect(challengeCount(transport)).toBe(1);
  });

  it('a stored token skips enrollment entirely', async () => {
    const transport = mockFetch();
    const native = fakeAttest();
    const c = client(transport, { attestModule: native }, await enrolledStorage('dt_kept'));

    await c.identify('user_42');

    expect(paths(transport)).toEqual(['/api/sdk/v1/identify']);
    expect(transport.requests[0]?.headers.Authorization).toBe('Bearer dt_kept');
    expect(native.generateKeyCalls).toBe(0);
    expect(native.attestKeyCalls).toEqual([]);
  });

  it('reuses the persisted key id on the next launch', async () => {
    const storage = memoryStorage();
    const native = fakeAttest();
    native.attestKeyResults = [nativeError('failed')];

    await client(mockFetch([challenge()]), { attestModule: native }, storage).identify('u');
    expect(await storage.getItem('rh_attest_key_id')).toBe('key_1');

    const transport = mockFetch([challenge(), token()]);
    await client(transport, { attestModule: native }, storage).identify('u');
    expect(native.generateKeyCalls).toBe(1);
    expect(native.attestKeyCalls.map((call) => call.keyId)).toEqual(['key_1', 'key_1']);
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_new');
  });

  it('without the native module, goes out unsupported with no enrollment calls', async () => {
    const transport = mockFetch();
    const storage = memoryStorage();
    const c = client(transport, { attestModule: null }, storage);

    await c.identify('u');

    expect(paths(transport)).toEqual(['/api/sdk/v1/identify']);
    expect(transport.requests[0]?.headers.Authorization).toBeUndefined();
    expect(transport.requests[0]?.headers['X-RevenueHog-Unattested']).toBe('unsupported');
    expect(await storage.getItem('rh_attest_backoff_until')).toBeNull();
  });

  it('finds no native module outside React Native', () => {
    expect(detectAttestModule()).toBeUndefined();
  });

  it('an unsupported device sends the unsupported header', async () => {
    const transport = mockFetch();
    const native = fakeAttest();
    native.supported = false;
    const c = client(transport, { attestModule: native });

    await c.identify('u');

    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.headers['X-RevenueHog-Unattested']).toBe('unsupported');
    expect(native.generateKeyCalls).toBe(0);
  });

  it('a simulator sends the simulator header', async () => {
    const transport = mockFetch();
    const native = fakeAttest();
    native.simulator = true;
    const c = client(transport, { attestModule: native });

    await c.identify('u');

    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.headers.Authorization).toBeUndefined();
    expect(transport.requests[0]?.headers['X-RevenueHog-Unattested']).toBe('simulator');
    expect(native.generateKeyCalls).toBe(0);
  });

  it('an unknown bundle id skips enrollment without backing off', async () => {
    const transport = mockFetch();
    const storage = memoryStorage();
    const native = fakeAttest();
    const { client: c } = makeClient(transport, { bundleId: undefined }, storage, undefined, {
      attestModule: native,
      device: { platform: 'ios' },
    });

    await c.setAttributes({ a: 'b' });

    expect(paths(transport)).toEqual(['/api/sdk/v1/identify']);
    expect(transport.requests[0]?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
    expect(await storage.getItem('rh_attest_backoff_until')).toBeNull();
  });

  it('a request waits for enrollment under way', async () => {
    const transport = mockFetch([challenge(), token('dt_late')]);
    const native = fakeAttest();
    const gate = deferred();
    native.hold = gate.promise;
    const c = client(transport, { attestModule: native });

    const identify = c.identify('u');
    await vi.waitFor(() => expect(native.attestKeyCalls).toHaveLength(1));
    expect(paths(transport)).toEqual(['/api/sdk/v1/attest/challenge']);

    gate.resolve();
    await identify;

    expect(paths(transport).at(-1)).toBe('/api/sdk/v1/identify');
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_late');
  });

  it('slow enrollment goes out pending', async () => {
    const transport = mockFetch([challenge()]);
    const native = fakeAttest();
    native.hold = new Promise(() => {});
    const c = client(transport, { attestModule: native, enrollmentWaitMs: 20 });

    await c.identify('u');

    const identify = transport.requests.find((r) => r.url.endsWith('/identify'));
    expect(identify?.headers.Authorization).toBeUndefined();
    expect(identify?.headers['X-RevenueHog-Unattested']).toBe('pending');
  });

  it('requests queued behind a slow enrollment share one wait, not one each', async () => {
    const transport = mockFetch([challenge()]);
    const native = fakeAttest();
    native.hold = new Promise(() => {});
    const c = client(transport, { attestModule: native, enrollmentWaitMs: 150 });

    const started = Date.now();
    await Promise.all([
      c.identify('u'),
      c.setAttributes({ a: 'b' }),
      c.setAttributes({ c: 'd' }),
      c.setAttributes({ e: 'f' }),
    ]);

    // four waits in a row would take 600 ms
    expect(Date.now() - started).toBeLessThan(450);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('pending');
  });

  it('server_unavailable retries with the same key and a fresh challenge, then succeeds', async () => {
    const transport = mockFetch([challenge('Y2gx'), challenge('Y2gy'), challenge('Y2gz'), token('dt_ok')]);
    const native = fakeAttest();
    native.attestKeyResults = [nativeError('server_unavailable'), nativeError('server_unavailable')];
    const c = client(transport, { attestModule: native });

    await c.identify('u');

    expect(native.generateKeyCalls).toBe(1);
    expect(native.attestKeyCalls).toEqual([
      { keyId: 'key_1', challenge: 'Y2gx' },
      { keyId: 'key_1', challenge: 'Y2gy' },
      { keyId: 'key_1', challenge: 'Y2gz' },
    ]);
    expect(transport.requests[3]?.body.challenge).toBe('Y2gz');
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_ok');
  });

  it('server_unavailable three times goes unattested, keeping the key', async () => {
    const transport = mockFetch([challenge(), challenge(), challenge()]);
    const storage = memoryStorage();
    const native = fakeAttest();
    native.attestKeyResults = [
      nativeError('server_unavailable'),
      nativeError('server_unavailable'),
      nativeError('server_unavailable'),
    ];
    const c = client(transport, { attestModule: native }, storage);

    await c.identify('u');

    expect(challengeCount(transport)).toBe(3);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
    // the key survives for next launch, per Apple guidance
    expect(await storage.getItem('rh_attest_key_id')).toBe('key_1');
    expect(await storage.getItem('rh_attest_backoff_until')).toBeNull();
  });

  it('invalid_key regenerates once', async () => {
    const transport = mockFetch([challenge(), challenge(), token('dt_ok')]);
    const storage = memoryStorage();
    const native = fakeAttest();
    native.attestKeyResults = [nativeError('invalid_key')];
    const c = client(transport, { attestModule: native }, storage);

    await c.identify('u');

    expect(native.generateKeyCalls).toBe(2);
    expect(native.attestKeyCalls.map((call) => call.keyId)).toEqual(['key_1', 'key_2']);
    expect(await storage.getItem('rh_attest_key_id')).toBe('key_2');
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_ok');
  });

  it('a second invalid_key gives up for the session', async () => {
    const transport = mockFetch([challenge(), challenge()]);
    const native = fakeAttest();
    native.attestKeyResults = [nativeError('invalid_key'), nativeError('invalid_key')];
    const c = client(transport, { attestModule: native });

    await c.identify('u');

    expect(native.generateKeyCalls).toBe(2);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
  });

  it.each([404, 409])('%i from /attest backs off for 24 hours', async (status) => {
    let now = 1_700_000_000_000;
    const storage = memoryStorage();
    const transport = mockFetch([challenge(), status]);
    const native = fakeAttest();
    const launch = () => client(transport, { attestModule: native }, storage, () => now);

    await launch().identify('u');
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
    expect(challengeCount(transport)).toBe(1);
    expect(await storage.getItem('rh_attest_backoff_until')).toBe(String(now + 24 * 3600 * 1000));

    // "next launch" one hour later: still inside the window, so no new challenge
    now += 3600 * 1000;
    await launch().setAttributes({ a: 'b' });
    expect(challengeCount(transport)).toBe(1);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');

    // 25 hours later the window has passed and enrollment retries
    now += 25 * 3600 * 1000;
    await launch().setAttributes({ a: 'b' });
    expect(challengeCount(transport)).toBe(2);
  });

  it.each([401, 503])('%i from /attest fails without backing off, for a retry next launch', async (status) => {
    const storage = memoryStorage();
    const transport = mockFetch([challenge(), status, 200, challenge(), token('dt_later')]);
    const native = fakeAttest();

    await client(transport, { attestModule: native }, storage).identify('u');
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
    expect(await storage.getItem('rh_attest_backoff_until')).toBeNull();

    await client(transport, { attestModule: native }, storage).setAttributes({ a: 'b' });
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_later');
  });

  it('a network error on the challenge goes unattested', async () => {
    const transport = mockFetch(['network-error']);
    const c = client(transport, { attestModule: fakeAttest() });

    await c.identify('u');

    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
  });

  it('enrolls for the session even when nothing can be written', async () => {
    const transport = mockFetch([challenge(), token('dt_session')]);
    const full = {
      getItem: async () => null,
      setItem: () => Promise.reject(new Error('disk full')),
      removeItem: () => Promise.reject(new Error('disk full')),
    };
    const c = client(transport, { attestModule: fakeAttest() }, full);

    c.ensureEnrollmentStarted();
    await vi.waitFor(() => expect(transport.requests).toHaveLength(2));
    await c.setAttributes({ plan: 'pro' });

    expect(paths(transport)).toEqual(['/api/sdk/v1/attest/challenge', '/api/sdk/v1/attest']);
    expect(transport.requests[1]?.body.keyId).toBe('key_1');
  });

  // A secure store does not answer while the phone is locked, and a silent push can start the app then.
  describe('when storage does not answer', () => {
    it('goes on without the device token, makes nothing new, and has it again once it is unlocked', async () => {
      const transport = mockFetch();
      const native = fakeAttest();
      const phone = lockedStorage({ rh_device_token: 'dt_kept' }, 'rh_device_token');
      const c = client(transport, { attestModule: native }, phone.storage);

      c.ensureEnrollmentStarted();
      await c.identify('user_42');
      expect(paths(transport)).toEqual(['/api/sdk/v1/identify']);
      expect(transport.requests[0]?.headers['X-RevenueHog-Unattested']).toBe('pending');

      phone.locked = false;
      await c.setAttributes({ plan: 'pro' });
      expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_kept');
      expect(native.generateKeyCalls).toBe(0);
      expect(challengeCount(transport)).toBe(0);
    });

    it.each(['rh_attest_key_id', 'rh_attest_backoff_until'])(
      'does not take %s for missing either',
      async (key) => {
        const transport = mockFetch();
        const native = fakeAttest();
        const phone = lockedStorage({ rh_attest_key_id: 'key_old' }, key);
        const c = client(transport, { attestModule: native }, phone.storage);

        await c.identify('user_42');
        expect(paths(transport)).toEqual(['/api/sdk/v1/identify']);
        expect(native.generateKeyCalls).toBe(0);

        phone.locked = false;
        transport.script.push(challenge(), token());
        await c.setAttributes({ plan: 'pro' });
        expect(native.attestKeyCalls.map(({ keyId }) => keyId)).toEqual(['key_old']);
        expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_new');
      }
    );
  });
});

describe('attestation: 401 handling', () => {
  it('a 401 with a token clears it and re-enrolls once', async () => {
    const storage = await enrolledStorage('dt_old');
    const transport = mockFetch([401, challenge(), token('dt_new')]);
    const c = client(transport, { attestModule: fakeAttest() }, storage);

    await c.identify('u');

    expect(paths(transport)).toEqual([
      '/api/sdk/v1/identify',
      '/api/sdk/v1/attest/challenge',
      '/api/sdk/v1/attest',
      '/api/sdk/v1/identify',
    ]);
    expect(transport.requests[0]?.headers.Authorization).toBe('Bearer dt_old');
    expect(transport.requests[3]?.headers.Authorization).toBe('Bearer dt_new');
    expect(await storage.getItem('rh_device_token')).toBe('dt_new');
    expect(await storage.getItem('rh_queue')).toBeNull();
  });

  it('a second 401 goes unattested for the session', async () => {
    const storage = await enrolledStorage('dt_old');
    const transport = mockFetch([401, challenge(), token('dt_new'), 401]);
    const c = client(transport, { attestModule: fakeAttest() }, storage);

    await c.identify('u');

    const last = transport.requests.at(-1);
    expect(new URL(last?.url ?? '').pathname).toBe('/api/sdk/v1/identify');
    expect(last?.headers.Authorization).toBeUndefined();
    expect(last?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
    expect(await storage.getItem('rh_device_token')).toBeNull();

    // later calls in the same session stay unattested, no more enrolling
    const before = challengeCount(transport);
    await c.setAttributes({ a: 'b' });
    expect(challengeCount(transport)).toBe(before);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
  });

  it('a 401 while unattested is dropped, not queued', async () => {
    const storage = memoryStorage();
    const transport = mockFetch([401]);
    const c = client(transport, { attestModule: null }, storage);

    await c.setAttributes({ a: 'b' });

    expect(transport.requests).toHaveLength(1); // no retries on 401
    expect(await storage.getItem('rh_queue')).toBeNull();
  });
});

describe('attestation: Play Integrity (Android)', () => {
  it('enrolls with the challenge as the nonce, then sends an authorized request', async () => {
    const transport = mockFetch([playChallenge(), token('dt_android')]);
    const storage = memoryStorage();
    const native = fakeAttest();
    const c = client(transport, { attestModule: native, device: android }, storage);

    await c.identify('user_42');

    expect(paths(transport)).toEqual([
      '/api/sdk/v1/attest/challenge',
      '/api/sdk/v1/attest',
      '/api/sdk/v1/identify',
    ]);
    expect(native.integrityCalls).toEqual([{ nonce: 'aGVsbG8', cloudProjectNumber: '123456789012' }]);
    expect(native.generateKeyCalls).toBe(0);
    expect(transport.requests[1]?.body).toEqual({
      platform: 'android',
      bundleId: 'com.example.app',
      challenge: 'aGVsbG8',
      integrityToken: 'integrity-token',
      installId: await c.installId(),
    });
    expect(transport.requests[2]?.headers.Authorization).toBe('Bearer dt_android');
    expect(await storage.getItem('rh_device_token')).toBe('dt_android');
    expect(await storage.getItem('rh_attest_key_id')).toBeNull();
  });

  it('without playIntegrity in the challenge, goes out unsupported and persists nothing', async () => {
    const transport = mockFetch([challenge()]);
    const storage = memoryStorage();
    const native = fakeAttest();
    const c = client(transport, { attestModule: native, device: android }, storage);

    await c.identify('u');

    expect(paths(transport)).toEqual(['/api/sdk/v1/attest/challenge', '/api/sdk/v1/identify']);
    expect(transport.requests[1]?.headers['X-RevenueHog-Unattested']).toBe('unsupported');
    expect(native.integrityCalls).toEqual([]);
    expect(await storage.getItem('rh_device_token')).toBeNull();
    expect(await storage.getItem('rh_attest_backoff_until')).toBeNull();
  });

  it('transient retries with a fresh challenge, then succeeds', async () => {
    const transport = mockFetch([playChallenge('Y2gx'), playChallenge('Y2gy'), token('dt_ok')]);
    const native = fakeAttest();
    native.integrityResults = [nativeError('transient')];
    const c = client(transport, { attestModule: native, device: android });

    await c.identify('u');

    expect(native.integrityCalls.map((call) => call.nonce)).toEqual(['Y2gx', 'Y2gy']);
    expect(transport.requests[2]?.body.challenge).toBe('Y2gy');
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_ok');
  });

  it('transient three times goes unattested', async () => {
    const transport = mockFetch([playChallenge(), playChallenge(), playChallenge()]);
    const native = fakeAttest();
    native.integrityResults = [nativeError('transient'), nativeError('transient'), nativeError('transient')];
    const c = client(transport, { attestModule: native, device: android });

    await c.identify('u');

    expect(native.integrityCalls).toHaveLength(3);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
  });

  it('a device without Play services goes out unsupported', async () => {
    const transport = mockFetch([playChallenge()]);
    const native = fakeAttest();
    native.integrityResults = [nativeError('unsupported')];
    const c = client(transport, { attestModule: native, device: android });

    await c.identify('u');

    expect(native.integrityCalls).toHaveLength(1);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('unsupported');
  });

  it('any other Play Integrity failure goes out enroll-failed', async () => {
    const transport = mockFetch([playChallenge()]);
    const native = fakeAttest();
    native.integrityResults = [nativeError('failed')];
    const c = client(transport, { attestModule: native, device: android });

    await c.identify('u');

    expect(native.integrityCalls).toHaveLength(1);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
  });

  it('an emulator sends the simulator header', async () => {
    const transport = mockFetch();
    const native = fakeAttest();
    native.simulator = true;
    const c = client(transport, { attestModule: native, device: android });

    await c.identify('u');

    expect(paths(transport)).toEqual(['/api/sdk/v1/identify']);
    expect(transport.requests[0]?.headers['X-RevenueHog-Unattested']).toBe('simulator');
  });

  // A 401 here means Play would not vouch for this build, and it will not on
  // the next launch either, so it backs off like "app not connected" does.
  it.each([401, 404, 409])('%i from /attest backs off for 24 hours', async (status) => {
    let now = 1_700_000_000_000;
    const storage = memoryStorage();
    const transport = mockFetch([playChallenge(), status]);
    const native = fakeAttest();
    const launch = () => client(transport, { attestModule: native, device: android }, storage, () => now);

    await launch().identify('u');
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
    expect(await storage.getItem('rh_attest_backoff_until')).toBe(String(now + 24 * 3600 * 1000));

    // "next launch" inside the window: no challenge, no Play Integrity request
    now += 3600 * 1000;
    await launch().setAttributes({ a: 'b' });
    expect(challengeCount(transport)).toBe(1);
    expect(native.integrityCalls).toHaveLength(1);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');

    // 25 hours later the window has passed and enrollment retries
    now += 25 * 3600 * 1000;
    transport.script.push(playChallenge(), token('dt_later'));
    await launch().setAttributes({ a: 'b' });
    expect(native.integrityCalls).toHaveLength(2);
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_later');
  });

  it('401 from /attest/challenge does not back off', async () => {
    const storage = memoryStorage();
    const transport = mockFetch([401]);
    const native = fakeAttest();
    const c = client(transport, { attestModule: native, device: android }, storage);

    await c.identify('u');

    expect(native.integrityCalls).toEqual([]);
    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
    expect(await storage.getItem('rh_attest_backoff_until')).toBeNull();
  });

  it('503 from /attest fails without backing off, for a retry next launch', async () => {
    const storage = memoryStorage();
    const transport = mockFetch([playChallenge(), 503]);
    const c = client(transport, { attestModule: fakeAttest(), device: android }, storage);

    await c.identify('u');

    expect(transport.requests.at(-1)?.headers['X-RevenueHog-Unattested']).toBe('enroll-failed');
    expect(await storage.getItem('rh_attest_backoff_until')).toBeNull();
  });
});

describe('attestation: the rest of the SDK', () => {
  it('the paywall request does not wait for enrollment', async () => {
    const transport = mockFetch([challenge(), 200, token('dt_abc')]);
    const native = fakeAttest();
    const gate = deferred();
    native.hold = gate.promise;
    const c = client(transport, { attestModule: native, enrollmentWaitMs: 60_000 });

    c.ensureEnrollmentStarted();
    await vi.waitFor(() => expect(native.attestKeyCalls).toHaveLength(1));
    await c.paywall('pro', ['fb_monthly']);

    const first = transport.requests.at(-1);
    expect(new URL(first?.url ?? '').pathname).toBe('/api/sdk/v1/paywall');
    expect(first?.headers.Authorization).toBeUndefined();
    expect(first?.headers['X-RevenueHog-Unattested']).toBe('pending');

    // once enrolled, the paywall carries the token like everything else
    gate.resolve();
    await c.setAttributes({ a: 'b' });
    await c.paywall('plus', ['fb_monthly']);
    const second = transport.requests.at(-1);
    expect(new URL(second?.url ?? '').pathname).toBe('/api/sdk/v1/paywall');
    expect(second?.headers.Authorization).toBe('Bearer dt_abc');
    expect(second?.headers['X-RevenueHog-Unattested']).toBeUndefined();
  });

  it('enrollment starts once, however often it is asked for', async () => {
    const transport = mockFetch([challenge(), token()]);
    const native = fakeAttest();
    const c = client(transport, { attestModule: native });

    c.ensureEnrollmentStarted();
    c.ensureEnrollmentStarted();
    await Promise.all([c.setAttributes({ a: 'b' }), c.track('tap'), c.flush()]);
    c.ensureEnrollmentStarted();

    expect(challengeCount(transport)).toBe(1);
    expect(native.generateKeyCalls).toBe(1);
  });

  it('the churn survey read carries the attestation header', async () => {
    const transport = mockFetch([{ status: 200, json: '{}' }]);
    const c = client(transport, { attestModule: null });

    await c.churnSurvey();

    expect(transport.requests[0]?.method).toBe('GET');
    expect(transport.requests[0]?.headers).toEqual({
      'X-RevenueHog-Unattested': 'unsupported',
      'X-RevenueHog-SDK': SDK_HEADER_VALUE,
    });
  });

  it('reset keeps the device token and the key id', async () => {
    const transport = mockFetch([challenge(), token('dt_abc')]);
    const storage = memoryStorage();
    const c = client(transport, { attestModule: fakeAttest() }, storage);

    await c.identify('user_42');
    await c.reset();
    await c.setAttributes({ a: 'b' });

    expect(await storage.getItem('rh_device_token')).toBe('dt_abc');
    expect(await storage.getItem('rh_attest_key_id')).toBe('key_1');
    expect(transport.requests.at(-1)?.headers.Authorization).toBe('Bearer dt_abc');
    expect(challengeCount(transport)).toBe(1);
  });
});
