import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomaticEvent } from '../src/automaticEvents';
import { memoryStorage } from '../src/storage';
import type { RevenueHogConfig, StorageAdapter } from '../src/types';
import { captureModule, newCaptureModule } from './captureModule';
import { lockedStorage, mockFetch } from './helpers';
import { installModules } from './modules';
import { expoWithNotifications, fakeLinking, fakeNotifications, tap } from './openers';
import {
  deviceEvents,
  expoIap,
  reactNativeIap12,
  reactNativeIap14,
  reactNativeIap15,
  reactNativeIap17,
} from './storeLibraries';

type Sdk = typeof import('../src/index').default;

/** The part of `react-native` that `configure()` looks at. */
function reactNative(OS: 'ios' | 'android', currentState = 'active') {
  const listeners = new Set<(state: string) => void>();
  const events = deviceEvents();
  return {
    events,
    listeners,
    emit: (state: string) => listeners.forEach((l) => l(state)),
    module: {
      Platform: { OS, constants: {} },
      NativeModules: {},
      DeviceEventEmitter: events,
      AppState: {
        currentState,
        addEventListener: (_type: string, listener: (state: string) => void) => {
          listeners.add(listener);
          return { remove: () => void listeners.delete(listener) };
        },
      },
    },
  };
}

let uninstall = () => {};
let clock = 0;
beforeEach(() => {
  clock = Date.UTC(2026, 11, 24, 12, 0, 0);
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  uninstall();
  uninstall = () => {};
  delete (globalThis as { expo?: unknown }).expo;
  vi.restoreAllMocks();
});

/** Lets everything run that has been set off. */
const settle = () => new Promise((r) => setTimeout(r, 0));

/** A new process: the SDK's modules are loaded again, storage stays. */
async function launch(
  modules: Record<string, unknown> = {},
  { storage = memoryStorage(), ...config }: RevenueHogConfig & { storage?: StorageAdapter } = {}
) {
  uninstall();
  uninstall = installModules(modules);
  vi.resetModules();
  const sdk: Sdk = (await import('../src/index')).default;
  const transport = mockFetch();
  const configure = (more: RevenueHogConfig = {}) =>
    sdk.configure({
      baseUrl: 'https://example.test',
      bundleId: 'com.example.app',
      logLevel: 'silent',
      enableInTests: true,
      storage,
      fetch: transport.fetch,
      ...config,
      ...more,
    });
  const batches = () =>
    transport.requests
      .filter((r) => r.url.endsWith('/events'))
      .map((r) => r.body as { events: { name: string; properties?: unknown }[]; sessions?: any[] });
  return {
    sdk,
    storage,
    transport,
    configure,
    batches,
    sent: () => batches().flatMap((b) => b.events.map((e) => [e.name, e.properties])),
    sessions: () => batches().flatMap((b) => b.sessions ?? []),
    paths: () => transport.requests.map((r) => r.url.split('/v1/')[1]),
  };
}

describe('a visit that begins while storage does not answer', () => {
  it.each(['rh_sessions', 'rh_auto_events'])('is counted from its start once %s can be read', async (key) => {
    const phone = lockedStorage({}, key);
    const rn = reactNative('ios');
    const app = await launch({ 'react-native': rn.module }, { storage: phone.storage });
    app.configure();
    await app.sdk.flush();
    expect(app.sessions()).toEqual([]);
    phone.locked = false;
    clock += 60_000;
    rn.emit('inactive');
    rn.emit('background');
    await app.sdk.flush();
    clock += 5000;
    rn.emit('active');
    await app.sdk.flush();
    expect(app.sessions().at(-1)).toMatchObject({ sessions: 1, cold: 1, seconds: 60 });
  });

  it('is still a new one after the app was left for a moment', async () => {
    const phone = lockedStorage({}, 'rh_sessions');
    phone.locked = false;
    const rn = reactNative('ios');
    const first = await launch({ 'react-native': rn.module }, { storage: phone.storage });
    first.configure();
    await first.sdk.flush();
    phone.locked = true;
    const app = await launch({ 'react-native': rn.module }, { storage: phone.storage });
    app.configure();
    rn.emit('background');
    await app.sdk.flush();
    phone.locked = false;
    clock += 5000;
    rn.emit('active');
    clock += 10_000;
    await app.sdk.flush();
    expect(app.sessions().at(-1)).toMatchObject({ sessions: 2, cold: 2, seconds: 10 });
  });
});

describe('events that cannot go out', () => {
  it('stay in the buffer while the queue takes none', async () => {
    const queued = JSON.stringify(Array(100).fill({ path: '/api/sdk/v1/attribute', body: '{}' }));
    const storage = memoryStorage();
    await storage.setItem('rh_queue', queued);
    const app = await launch({}, { storage });
    app.configure();
    app.transport.script.push(...Array(8).fill('network-error'));
    await app.sdk.track('own');
    await app.sdk.flush();
    expect(app.batches().length).toBeGreaterThan(0);
    app.transport.script.length = 0;
    app.transport.requests.length = 0;
    await app.sdk.flush();
    expect(app.sent()).toEqual([['own', undefined]]);
  });

  it('stay in the buffer while nobody can read the switches', async () => {
    const phone = lockedStorage({}, 'rh_auto_events');
    phone.locked = false;
    const app = await launch({ 'react-native': reactNative('ios').module }, { storage: phone.storage });
    app.configure();
    await app.sdk.restoreFinished(true);
    phone.locked = true;
    app.configure(); // reads them again
    await app.sdk.track('own');
    await app.sdk.flush();
    expect(app.sent()).toEqual([['own', undefined]]);
    phone.locked = false;
    await app.sdk.flush();
    expect(app.sent().map(([name]) => name)).toEqual(['own', 'rh_restore_finished']);
  });
});

describe('sessions from AppState', () => {
  it('counts the launch, and sends the totals when the app is left', async () => {
    const rn = reactNative('ios');
    const app = await launch({ 'react-native': rn.module });
    app.configure();
    await app.sdk.flush();
    expect(app.paths()).toContain('open');
    expect(app.sessions()).toMatchObject([{ sessions: 1, cold: 1, seconds: 0 }]);
    clock += 12_000;
    rn.emit('inactive');
    rn.emit('background');
    await app.sdk.flush();
    expect(app.sessions()[1]).toMatchObject({ sessions: 1, cold: 1, seconds: 12 });
    clock += 60_000;
    rn.emit('background');
    rn.emit('active');
    clock += 3000;
    rn.emit('inactive');
    rn.emit('background');
    await app.sdk.flush();
    expect(app.sessions().at(-1)).toMatchObject({ sessions: 2, cold: 1, seconds: 15 });
    expect(new Set(app.sessions().map((s) => s.key)).size).toBe(1);
  });

  it('a launch in the background is no session, and no open either', async () => {
    const rn = reactNative('ios', 'background');
    const app = await launch({ 'react-native': rn.module });
    app.configure();
    await app.sdk.flush();
    expect(app.transport.requests).toEqual([]);
    rn.emit('active');
    clock += 5000;
    rn.emit('background');
    await app.sdk.flush();
    expect(app.paths()).toContain('open');
    expect(app.sessions().at(-1)).toMatchObject({ sessions: 1, cold: 1, seconds: 5 });
  });

  it('without AppState nothing is counted, because nobody says when the app is left', async () => {
    const app = await launch({ 'react-native': { Platform: { OS: 'ios' }, NativeModules: {} } });
    app.configure();
    await app.sdk.track('own');
    await app.sdk.flush();
    expect(app.sent()).toEqual([['own', undefined]]);
    expect(app.sessions()).toEqual([]);
  });

  it('configure() again is the same session, with one listener', async () => {
    const rn = reactNative('ios');
    const app = await launch({ 'react-native': rn.module });
    app.configure();
    clock += 5000;
    app.configure();
    expect(rn.listeners.size).toBe(1);
    clock += 5000;
    rn.emit('background');
    await app.sdk.flush();
    expect(app.sessions().at(-1)).toMatchObject({ sessions: 1, cold: 1, seconds: 10 });
  });

  it('configure() again leaves one timer for the next day', async () => {
    const app = await launch({ 'react-native': reactNative('ios').module });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      app.configure();
      app.configure();
      await vi.advanceTimersByTimeAsync(60_000); // the short ones are through
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays off in a test run', async () => {
    const rn = reactNative('ios');
    const app = await launch({ 'react-native': rn.module, 'expo-iap': expoIap().module });
    app.configure({ enableInTests: false });
    rn.emit('active');
    rn.emit('background');
    await app.sdk.purchaseStarted('pro');
    await app.sdk.setAutomaticEventsEnabled(true);
    await app.sdk.flush();
    expect(rn.listeners.size).toBe(0);
    expect(app.transport.requests).toEqual([]);
    expect(await app.storage.getItem('rh_sessions')).toBeNull();
  });
});

describe('setAutomaticEventsEnabled around configure()', () => {
  it('before configure(): nothing is recorded, not even the launch', async () => {
    const rn = reactNative('ios');
    const app = await launch({ 'react-native': rn.module });
    await app.sdk.setAutomaticEventsEnabled(false);
    app.configure();
    await app.sdk.flush();
    clock += 5000;
    rn.emit('background');
    await app.sdk.flush();
    expect(app.batches()).toEqual([]);
    expect(await app.storage.getItem('rh_sessions')).toBeNull();
    // Remembered, so the next launch needs no call.
    const next = await launch({ 'react-native': rn.module }, { storage: app.storage });
    next.configure();
    await next.sdk.flush();
    expect(next.batches()).toEqual([]);
  });

  it('while the SDK is off for a test: it holds once it is on', async () => {
    const app = await launch({ 'react-native': reactNative('ios').module });
    app.configure({ enableInTests: false });
    await app.sdk.setAutomaticEventsEnabled(false);
    app.configure();
    await app.sdk.restoreFinished(true);
    await app.sdk.flush();
    expect(app.batches()).toEqual([]);
  });

  it('right after configure(): the same', async () => {
    const rn = reactNative('ios');
    const app = await launch({ 'react-native': rn.module });
    app.configure();
    void app.sdk.setAutomaticEventsEnabled(false);
    await app.sdk.flush();
    clock += 5000;
    rn.emit('background');
    await app.sdk.flush();
    expect(app.batches()).toEqual([]);
    expect(await app.storage.getItem('rh_sessions')).toBeNull();
  });

  it('holds for a request of the client before, which waits for its next attempt', async () => {
    const app = await launch({ 'react-native': reactNative('ios').module });
    app.configure();
    await app.sdk.restoreFinished(true);
    await app.sdk.track('own');
    app.transport.requests.length = 0;
    clock += 5000;
    app.transport.script.push('network-error');
    const sending = app.sdk.flush();
    await vi.waitFor(() => expect(app.batches()).toHaveLength(1));
    app.configure();
    await app.sdk.setAutomaticEventsEnabled(false);
    await sending;
    const [first, ...later] = app.batches().map((b) => b.events.map((e) => e.name));
    expect(first).toEqual(['rh_restore_finished', 'own']);
    // Both clients send it, with one id.
    expect(later).toEqual([['own'], ['own']]);
    expect(app.sessions()).toHaveLength(1);
  });

  it('holds for every configure() of this launch, also when storage keeps nothing', async () => {
    const app = await launch({ 'react-native': reactNative('ios').module });
    app.configure({ storage: undefined }); // each client has a memory of its own then
    await app.sdk.setAutomaticEventsEnabled(false);
    app.configure({ storage: undefined });
    await app.sdk.restoreFinished(true);
    await app.sdk.flush();
    expect(app.transport.requests.length).toBeGreaterThan(0); // the open ping
    expect(app.batches()).toEqual([]);
  });

  it('the last word counts, not what was said before the first configure()', async () => {
    const app = await launch({ 'react-native': reactNative('ios').module });
    await app.sdk.setAutomaticEventsEnabled(false);
    app.configure();
    await app.sdk.setAutomaticEventsEnabled(true); // the person agreed
    app.configure();
    await app.sdk.restoreFinished(true);
    await app.sdk.flush();
    expect(app.sent()).toEqual([['rh_restore_finished', { ok: true }]]);
  });

  it('switched on after consent, the running session counts from there', async () => {
    const rn = reactNative('ios');
    const app = await launch({ 'react-native': rn.module });
    app.configure();
    await app.sdk.setAutomaticEventsEnabled(false);
    clock += 60_000;
    await app.sdk.setAutomaticEventsEnabled(true);
    clock += 5000;
    rn.emit('background');
    await app.sdk.flush();
    expect(app.sessions()).toMatchObject([{ sessions: 1, cold: 1, seconds: 5 }]);
  });
});

describe('purchases that the store libraries report', () => {
  const CANCEL = { code: 'user-cancelled', message: 'User cancelled', productId: 'pro.monthly' };

  it('expo-iap: cancelled and failed, also with autoAttribution off', async () => {
    const iap = expoIap();
    const app = await launch(
      { 'react-native': reactNative('ios').module, 'expo-iap': iap.module },
      { autoAttribution: false, automaticEvents: ['purchases'] }
    );
    app.configure();
    iap.emitter.emit('purchase-error', CANCEL);
    clock += 60_000;
    iap.emitter.emit('purchase-error', { code: 'network-error', productId: 'pro.yearly' });
    iap.emitter.emit('purchase-updated', { id: '1', productId: 'pro.yearly', platform: 'ios' });
    await app.sdk.flush();
    expect(app.sent()).toEqual([
      ['rh_purchase_cancelled', { product: 'pro.monthly' }],
      ['rh_purchase_failed', { product: 'pro.yearly', reason: 'network' }],
    ]);
    expect(app.paths()).not.toContain('attribute');
  });

  it('react-native-iap 12: through the events the app listens to', async () => {
    const rn = reactNative('android');
    const iap = reactNativeIap12(rn.events);
    const app = await launch(
      { 'react-native': rn.module, 'react-native-iap': iap.module },
      { autoAttribution: false, automaticEvents: ['purchases'] }
    );
    app.configure();
    expect(iap.native).toEqual([]);
    await app.sdk.purchaseStarted('pro.monthly');
    rn.events.emit('purchase-error', { code: 'E_USER_CANCELLED', responseCode: 1, message: '' });
    await app.sdk.flush();
    expect(app.sent()).toEqual([
      ['rh_purchase_started', { product: 'pro.monthly' }],
      ['rh_purchase_cancelled', { product: 'pro.monthly' }],
    ]);
  });

  it('react-native-iap 14.7.16 and later: also after the app closed its connection', async () => {
    const rn = reactNative('ios');
    const iap = reactNativeIap15();
    const app = await launch(
      { 'react-native': rn.module, 'react-native-iap': iap.module },
      { automaticEvents: ['purchases'] }
    );
    app.configure();
    await iap.module.endConnection();
    rn.emit('inactive'); // the purchase sheet comes up
    iap.fail(CANCEL);
    await iap.module.endConnection();
    clock += 60_000;
    await app.sdk.purchaseStarted('pro.yearly');
    iap.fail({ code: 'user-cancelled' });
    await app.sdk.flush();
    expect(app.sent()).toEqual([
      ['rh_purchase_cancelled', { product: 'pro.monthly' }],
      ['rh_purchase_started', { product: 'pro.yearly' }],
      ['rh_purchase_cancelled', { product: 'pro.yearly' }],
    ]);
  });

  it('attributes a purchase after the app closed its connection', async () => {
    const rn = reactNative('ios');
    const iap = reactNativeIap15();
    const app = await launch({ 'react-native': rn.module, 'react-native-iap': iap.module });
    app.configure();
    await iap.module.endConnection();
    rn.emit('inactive'); // the purchase sheet comes up
    iap.buy({ id: '11', originalTransactionIdentifierIOS: '10', productId: 'pro', platform: 'ios' });
    await app.sdk.flush();
    const attributed = app.transport.requests.filter((r) => r.url.endsWith('/attribute'));
    expect(attributed.map((r) => r.body.originalTransactionId)).toEqual(['10']);
  });

  it("configure() again leaves the app's own listeners alone, also in react-native-iap 14", async () => {
    const iap = reactNativeIap14();
    const app = await launch({
      'react-native': reactNative('ios').module,
      'react-native-iap': iap.module,
    });
    app.configure();
    const bought = vi.fn();
    const failed = vi.fn();
    iap.module.purchaseUpdatedListener(bought);
    iap.module.purchaseErrorListener(failed);
    app.configure();
    app.configure({ autoAttribution: false, enableAutomaticEvents: false });
    iap.buy({ id: '1' });
    iap.fail(CANCEL);
    expect(bought).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('an unfinished purchase is left to an app that listens later, and attributed once', async () => {
    const purchase = { transactionId: '11', originalTransactionIdentifierIOS: '10', productId: 'pro' };
    const rn = reactNative('ios');
    const iap12 = reactNativeIap12(rn.events, [purchase]);
    const iap17 = reactNativeIap17();
    for (const { module } of [iap12, iap17]) {
      const app = await launch({ 'react-native': rn.module, 'react-native-iap': module });
      app.configure();
      app.configure();
      if (module === iap17.module) iap17.buy(purchase);
      else expect(iap12.native).toEqual([]);
      const heard = vi.fn();
      module.purchaseUpdatedListener(heard);
      iap17.repeat(purchase);
      await app.sdk.flush();
      expect(heard.mock.calls).toEqual([[purchase]]);
      const attributed = app.transport.requests.filter((r) => r.url.endsWith('/attribute'));
      expect(attributed.map((r) => r.body.originalTransactionId)).toEqual(['10']);
    }
  });

  it('does not listen when the purchases group is left out, or everything is off', async () => {
    const configs: RevenueHogConfig[] = [
      { automaticEvents: ['sessions'] },
      { enableAutomaticEvents: false },
    ];
    for (const config of configs) {
      const iap = expoIap();
      const app = await launch({ 'react-native': reactNative('ios').module, 'expo-iap': iap.module }, config);
      app.configure();
      expect(iap.emitter.count('purchase-error')).toBe(0);
      expect(iap.emitter.count('purchase-updated')).toBe(1); // attribution is something else
    }
  });

  it('configure() again leaves one listener of each kind', async () => {
    const iap = expoIap();
    const app = await launch({ 'react-native': reactNative('ios').module, 'expo-iap': iap.module });
    app.configure();
    app.configure();
    expect(iap.emitter.count('purchase-error')).toBe(1);
    expect(iap.emitter.count('purchase-updated')).toBe(1);
    app.configure({ autoAttribution: false, enableAutomaticEvents: false });
    expect(iap.emitter.count('purchase-error')).toBe(0);
    expect(iap.emitter.count('purchase-updated')).toBe(0);
  });
});

/** An app with the native module in its build. */
async function withModule(os: 'ios' | 'android', config: RevenueHogConfig = {}, state = 'active') {
  const rn = reactNative(os, state);
  const native = captureModule(rn.events);
  native.app.state = state;
  const launched = await launch(
    { 'react-native': { ...rn.module, NativeModules: { RevenueHogAttest: native.module } } },
    config
  );
  return { ...launched, native, rn };
}

describe('what the native module watches for', () => {
  it('is recorded with everything else', async () => {
    const { sdk, configure, native, sent } = await withModule('ios', { automaticEvents: ['sharing', 'screenshots'] });
    configure();
    await sdk.flush();
    expect(native.calls).toEqual([['start', ['rh_shared', 'rh_screenshot_taken'], true, '']]);
    native.see('rh_shared', { completed: true, to: 'copy' });
    await sdk.track('own');
    await sdk.flush();
    expect(sent()).toEqual([
      ['rh_shared', { completed: true, to: 'copy' }],
      ['own', undefined],
    ]);
  });

  it('is watched from a launch in the background on, to see the app come forward', async () => {
    const { sdk, configure, native } = await withModule('android', {}, 'background');
    configure();
    await sdk.flush();
    expect(native.calls).toHaveLength(1);
  });

  it('is off from the start after setAutomaticEventsEnabled(false)', async () => {
    const { sdk, configure, native } = await withModule('android');
    await sdk.setAutomaticEventsEnabled(false);
    configure();
    await sdk.flush();
    expect(native.calls).toEqual([]);
    await sdk.setAutomaticEventsEnabled(true);
    expect(native.calls).toHaveLength(1);
  });

  it('configure() again starts over with the new options', async () => {
    const { sdk, configure, native } = await withModule('ios');
    configure();
    await sdk.flush();
    configure({ enableMethodWrapping: false, automaticEvents: ['screenshots'] });
    await sdk.flush();
    expect(native.calls.map(([call]) => call)).toEqual(['start', 'stop', 'start']);
    expect(native.calls[2]).toEqual(['start', ['rh_screenshot_taken'], false, '']);
    expect(native.listeners()).toBe(3);
    configure({ enableInTests: false });
    expect(native.calls.at(-1)).toEqual(['stop']);
    expect(native.listeners()).toBe(0);
  });

  it('reviewPromptRequested() reaches it on Android, and does nothing on iOS', async () => {
    for (const [os, calls] of [['android', ['start', 'reviewPromptRequested']], ['ios', ['start']]] as const) {
      const { sdk, configure, native } = await withModule(os, { automaticEvents: ['reviewPrompt'] });
      configure();
      await sdk.flush();
      await sdk.reviewPromptRequested();
      expect(native.calls.map(([call]) => call)).toEqual(calls);
    }
  });

  it('is not missed in Expo Go, where there is no such module', async () => {
    const { sdk, configure, sent, sessions } = await launch({
      'react-native': reactNative('android').module,
    });
    configure();
    await sdk.reviewPromptRequested();
    await sdk.restoreFinished(true);
    await sdk.flush();
    expect(sent()).toEqual([['rh_restore_finished', { ok: true }]]);
    expect(sessions()).toHaveLength(1);
  });
});

describe('sessions on Android with the native module', () => {
  it('a purchase sheet or a permission question is not leaving, however long it is open', async () => {
    const { sdk, configure, rn, sessions, transport } = await withModule('android');
    configure();
    await sdk.flush();
    transport.requests.splice(0);
    clock += 10_000;
    rn.emit('background');
    clock += 90_000;
    rn.emit('active');
    clock += 5000;
    await settle();
    expect(transport.requests).toEqual([]);
    await sdk.flush();
    expect(sessions()).toMatchObject([{ sessions: 1, cold: 1, seconds: 105 }]);
  });

  it('leaving is, and it counts when it happened, not when JavaScript heard of it', async () => {
    const { sdk, configure, native, rn, sessions, transport } = await withModule('android');
    configure();
    await sdk.flush();
    transport.requests.splice(0);
    clock += 10_000;
    rn.emit('background');
    native.moved('background');
    await settle();
    expect(sessions()).toMatchObject([{ sessions: 1, cold: 1, seconds: 10 }]);
    // Back within 30 seconds, and heard of late both times.
    const back = clock + 29_000;
    clock = back + 5000;
    native.moved('active', back);
    rn.emit('active');
    const left = back + 7000;
    clock = left + 40_000;
    native.moved('background', left);
    await settle();
    expect(sessions().at(-1)).toMatchObject({ sessions: 1, cold: 1, seconds: 17 });
    native.moved('active');
    clock += 3000;
    native.moved('background');
    await settle();
    expect(sessions().at(-1)).toMatchObject({ sessions: 2, cold: 1, seconds: 20 });
    expect(transport.requests).toHaveLength(3);
  });

  it('the first word of the module puts right what AppState said before', async () => {
    const { sdk, configure, rn, sessions } = await withModule('android');
    configure();
    rn.emit('background'); // a permission question, right at the start
    await sdk.flush();
    clock += 50_000;
    rn.emit('active');
    clock += 5000;
    await sdk.flush();
    expect(sessions().at(-1)).toMatchObject({ sessions: 1, cold: 1, seconds: 55 });
  });

  it('an app that was left before the module looked', async () => {
    const { sdk, configure, native, sessions } = await withModule('android');
    native.app.state = 'background';
    configure();
    await sdk.flush();
    clock += 60_000;
    native.moved('active');
    clock += 5000;
    native.moved('background');
    await settle();
    expect(sessions().at(-1)).toMatchObject({ sessions: 2, cold: 1, seconds: 5 });
  });

  it('a launch in the background is no session until the app comes forward', async () => {
    const { sdk, configure, native, sessions, transport } = await withModule('android', {}, 'background');
    configure();
    await sdk.flush();
    await settle();
    expect(transport.requests).toEqual([]);
    native.moved('active');
    clock += 5000;
    native.moved('background');
    await settle();
    expect(sessions()).toMatchObject([{ sessions: 1, cold: 1, seconds: 5 }]);
  });

  it('without sessions the module leaves the app alone, and AppState says when to send', async () => {
    const { sdk, configure, native, rn, sent } = await withModule('android', { automaticEvents: ['permissions'] });
    configure();
    await sdk.flush();
    expect(native.names()).toEqual(['rh_permission_answered']);
    await sdk.track('own');
    rn.emit('background');
    await settle();
    expect(sent()).toEqual([['own', undefined]]);
  });

  it('configure() again asks the module again, and goes on with the same session', async () => {
    const { sdk, configure, native, rn, sessions } = await withModule('android');
    configure();
    await sdk.flush();
    clock += 5000;
    rn.emit('background'); // a purchase sheet
    configure();
    await sdk.flush();
    clock += 60_000;
    rn.emit('active');
    await sdk.flush();
    expect(native.calls.map(([call]) => call)).toEqual(['start', 'stop', 'start']);
    expect(sessions().at(-1)).toMatchObject({ sessions: 1, cold: 1, seconds: 65 });
  });

  it.each([
    ['in Expo Go', undefined],
    ['in a build made before 0.11.0', { startAutomaticEvents: undefined, stopAutomaticEvents: undefined }],
  ])('%s AppState decides, so a purchase sheet counts as leaving', async (_where, lacks) => {
    const rn = reactNative('android');
    const module = lacks && { ...captureModule(rn.events).module, ...lacks };
    const app = await launch({ 'react-native': { ...rn.module, NativeModules: { RevenueHogAttest: module } } });
    app.configure();
    await app.sdk.flush();
    clock += 10_000;
    rn.emit('background');
    await settle();
    expect(app.sessions().at(-1)).toMatchObject({ sessions: 1, cold: 1, seconds: 10 });
    clock += 90_000;
    rn.emit('active');
    clock += 5000;
    rn.emit('background');
    await settle();
    expect(app.sessions().at(-1)).toMatchObject({ sessions: 2, cold: 1, seconds: 15 });
  });
});

describe('what opened the app', () => {
  const COLD_TAP = ['rh_notification_opened', { cold: true, button: false, remote: true }];
  const WARM_LINK = ['rh_opened_from_link', { cold: false, kind: 'app' }];

  /** A phone with an app that links and the notifications of `expo-notifications` can open. */
  function openable(OS: 'ios' | 'android' = 'ios', native?: ReturnType<typeof captureModule>) {
    const rn = reactNative(OS);
    const linking = fakeLinking();
    const notifications = fakeNotifications();
    (globalThis as { expo?: unknown }).expo = expoWithNotifications;
    const modules = {
      'react-native': {
        ...rn.module,
        Linking: linking.module,
        NativeModules: { LinkingManager: {}, RevenueHogAttest: native?.module },
        DeviceEventEmitter: native?.events ?? rn.events,
      },
      'expo-notifications': notifications.module,
    };
    /** The person leaves, which decides everything that is still open. */
    const leave = async (app: Awaited<ReturnType<typeof launch>>) => {
      await settle();
      clock += 5000;
      rn.emit('background');
      await settle();
      await app.sdk.flush();
      clock += 60_000;
    };
    return { rn, linking, notifications, modules, leave };
  }

  it('is sent: a notification without the link it brought, and a link on its own', async () => {
    const { rn, linking, notifications, modules, leave } = openable();
    linking.start = 'https://example.com/sale';
    notifications.last = tap();
    const app = await launch(modules);
    app.configure();
    await leave(app);
    linking.open('myapp://daily');
    rn.emit('active');
    await leave(app);
    expect(app.sent()).toEqual([COLD_TAP, WARM_LINK]);
  });

  it('is asked for only after configure() has returned', async () => {
    const { linking, notifications, modules } = openable();
    const app = await launch(modules);
    app.configure();
    expect([linking.asked, notifications.asked]).toEqual([0, 0]);
    await settle();
    expect([linking.asked, notifications.asked]).toEqual([1, 1]);
  });

  it('is found again after a reload and by the next process, and does not count again', async () => {
    const { rn, linking, notifications, modules, leave } = openable('android');
    const storage = memoryStorage();
    /** Starts from nothing, and returns what was sent. */
    const run = async () => {
      rn.listeners.clear(); // the JavaScript from before is gone
      const app = await launch(modules, { storage });
      app.configure();
      await leave(app);
      return app.sent();
    };
    linking.start = 'https://example.com/sale?utm_source=mail';
    const link = ['rh_opened_from_link', { cold: true, kind: 'web', source: 'mail' }];
    expect([await run(), await run(), await run()]).toEqual([[link], [], []]);
    notifications.last = tap();
    expect([await run(), await run(), await run()]).toEqual([[COLD_TAP], [], []]);
  });

  it('counts once when configure() runs twice, with one listener', async () => {
    const { linking, notifications, modules, leave } = openable();
    notifications.last = tap();
    const app = await launch(modules);
    app.configure();
    await settle();
    app.configure();
    await leave(app);
    expect(app.sent()).toEqual([COLD_TAP]);
    expect(linking.listeners.size).toBe(1);
  });

  it('is not even asked for before the person agrees, and what came before stays uncounted', async () => {
    const { rn, linking, notifications, modules, leave } = openable();
    linking.start = 'myapp://a';
    notifications.last = tap();
    const app = await launch(modules);
    await app.sdk.setAutomaticEventsEnabled(false);
    app.configure();
    await settle();
    expect([linking.asked, notifications.asked]).toEqual([0, 0]);
    clock += 60_000;
    await app.sdk.setAutomaticEventsEnabled(true);
    await leave(app);
    linking.open('myapp://b');
    rn.emit('active');
    await leave(app);
    expect(app.sent()).toEqual([WARM_LINK]);
  });

  it('counts for an app that says at every launch that the person has agreed', async () => {
    const { linking, notifications, modules, leave } = openable();
    linking.start = 'myapp://a';
    notifications.last = tap();
    const app = await launch(modules);
    await app.sdk.setAutomaticEventsEnabled(true);
    app.configure();
    await leave(app);
    expect(app.sent()).toEqual([COLD_TAP]);
  });

  it('is told by the native module on Android, and by the app without expo-notifications', async () => {
    const native = newCaptureModule();
    const { linking, modules, leave } = openable('android', native);
    linking.start = 'https://example.com/a';
    const app = await launch({ ...modules, 'expo-notifications': new Error('Cannot find module') });
    app.configure();
    await app.sdk.flush();
    native.see('rh_opened_from_link', { cold: true, kind: 'web', host: 'example.com' });
    native.moved('background');
    await leave(app);
    native.moved('active');
    await app.sdk.notificationOpened({ remote: true });
    await app.sdk.flush();
    expect(app.sent()).toEqual([
      ['rh_opened_from_link', { cold: true, kind: 'web', host: 'example.com' }],
      ['rh_notification_opened', { cold: false, remote: true }],
    ]);
    expect(linking.asked).toBe(0);
  });
});

describe('the helpers', () => {
  it('record what the app reports', async () => {
    const app = await launch({ 'react-native': reactNative('android').module });
    app.configure();
    await app.sdk.purchaseStarted('pro');
    clock += 5000;
    await app.sdk.purchaseCancelled();
    clock += 60_000;
    await app.sdk.purchaseFailed('pro', { code: 'billing-unavailable' });
    await app.sdk.restoreFinished(true);
    await app.sdk.restoreFinished(false);
    await app.sdk.manageSubscriptionOpened();
    await app.sdk.signInFinished('apple', 'finished');
    await app.sdk.notificationOpened({ remote: false });
    await app.sdk.flush();
    expect(app.sent()).toEqual([
      ['rh_purchase_started', { product: 'pro' }],
      ['rh_purchase_cancelled', { product: 'pro' }],
      ['rh_purchase_failed', { product: 'pro', reason: 'not_allowed' }],
      ['rh_restore_finished', { ok: true }],
      ['rh_restore_finished', { ok: false }],
      ['rh_manage_subscription_opened', undefined],
      ['rh_sign_in_finished', { provider: 'apple', result: 'finished' }],
      ['rh_notification_opened', { cold: false, remote: false }],
    ]);
  });

  it('screen() counts in the totals, in an app that asked for it', async () => {
    const rn = reactNative('ios');
    const app = await launch(
      { 'react-native': rn.module },
      { automaticEvents: ['sessions', 'screens'] }
    );
    app.configure();
    await app.sdk.screen('Home');
    await app.sdk.screen('Paywall');
    clock += 5000;
    rn.emit('background');
    await app.sdk.flush();
    expect(app.sent()).toEqual([]);
    expect(app.sessions().at(-1)).toMatchObject({ screens: { Home: [1, 0], Paywall: [1, 1] } });
  });

  it('never reject and never throw, whatever they are given and whenever', async () => {
    const app = await launch({ 'react-native': reactNative('ios').module });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const odd = [undefined, null, 7, {}, Symbol('x'), Object.create(null)] as never[];
    const all = () =>
      odd.flatMap((value) => [
        app.sdk.purchaseStarted(value),
        app.sdk.purchaseCancelled(value),
        app.sdk.purchaseFailed(value, value),
        app.sdk.restoreFinished(value),
        app.sdk.manageSubscriptionOpened(),
        app.sdk.reviewPromptRequested(),
        app.sdk.screen(value),
        app.sdk.signInFinished(value, value),
        app.sdk.signInFinished(value, 'failed'),
        app.sdk.notificationOpened(value),
        app.sdk.notificationOpened({ remote: value }),
      ]);
    for (const result of await Promise.allSettled(all())) expect(result).toEqual({ status: 'fulfilled', value: undefined });
    app.configure({ ownPages: odd, automaticEvents: [...AutomaticEvent.standard, 'screens'] });
    for (const result of await Promise.allSettled(all())) expect(result).toEqual({ status: 'fulfilled', value: undefined });
    app.configure({ ownPages: odd[2] });
    await app.sdk.flush();
    // Nothing the server would have to refuse.
    expect(app.sent()).toContainEqual(['rh_purchase_started', undefined]);
    for (const [name, properties] of app.sent()) {
      if (name === 'rh_restore_finished') expect(properties).toEqual({ ok: expect.any(Boolean) });
      if (name === 'rh_purchase_failed') expect(properties).toEqual({ reason: 'unknown' });
      if (name === 'rh_sign_in_finished') expect(properties).toEqual({ provider: 'other', result: 'failed' });
      if (name === 'rh_notification_opened') expect(properties).toEqual({ cold: true });
    }
    expect(app.sessions().at(-1)).not.toHaveProperty('screens');
  });
});

describe('the churn survey check with expo-iap on Android', () => {
  const SUBSCRIPTION = {
    platform: 'android',
    productId: 'pro',
    purchaseToken: 'tok',
    autoRenewingAndroid: false,
    dataAndroid: '{"autoRenewing":false}',
  };

  it('asks again on the way back, until the library knows a subscription', async () => {
    const rn = reactNative('android');
    let known: unknown[] = []; // nothing before the app has connected to the store
    const asked = vi.fn(async () => known);
    const app = await launch({
      'react-native': rn.module,
      'expo-iap': { ...expoIap().module, getAvailablePurchases: asked },
    });
    app.configure();
    await settle();
    expect(asked).toHaveBeenCalledTimes(1);
    known = [SUBSCRIPTION];
    rn.emit('background');
    rn.emit('active');
    await settle();
    expect(asked).toHaveBeenCalledTimes(2);
    expect(await app.storage.getItem('rh_churn_handled')).not.toBeNull();
    rn.emit('background');
    rn.emit('active');
    await settle();
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('asks react-native-iap once, as before', async () => {
    const rn = reactNative('android');
    const asked = vi.fn(async () => []);
    const app = await launch({
      'react-native': rn.module,
      'react-native-iap': { ...reactNativeIap15().module, getAvailablePurchases: asked },
    });
    app.configure();
    await settle();
    rn.emit('background');
    rn.emit('active');
    await settle();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('asks nobody with churnSurveyAutoTrigger: false', async () => {
    const asked = vi.fn(async () => [SUBSCRIPTION]);
    const app = await launch({
      'react-native': reactNative('android').module,
      'expo-iap': { ...expoIap().module, getAvailablePurchases: asked },
    });
    app.configure({ churnSurveyAutoTrigger: false });
    await settle();
    expect(asked).not.toHaveBeenCalled();
  });
});
