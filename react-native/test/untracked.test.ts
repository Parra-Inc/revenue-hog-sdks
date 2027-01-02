import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NAMES } from '../src/automaticEvents';
import { memoryStorage } from '../src/storage';
import type { FetchLike, RevenueHogConfig, StorageAdapter, UntrackedConfig } from '../src/types';
import { ERASED_KEYS, StopSwitch, UNTRACKED_SENT_KEY } from '../src/untracked';
import { SDK_VERSION } from '../src/version';
import { mockFetch, type ScriptedResponse } from './helpers';
import { keyStore } from './messageHelpers';
import { installModules } from './modules';

/** Lets everything run that has been set off. */
const settle = () => new Promise((r) => setTimeout(r, 5));

/** Storage that shows what is in it. */
function openStorage(stored: Record<string, string> = {}) {
  const values = new Map(Object.entries(stored));
  const storage: StorageAdapter = {
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => void values.set(key, value),
    removeItem: async (key) => void values.delete(key),
  };
  return { values, storage };
}

let uninstall = () => {};
afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.restoreAllMocks();
});

/** A new process: the SDK's modules are loaded again, storage stays. */
async function launch(
  storage: StorageAdapter | undefined,
  script: ScriptedResponse[] = [],
  modules: Record<string, unknown> = {},
  wrap: (fetch: FetchLike) => FetchLike = (f) => f
) {
  uninstall();
  const listeners = new Set<(state: string) => void>();
  uninstall = installModules({
    'react-native': {
      Platform: { OS: 'ios', constants: {} },
      NativeModules: {},
      AppState: {
        currentState: 'active',
        addEventListener: (_type: string, listener: (state: string) => void) => {
          listeners.add(listener);
          return { remove: () => void listeners.delete(listener) };
        },
      },
    },
    ...modules,
  });
  vi.resetModules();
  const sdk = (await import('../src/index')).default;
  const transport = mockFetch(script);
  const config = {
    baseUrl: 'https://example.test/',
    bundleId: 'com.example.app',
    logLevel: 'silent',
    enableInTests: true,
    storage,
    fetch: wrap(transport.fetch),
  } satisfies RevenueHogConfig;
  return {
    sdk,
    transport,
    listeners,
    configure: (more: RevenueHogConfig = {}) => sdk.configure({ ...config, ...more }),
    start: (more: UntrackedConfig = {}) => sdk.startWithoutTracking({ ...config, ...more }),
    paths: () => transport.requests.map((r) => r.url.split('/v1/')[1]),
  };
}

describe('startWithoutTracking', () => {
  it('sends the bundle ID and the platform and nothing else', async () => {
    const { values, storage } = openStorage();
    const inits: unknown[] = [];
    const app = await launch(storage, [], {}, (fetch) => (url, init) => {
      inits.push(init);
      return fetch(url, init);
    });
    app.start();
    await settle();
    expect(app.transport.requests).toEqual([
      {
        url: 'https://example.test/api/sdk/v1/untracked',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'RevenueHog',
          'Accept-Language': '*',
          'X-RevenueHog-SDK': `react-native/${SDK_VERSION}`,
        },
        body: { bundleId: 'com.example.app', platform: 'ios' },
      },
    ]);
    expect(inits).toEqual([expect.objectContaining({ credentials: 'omit' })]);
    expect([...values]).toEqual([[UNTRACKED_SENT_KEY, '1']]);
  });

  it('sends it once per install, and again only until the server has it', async () => {
    const { storage } = openStorage();
    for (const answer of ['network-error', 503, 429, 200] as const) {
      const app = await launch(storage, [answer]);
      app.start();
      await settle();
      expect(app.paths()).toEqual(['untracked']);
    }
    const later = await launch(storage);
    later.start();
    later.start();
    await settle();
    expect(later.paths()).toEqual([]);
  });

  it('sends one for two calls in a row', async () => {
    const app = await launch(openStorage().storage);
    app.start();
    app.start();
    await settle();
    expect(app.paths()).toEqual(['untracked']);
  });

  it('sends nothing when it could not remember that it did', async () => {
    const without = await launch(undefined);
    without.start();
    const { storage } = openStorage();
    const locked = await launch({ ...storage, getItem: () => Promise.reject(new Error('locked')) });
    locked.start();
    await settle();
    expect(without.paths()).toEqual([]);
    expect(locked.paths()).toEqual([]);
  });

  it('sends nothing in a test, and touches nothing', async () => {
    const { values, storage } = openStorage({ rh_user_id: 'u1' });
    const app = await launch(storage);
    app.start({ enableInTests: false });
    await settle();
    expect(app.paths()).toEqual([]);
    expect(values.get('rh_user_id')).toBe('u1');
  });

  it('stops what runs, and erases what it left', async () => {
    const { values, storage } = openStorage();
    const app = await launch(storage);
    app.configure();
    await app.sdk.identify('u1');
    await app.sdk.attributePurchase({ originalTransactionId: 'txn_1' });
    await app.sdk.track('not_sent_yet');
    await settle();
    expect(values.has('rh_install_id')).toBe(true);
    expect(values.has('rh_event_buffer')).toBe(true);
    const before = app.transport.requests.length;
    const listeners = [...app.listeners];

    app.start();
    await app.sdk.track('late');
    await app.sdk.identify('u2');
    listeners.forEach((listener) => listener('background'));
    await app.sdk.flush();
    await settle();

    expect(app.listeners.size).toBe(0);
    expect(app.paths().slice(before)).toEqual(['untracked']);
    expect([...values.keys()]).toEqual([UNTRACKED_SENT_KEY]);
  });

  it('leaves nothing behind of a request under way, also of a client before the last', async () => {
    const { values, storage } = openStorage();
    let fail = () => {};
    const held = new Promise<never>((_, reject) => {
      fail = () => reject(new TypeError('Network request failed'));
    });
    held.catch(() => undefined);
    const app = await launch(storage, [], {}, (fetch) => async (url, init) => {
      const answer = await fetch(url, init);
      return url.endsWith('/untracked') ? answer : held;
    });
    app.configure();
    void app.sdk.identify('u1');
    await settle();
    app.configure();
    await settle();
    const before = app.transport.requests.length;
    expect(before).toBeGreaterThan(0);

    app.start();
    await settle();
    fail();
    await new Promise((r) => setTimeout(r, 700)); // longer than the first wait before a retry

    expect(app.paths().slice(before)).toEqual(['untracked']);
    expect([...values.keys()]).toEqual([UNTRACKED_SENT_KEY]);
  });

  it('erases what an earlier launch left, but not a no to automatic events', async () => {
    const left = Object.fromEntries(ERASED_KEYS.map((key) => [key, 'x']));
    const { values, storage } = openStorage({
      ...left,
      app_own: 'stays',
      rh_auto_events: JSON.stringify({ off: true, day: '2026-12-31', counts: { rh_shared: 2 } }),
    });
    const app = await launch(storage);
    app.start();
    await settle();
    expect(Object.fromEntries(values)).toEqual({
      app_own: 'stays',
      rh_auto_events: '{"off":true}',
      [UNTRACKED_SENT_KEY]: '1',
    });
    const other = openStorage({ rh_auto_events: '{"kept":[]}' });
    (await launch(other.storage)).start();
    await settle();
    expect([...other.values.keys()]).toEqual([UNTRACKED_SENT_KEY]);
  });

  it('erases the keys to the messages, and nothing in a test that never started the SDK', async () => {
    const native = { ...keyStore().module, keepMessageKeys: vi.fn(async () => {}) };
    const modules = {
      'react-native': { Platform: { OS: 'ios', constants: {} }, NativeModules: { RevenueHogAttest: native } },
    };
    const app = await launch(openStorage().storage, [], modules);
    app.start({ enableInTests: false });
    await settle();
    expect(native.keepMessageKeys).not.toHaveBeenCalled();
    app.start();
    await settle();
    expect(native.keepMessageKeys.mock.calls).toEqual([['']]);
  });

  it('makes every other call a quiet no-op', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = await launch(openStorage().storage);
    app.start();
    await settle();
    await app.sdk.identify('u1');
    await app.sdk.track('milestone');
    await app.sdk.reset();
    await expect(app.sdk.presentChurnSurvey()).resolves.toEqual({ type: 'notShown' });
    await expect(app.sdk.sendFeedback({ kind: 'bug', message: 'It broke.' })).resolves.toEqual({
      status: 'rejected',
      reason: 'started without tracking',
    });
    await expect(app.sdk.paywall('pro', ['pro.monthly'])).resolves.toMatchObject({
      productIds: ['pro.monthly'],
      isFallback: true,
    });
    await expect(app.sdk.getInstallId()).rejects.toThrow('started without tracking');
    expect(app.paths()).toEqual(['untracked']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets configure() start over as a new install, right after it too', async () => {
    const { storage } = openStorage();
    const app = await launch(storage);
    app.configure();
    await app.sdk.identify('u1');
    const old = await app.sdk.getInstallId();
    await settle();
    const before = app.transport.requests.length;

    app.start();
    app.configure();
    const fresh = await app.sdk.getInstallId();
    await app.sdk.flush();
    await settle();

    expect(fresh).not.toBe(old);
    expect(await storage.getItem('rh_install_id')).toBe(fresh);
    const sent = JSON.stringify(app.transport.requests.slice(before));
    expect(sent).toContain(fresh);
    expect(sent).not.toContain(old);
    expect(sent).not.toContain('"u1"');
  });
});

describe('the stop switch', () => {
  it('waits for a write under way, but not for one that hangs', async () => {
    vi.useFakeTimers();
    try {
      const stop = new StopSwitch();
      const inner = memoryStorage();
      const storage = stop.storage({ ...inner, setItem: () => new Promise<void>(() => {}) });
      void storage.setItem('a', '1');
      let done = false;
      void stop.stop().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(1999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A new key has to be put into a list, or it stays on the device. */
it('knows every key of the SDK', () => {
  const src = join(__dirname, '../src');
  const found = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && file !== 'untracked.ts')
    .flatMap((file) => readFileSync(join(src, file), 'utf8').match(/(?<=')rh_[a-z_]+(?=')/g) ?? []);
  const events: string[] = Object.values(NAMES).flat();
  // Has its own rule, a part of a link, and what the native side keeps and `eraseKeys` erases.
  const others = ['rh_auto_events', 'rh_cid', 'rh_message_keys'];
  const keys = new Set(found.filter((name) => !events.includes(name) && !others.includes(name)));
  // The totals of screens have the name of their key.
  if (found.includes('rh_screens')) keys.add('rh_screens');
  expect([...keys].sort()).toEqual([...ERASED_KEYS].sort());
});
