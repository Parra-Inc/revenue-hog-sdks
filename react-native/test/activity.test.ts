/**
 * What opened an Android app stays in the activity that was made for it, also
 * when the system ends the process. Whoever opens the app by its icon after
 * that brings the old link or push along, and it must not count again, or for
 * the first time when it came while it was off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPENS, type AutomaticEvent } from '../src/automaticEvents';
import type { HogClient } from '../src/client';
import { newOpeningProcess } from '../src/openings';
import { newSessionProcess } from '../src/sessions';
import { memoryStorage } from '../src/storage';
import type { RevenueHogConfig } from '../src/types';
import { newCaptureModule } from './captureModule';
import { makeClient, mockFetch } from './helpers';
import { installModules } from './modules';
import { fakeLinking } from './openers';

const LINK = 'rh_opened_from_link';
const NOTIFICATION = 'rh_notification_opened';
/** The main thread is busy at the start of an app, and the native module has to wait for it. */
const MODULE_MS = 30;

interface Open {
  name: string;
  id: string;
}

let uninstall = () => {};
beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 12, 0, 0) });
});
afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.useRealTimers();
});

/**
 * The native part of one process on a phone before Android 15. Does what
 * AutomaticEvents.kt and Openings.kt do with the intent of the activity.
 */
function nativeProcess(intent: Open | undefined) {
  const native = newCaptureModule();
  let isConfigured = false;
  let opens: string[] = [];
  let sinceLaunch: string[] = [];
  let isRead = false;
  let last: (Open & { at: number }) | undefined;

  const tell = (open: Open & { at: number }) => {
    if (!opens.includes(open.name)) return;
    native.see(open.name, { cold: true }, open.at, { id: open.id, mayBeOld: true });
  };
  const lookBack = () => {
    setTimeout(() => {
      if (isRead || opens.length === 0 || !intent) return;
      isRead = true;
      if (!opens.includes(intent.name)) return;
      last = { ...intent, at: Date.now() };
      tell(last);
    }, MODULE_MS);
  };
  const tellMissed = (names: string[]) => {
    setTimeout(() => {
      if (!intent || !names.includes(intent.name) || intent.id === last?.id) return;
      native.see(intent.name, {}, Date.now(), { id: intent.id, isPast: true });
    }, MODULE_MS);
  };

  const { startAutomaticEvents, stopAutomaticEvents, configured } = native.module;
  native.module.startAutomaticEvents = (names, ...rest) => {
    startAutomaticEvents!(names, ...rest);
    const asked = OPENS.filter((name) => names.includes(name));
    const begins = opens.length === 0 && asked.length > 0;
    if (last && !names.includes(last.name)) last = undefined;
    sinceLaunch = sinceLaunch.filter((name) => names.includes(name));
    opens = asked;
    if (begins && sinceLaunch.length > 0) lookBack();
    if (isConfigured) tellMissed(asked.filter((name) => !sinceLaunch.includes(name)));
  };
  native.module.stopAutomaticEvents = () => {
    stopAutomaticEvents!();
    opens = [];
  };
  native.module.configured = (at) => {
    configured!(at);
    if (isConfigured) {
      if (last) tell(last);
      return;
    }
    isConfigured = true;
    sinceLaunch = opens;
    if (opens.length > 0) lookBack();
  };
  return native;
}

/** A phone with the app on it. */
function phone({ isUpdate = false, ...config }: Partial<RevenueHogConfig> & { isUpdate?: boolean } = {}) {
  const storage = memoryStorage();
  if (isUpdate) void storage.setItem('rh_last_open_day', '2026-12-23');
  const transport = mockFetch();
  let native = nativeProcess(undefined);
  let intent: Open | undefined;
  let process = { sessionProcess: newSessionProcess(), openingProcess: newOpeningProcess() };
  let client: HogClient | undefined;

  const app = {
    transport,
    get client() {
      return client!;
    },
    wait: (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000),
    /** `configure()`, and right after it what somebody has agreed to, if the app says so. */
    configure({ consent, ...more }: Partial<RevenueHogConfig> & { consent?: boolean } = {}) {
      client?.stop();
      client = makeClient(transport, { ...config, ...more }, storage, undefined, {
        device: { platform: 'android', bundleId: 'com.example.app' },
        attestModule: native.module,
        ...process,
      }).client;
      if (consent !== undefined) void client.setAutomaticEventsEnabled(consent);
      void client.startCapture();
      void client.sendDailyOpen();
      void client.appStateChanged('active');
    },
    /** JavaScript begins anew in the same process. */
    reload(more: Parameters<typeof app.configure>[0] = {}) {
      native.isReload = true;
      process = { sessionProcess: newSessionProcess(), openingProcess: newOpeningProcess() };
      app.configure(more);
    },
    /** A new process, `by` something new or by the icon, which brings the old activity back. */
    async open(by?: Open, { stays = 60, ...more }: Parameters<typeof app.configure>[0] & { stays?: number } = {}) {
      intent = by ?? intent;
      native = nativeProcess(intent);
      uninstall();
      uninstall = installModules({
        'react-native': {
          Platform: { OS: 'android' },
          Linking: fakeLinking().module,
          NativeModules: { LinkingManager: {} },
          DeviceEventEmitter: native.events,
        },
      });
      process = { sessionProcess: newSessionProcess(), openingProcess: newOpeningProcess() };
      app.configure(more);
      await app.wait(stays);
    },
    /** People go somewhere else, and after a while the system ends the process. */
    async leave() {
      native.moved('background');
      void app.client.appStateChanged('background');
      await app.wait(3600);
    },
    /** How many notifications and links have counted so far. */
    async counted() {
      await app.client.flush();
      return transport.requests
        .filter(({ url }) => url.endsWith('/events'))
        .flatMap(({ body }) => (body.events ?? []) as { name: string }[])
        .filter(({ name }) => (OPENS as readonly string[]).includes(name)).length;
    },
    /** From here on every new one counts once. */
    async countsWhatIsNew(name: string) {
      const before = await app.counted();
      for (const id of ['x', 'y', 'z']) {
        await app.leave();
        await app.open({ name, id });
        await app.leave();
        await app.open();
      }
      expect(await app.counted()).toBe(before + 3);
    },
  };
  return app;
}

describe.each([
  ['a link', LINK, 'links'],
  ['a push', NOTIFICATION, 'notifications'],
] as [string, string, AutomaticEvent][])('%s that the activity keeps', (_what, name, group) => {
  const old = { name, id: 'old' };

  it('counts once', async () => {
    const app = phone();
    await app.open(old);
    await app.leave();
    await app.open();
    expect(await app.counted()).toBe(1);
    await app.countsWhatIsNew(name);
  });

  it('never counts when it came before somebody agreed', async () => {
    const app = phone();
    await app.open(old, { consent: false, stays: 20 });
    void app.client.setAutomaticEventsEnabled(true);
    await app.wait(60);
    await app.leave();
    await app.open();
    expect(await app.counted()).toBe(0);
    await app.countsWhatIsNew(name);
  });

  it('counts when it is the first thing that brings somebody back who has agreed', async () => {
    const app = phone();
    await app.open(old, { consent: false, stays: 20 });
    void app.client.setAutomaticEventsEnabled(true);
    await app.wait(5);
    await app.leave();
    await app.open({ name, id: 'new' });
    expect(await app.counted()).toBe(1);
  });

  it('never counts when JavaScript is reloaded right after the yes', async () => {
    const app = phone();
    await app.open(old, { consent: false });
    void app.client.setAutomaticEventsEnabled(true);
    await app.wait(MODULE_MS / 2000);
    app.reload();
    await app.wait(60);
    await app.leave();
    await app.open();
    expect(await app.counted()).toBe(0);
    await app.countsWhatIsNew(name);
  });

  it('nor when the process ends right after that', async () => {
    const app = phone();
    await app.open(old, { consent: false });
    void app.client.setAutomaticEventsEnabled(true);
    await app.wait(MODULE_MS / 2000);
    await app.open();
    expect(await app.counted()).toBe(0);
    await app.countsWhatIsNew(name);
  });

  it('nor when the app says yes only at the next start', async () => {
    const app = phone();
    await app.open(old, { consent: false });
    await app.leave();
    await app.open(undefined, { consent: true });
    expect(await app.counted()).toBe(0);
    await app.countsWhatIsNew(name);
  });

  it('nor in an app that begins with a configure() without automatic events', async () => {
    const app = phone();
    await app.open(old, { enableAutomaticEvents: false, stays: 5 });
    app.configure({ enableAutomaticEvents: true });
    await app.wait(60);
    await app.leave();
    await app.open();
    expect(await app.counted()).toBe(0);
    await app.countsWhatIsNew(name);
  });

  it('nor when it came while the server had it off', async () => {
    const app = phone();
    const say = async (automaticOff: string[]) => {
      app.transport.script.push({ status: 200, json: JSON.stringify({ ok: true, automaticOff }) });
      await app.client.track('something');
      await app.client.flush();
      await app.wait(60);
    };
    await app.open();
    await say([name]);
    await app.leave();
    await app.open(old);
    await say([]);
    await app.leave();
    await app.open();
    expect(await app.counted()).toBe(0);
    await app.countsWhatIsNew(name);
  });

  it('nor when a later version of the app is the first to ask for it', async () => {
    const app = phone();
    await app.open(old, { automaticEvents: ['sessions'] });
    await app.leave();
    await app.open();
    expect(await app.counted()).toBe(0);
    await app.countsWhatIsNew(name);
  });

  it('counts at the first start with another group off', async () => {
    const app = phone({ automaticEvents: ['sessions', group] });
    await app.open(old);
    expect(await app.counted()).toBe(1);
    await app.countsWhatIsNew(name);
  });

  it('counts every time in an app that repeats the yes at every start', async () => {
    const app = phone();
    for (let i = 0; i < 5; i++) {
      await app.open({ name, id: `${i}` }, { consent: true });
      await app.leave();
      await app.open(undefined, { consent: true });
      await app.leave();
    }
    expect(await app.counted()).toBe(5);
  });

  describe('is from before an update to the first version that remembers it', () => {
    it.each([0, 5, 15, 29, 31, 100, 900, 1100])('and configure() runs again after %i ms', async (after) => {
      const app = phone({ isUpdate: true });
      await app.open(old, { stays: after / 1000 });
      app.configure();
      await app.wait(60);
      await app.leave();
      await app.open();
      expect(await app.counted()).toBe(0);
      await app.countsWhatIsNew(name);
    });

    it('and the process ends early a few times', async () => {
      const app = phone({ isUpdate: true });
      for (const stays of [0, 0.01, 0.031, 0.5, 0.99]) await app.open(old, { stays });
      await app.open();
      expect(await app.counted()).toBe(0);
      await app.countsWhatIsNew(name);
    });
  });
});
