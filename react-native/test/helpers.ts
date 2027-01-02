import { HogClient, type ClientSeams } from '../src/client';
import { memoryStorage } from '../src/storage';
import type { AttestModule } from '../src/attestation';
import type { FetchLike, RevenueHogConfig, StorageAdapter } from '../src/types';

export interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface MockFetch {
  fetch: FetchLike;
  requests: Recorded[];
  /** The responses still to come. Push to it to script a later phase of a test. */
  script: ScriptedResponse[];
}

export type ScriptedResponse =
  | number
  | 'network-error'
  /** Never answers: the slow-network case the paywall timeout races. */
  | 'hang'
  | { status: number; json: string; retryAfter?: string };

/** Responses are consumed in order; once the script runs dry, everything is 200. */
export function mockFetch(script: ScriptedResponse[] = []): MockFetch {
  const requests: Recorded[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    requests.push({
      url,
      method: init.method,
      headers: init.headers,
      body: (init.body ? JSON.parse(init.body) : {}) as Record<string, unknown>,
    });
    const next = script.length > 0 ? (script.shift() as ScriptedResponse) : 200;
    if (next === 'network-error') throw new TypeError('Network request failed');
    if (next === 'hang') return new Promise(() => {});
    if (typeof next === 'object') {
      const { status, json, retryAfter = null } = next;
      const get = (name: string): string | null => (name.toLowerCase() === 'retry-after' ? retryAfter : null);
      return { status, text: async () => json, headers: { get } };
    }
    return { status: next };
  };
  return { fetch: fetchFn, requests, script };
}

/** Storage that does not answer for `keys` until it is unlocked, as a secure store while the phone is locked. */
export function lockedStorage(stored: Record<string, string>, ...keys: string[]) {
  const inner = memoryStorage();
  for (const [key, value] of Object.entries(stored)) void inner.setItem(key, value);
  const phone = {
    locked: true,
    storage: {
      ...inner,
      getItem: async (key: string) => {
        if (phone.locked && keys.includes(key)) throw new Error('locked');
        return inner.getItem(key);
      },
    },
  };
  return phone;
}

export function makeClient(
  transport: MockFetch,
  overrides: Partial<RevenueHogConfig> = {},
  storage: StorageAdapter = memoryStorage(),
  now?: () => number,
  seams: ClientSeams = {}
): { client: HogClient; storage: StorageAdapter } {
  const client = new HogClient(
    {
      baseUrl: 'https://example.test',
      bundleId: 'com.example.app',
      logLevel: 'silent',
      storage,
      fetch: transport.fetch,
      ...overrides,
    },
    {
      device: {
        bundleId: overrides.bundleId ?? 'com.example.app',
        platform: 'ios',
        osVersion: '17.0.0',
        deviceModel: 'iPhone15,2',
        locale: 'en-US',
        appVersion: '2.1.0',
      },
      backoffMs: () => 0,
      eventFlushDelayMs: -1,
      ...(now ? { now } : {}),
      ...seams,
    }
  );
  return { client, storage };
}

/** A native module rejection: an Error carrying the module's stable `code`. */
export function nativeError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

export interface FakeAttest extends AttestModule {
  supported: boolean;
  simulator: boolean;
  generateKeyCalls: number;
  attestKeyCalls: { keyId: string; challenge: string }[];
  /** Consumed in order; once dry, every call resolves `FAKE_ATTESTATION`. */
  attestKeyResults: (string | Error)[];
  integrityCalls: { nonce: string; cloudProjectNumber: string }[];
  /** Consumed in order; once dry, every call resolves `'integrity-token'`. */
  integrityResults: (string | Error)[];
  /** The attestation calls wait for this: a slow platform service. */
  hold?: Promise<void>;
}

/** Standard base64 of "fake-attestation". */
export const FAKE_ATTESTATION = 'ZmFrZS1hdHRlc3RhdGlvbg==';

/** Stands in for the `RevenueHogAttest` native module. Keys are `key_1`, `key_2`, ... */
export function fakeAttest(): FakeAttest {
  const take = (results: (string | Error)[], fallback: string): string => {
    const next = results.shift() ?? fallback;
    if (next instanceof Error) throw next;
    return next;
  };
  const fake: FakeAttest = {
    supported: true,
    simulator: false,
    generateKeyCalls: 0,
    attestKeyCalls: [],
    attestKeyResults: [],
    integrityCalls: [],
    integrityResults: [],
    isSupported: async () => fake.supported,
    isSimulator: async () => fake.simulator,
    generateKey: async () => `key_${++fake.generateKeyCalls}`,
    attestKey: async (keyId, challenge) => {
      fake.attestKeyCalls.push({ keyId, challenge });
      await fake.hold;
      return take(fake.attestKeyResults, FAKE_ATTESTATION);
    },
    requestIntegrityToken: async (nonce, cloudProjectNumber) => {
      fake.integrityCalls.push({ nonce, cloudProjectNumber });
      await fake.hold;
      return take(fake.integrityResults, 'integrity-token');
    },
  };
  return fake;
}
