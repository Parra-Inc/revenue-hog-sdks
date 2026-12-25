import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttestModule } from '../src/attestation';
import { AutomaticEventGate, type AutomaticEvent } from '../src/automaticEvents';
import { APP_STATE_EVENT, NativeCapture, type CaptureDeps } from '../src/capture';
import type { ClientSeams } from '../src/client';
import { Logger } from '../src/logger';
import { newSessionProcess } from '../src/sessions';
import { memoryStorage } from '../src/storage';
import type { RevenueHogConfig, StorageAdapter } from '../src/types';
import { captureModule } from './captureModule';
import { makeClient, mockFetch, type MockFetch } from './helpers';
import { installModules } from './modules';

const NOON = Date.UTC(2026, 11, 24, 12, 0, 0);
const ALL = [
  'rh_review_prompt_shown',
  'rh_review_prompt_closed',
  'rh_review_prompt_not_shown',
  'rh_review_page_opened',
  'rh_permission_answered',
  'rh_manage_subscription_opened',
  'rh_shared',
  'rh_screenshot_taken',
  'rh_sign_in_finished',
  'rh_settings_opened',
  'rh_app_store_page_opened',
  'rh_outside_link_opened',
  'rh_app_reinstalled',
  'rh_widgets',
];
const STATUSES = 'rh_permission_statuses';

function capture(
  storage: StorageAdapter = memoryStorage(),
  { events, ...more }: Partial<CaptureDeps> & { groups?: AutomaticEvent[] } = {},
  native = captureModule()
) {
  const gate = new AutomaticEventGate({
    events: more.groups,
    storage,
    now: () => NOON,
    supported: async () => true,
  });
  const reports: unknown[][] = [];
  const moves: unknown[][] = [];
  const watch = new NativeCapture({
    module: () => native.module,
    events: events ?? (() => native.events),
    storage,
    gate,
    methodWrapping: true,
    log: new Logger('silent'),
    report: (...report) => void reports.push(report),
    followApp: false,
    moved: (...move) => void moves.push(move),
    ...more,
  });
  return { gate, moves, native, reports, storage, watch };
}

/** Everything asked of storage under one key, and a switch that makes it fail. */
function watchedStorage(initial: Record<string, string> = {}) {
  const inner = memoryStorage();
  const asked: string[] = [];
  const world = {
    asked,
    fails: false,
    storage: {
      getItem: async (key: string) => {
        if (key === STATUSES) asked.push('get');
        if (world.fails) throw new Error('locked');
        return inner.getItem(key);
      },
      setItem: async (key: string, value: string) => {
        if (key === STATUSES) asked.push(`set ${value}`);
        if (world.fails) throw new Error('locked');
        await inner.setItem(key, value);
      },
      removeItem: async (key: string) => {
        if (key === STATUSES) asked.push('remove');
        if (world.fails) throw new Error('locked');
        await inner.removeItem(key);
      },
    } satisfies StorageAdapter,
  };
  for (const [key, value] of Object.entries(initial)) void inner.setItem(key, value);
  return world;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('starting the native module', () => {
  it('watches for everything it can see, and knows nothing on the first run', async () => {
    const { native, watch } = capture();
    await watch.update();
    expect(native.calls).toEqual([['start', ALL, true, '']]);
  });

  it('leaves out what configure() leaves out', async () => {
    const { native, watch } = capture(undefined, {
      groups: ['screenshots', 'sharing', 'sessions', 'purchases'],
      methodWrapping: false,
    });
    await watch.update();
    expect(native.calls).toEqual([['start', ['rh_shared', 'rh_screenshot_taken'], false, '']]);
  });

  it('is not started for groups that JavaScript follows by itself', async () => {
    const { native, watch } = capture(undefined, { groups: ['sessions', 'purchases'] });
    await watch.update();
    expect(native.calls).toEqual([]);
    expect(native.listeners()).toBe(0);
  });

  it('is started once, however often the switches are looked at', async () => {
    const { storage, asked } = watchedStorage();
    const { native, watch } = capture(storage);
    await watch.update();
    await Promise.all([watch.update(), watch.update()]);
    expect(native.calls).toHaveLength(1);
    expect(native.listeners()).toBe(3);
    expect(asked).toEqual(['get']);
  });

  it('does nothing without the module, in an older build and without device events', async () => {
    const { storage, asked } = watchedStorage({ [STATUSES]: 'old' });
    const older: AttestModule = { ...captureModule().module, startAutomaticEvents: undefined };
    for (const deps of [
      { module: () => undefined },
      { module: () => older },
      { events: () => undefined },
      { events: () => ({}) },
    ]) {
      const { native, watch } = capture(storage, deps);
      await watch.update();
      watch.reviewPromptRequested();
      watch.stop();
      expect(native.calls).toEqual([]);
    }
    expect(asked).toEqual([]);
  });

  it('survives a module that throws, and tries again', async () => {
    const { native, watch } = capture();
    const start = vi
      .spyOn(native.module, 'startAutomaticEvents')
      .mockImplementationOnce(() => {
        throw new Error('native');
      });
    await watch.update();
    await watch.update();
    expect(start).toHaveBeenCalledTimes(2);
    expect(native.listeners()).toBe(3);
    native.module.reviewPromptRequested = native.module.stopAutomaticEvents = () => {
      throw new Error('native');
    };
    watch.reviewPromptRequested();
    watch.stop();
    expect(native.listeners()).toBe(0);
  });
});

describe('what the module sees', () => {
  it('is passed on with its properties and its own time', async () => {
    const { native, reports, watch } = capture();
    await watch.update();
    native.see('rh_review_prompt_closed', { seconds: 12.3 }, NOON - 5000);
    native.see('rh_screenshot_taken', {}, NOON);
    expect(reports).toEqual([
      ['rh_review_prompt_closed', { seconds: 12.3 }, NOON - 5000],
      ['rh_screenshot_taken', {}, NOON],
    ]);
  });

  it('is ignored when it is none of ours', async () => {
    const { native, reports, watch } = capture();
    await watch.update();
    native.see('rh_purchase_failed'); // JavaScript follows those itself
    native.see('own_event');
    native.events.emit('RevenueHogAutomaticEvent', undefined);
    native.events.emit('RevenueHogAutomaticEvent', 'text');
    expect(reports).toEqual([]);
  });

  it('never throws into React Native', async () => {
    const report = vi.fn(() => {
      throw new Error('bug');
    });
    const { native, watch } = capture(undefined, { report });
    await watch.update();
    native.see('rh_shared');
    expect(report).toHaveBeenCalledTimes(1);
  });
});

describe('the permission statuses', () => {
  it('are kept, and handed over at the next launch', async () => {
    const first = capture();
    await first.watch.update();
    first.native.found('camera=n');
    first.native.found('camera=a');
    await settle();
    expect(await first.storage.getItem(STATUSES)).toBe('camera=a');
    const next = capture(first.storage);
    await next.watch.update();
    expect(next.native.calls).toEqual([['start', ALL, true, 'camera=a']]);
  });

  it('are only ever a text', async () => {
    const { native, storage, watch } = capture();
    await watch.update();
    for (const odd of [null, undefined, 7, { camera: 'a' }]) native.found(odd);
    await settle();
    expect(await storage.getItem(STATUSES)).toBeNull();
  });

  it('are forgotten while permissions are not watched, so that old answers are not new later', async () => {
    const { storage, asked } = watchedStorage({ [STATUSES]: 'camera=n' });
    const without = capture(storage, { groups: ['screenshots'] });
    await without.watch.update();
    expect(without.native.calls).toEqual([['start', ['rh_screenshot_taken'], true, '']]);
    expect(await storage.getItem(STATUSES)).toBeNull();
    // A late word of the module changes nothing.
    without.native.found('camera=a');
    asked.length = 0;
    await without.watch.update();
    expect(asked).toEqual([]);
    const nothing = capture(storage, { groups: [] });
    await nothing.watch.update();
    expect(asked).toEqual(['get']); // nothing there, so nothing is written
  });

  it('stay when storage cannot be read, because nobody said no', async () => {
    const world = watchedStorage({ [STATUSES]: 'camera=n' });
    world.fails = true;
    const { native, watch } = capture(world.storage);
    await watch.update();
    expect(native.calls).toEqual([]);
    expect(world.asked).toEqual([]);
    world.fails = false; // the phone was unlocked, and the app came to the front
    await watch.update();
    expect(native.calls).toEqual([['start', ALL, true, 'camera=n']]);
  });

  it('are not mistaken for a first run when only they cannot be read', async () => {
    const { storage } = watchedStorage({ [STATUSES]: 'camera=n' });
    const { native, watch } = capture(storage);
    const read = storage.getItem;
    let broken = true;
    storage.getItem = async (key) => {
      if (key === STATUSES && broken) throw new Error('locked');
      return read(key);
    };
    await watch.update();
    expect(native.calls).toEqual([]);
    broken = false;
    await watch.update();
    expect(native.calls).toEqual([['start', ALL, true, 'camera=n']]);
  });

  it('failing to store them stays inside', async () => {
    const world = watchedStorage();
    const { native, watch } = capture(world.storage);
    await watch.update();
    world.fails = true;
    native.found('camera=a');
    await settle();
    world.fails = false;
    native.found('camera=l');
    await settle();
    expect(await world.storage.getItem(STATUSES)).toBe('camera=l');
  });
});

describe('switches at run time', () => {
  it('off stops the module and forgets, on begins from nothing', async () => {
    const { gate, native, storage, watch } = capture();
    await watch.update();
    native.found('camera=n');
    await settle();
    void gate.setEnabled(false);
    await watch.update();
    expect(native.calls.slice(1)).toEqual([['stop']]);
    expect(native.listeners()).toBe(0);
    expect(await storage.getItem(STATUSES)).toBeNull();
    await watch.update();
    expect(native.calls).toHaveLength(2);
    void gate.setEnabled(true);
    await watch.update();
    expect(native.calls.slice(2)).toEqual([['start', ALL, true, '']]);
    expect(native.listeners()).toBe(3);
    // The same the second time.
    native.found('camera=a');
    await settle();
    expect(await storage.getItem(STATUSES)).toBe('camera=a');
    void gate.setEnabled(false);
    await watch.update();
    expect(await storage.getItem(STATUSES)).toBeNull();
  });

  it('a name the server switches off is watched for no longer', async () => {
    const { gate, native, storage, watch } = capture();
    await watch.update();
    native.found('camera=n');
    await gate.serverSaid(['rh_shared']);
    await watch.update();
    expect(native.names()).toEqual(ALL.filter((name) => name !== 'rh_shared'));
    expect(native.calls.at(-1)?.at(-1)).toBe('camera=n');
    await gate.serverSaid(['rh_permission_answered']);
    await watch.update();
    expect(native.calls.at(-1)?.at(-1)).toBe('');
    expect(await storage.getItem(STATUSES)).toBeNull();
    await gate.serverSaid(['*']);
    await watch.update();
    expect(native.calls.at(-1)).toEqual(['stop']);
    await gate.serverSaid([]);
    await watch.update();
    expect(native.calls.at(-1)).toEqual(['start', ALL, true, '']);
    expect(native.listeners()).toBe(3);
  });
});

describe('configure() again', () => {
  it('the old one lets go, and the new one reads what the old one was still writing', async () => {
    const { storage } = watchedStorage();
    const native = captureModule();
    const slow = storage.setItem;
    storage.setItem = async (key, value) => {
      await settle();
      await slow(key, value);
    };
    const first = capture(storage, {}, native);
    await first.watch.update();
    native.found('camera=a');
    first.watch.stop();
    const second = capture(storage, {}, native);
    await second.watch.update();
    expect(native.calls).toEqual([
      ['start', ALL, true, ''],
      ['stop'],
      ['start', ALL, true, 'camera=a'],
    ]);
    native.see('rh_screenshot_taken');
    expect(first.reports).toHaveLength(0);
    expect(second.reports).toHaveLength(1);
    await first.watch.update();
    expect(native.calls).toHaveLength(3);
  });

  it('one that was stopped while it was starting does not start', async () => {
    const { native, watch } = capture();
    const starting = watch.update();
    watch.stop();
    await starting;
    expect(native.calls).toEqual([]);
    expect(native.listeners()).toBe(0);
  });

  it('nor one that was stopped while it was reading the statuses', async () => {
    const { storage } = watchedStorage();
    const read = storage.getItem;
    const { native, watch } = capture({
      ...storage,
      getItem: async (key) => {
        if (key === STATUSES) watch.stop();
        return read(key);
      },
    });
    await watch.update();
    expect(native.calls).toEqual([]);
    expect(native.listeners()).toBe(0);
  });
});

describe('the app on Android', () => {
  const android = { groups: ['sessions'] as AutomaticEvent[], followApp: true };

  it('is followed while sessions are counted, also when there is nothing else to watch', async () => {
    const { moves, native, watch } = capture(undefined, android);
    await watch.update();
    expect(native.calls).toEqual([['start', ['rh_session'], true, '']]);
    expect(moves).toEqual([['active', expect.any(Number)]]);
    expect(watch.followsApp).toBe(true);
    native.moved('background', NOON);
    expect(moves.at(-1)).toEqual(['background', NOON]);
    expect(capture(undefined, { ...android, followApp: false }).watch.followsApp).toBe(false);
  });

  it('is left to AppState until the module is heard', async () => {
    const mute = captureModule();
    mute.module.startAutomaticEvents = () => {};
    const { watch } = capture(undefined, android, mute);
    await watch.update();
    expect(watch.followsApp).toBe(false);
  });

  it('is left to AppState again when sessions are switched off, whatever else goes on', async () => {
    const { gate, moves, native, watch } = capture(undefined, { ...android, groups: ['sessions', 'permissions'] });
    await watch.update();
    expect(native.names()).toEqual(['rh_permission_answered', 'rh_session']);
    await gate.serverSaid(['rh_session']);
    await watch.update();
    expect(native.names()).toEqual(['rh_permission_answered']);
    expect(watch.followsApp).toBe(false);
    // Its last word was still on the way.
    native.events.emit(APP_STATE_EVENT, { state: 'background', at: NOON });
    expect(moves).toHaveLength(1);
    expect(watch.followsApp).toBe(false);
    await gate.serverSaid([]);
    await watch.update();
    expect(watch.followsApp).toBe(true);
    watch.stop();
    expect(watch.followsApp).toBe(false);
  });
});

describe('reviewPromptRequested', () => {
  it('reaches the module at once, and only while it watches', async () => {
    const { native, watch } = capture();
    watch.reviewPromptRequested();
    expect(native.calls).toEqual([]);
    await watch.update();
    watch.reviewPromptRequested();
    expect(native.calls.at(-1)).toEqual(['reviewPromptRequested']);
    watch.stop();
    watch.reviewPromptRequested();
    expect(native.calls.at(-1)).toEqual(['stop']);
    // A build that can watch but does not know the call.
    const older = capture();
    older.native.module.reviewPromptRequested = undefined;
    await older.watch.update();
    older.watch.reviewPromptRequested();
  });
});

describe('through the client', () => {
  let uninstall = () => {};
  afterEach(() => uninstall());

  function phone(
    config: Partial<RevenueHogConfig> = {},
    transport: MockFetch = mockFetch(),
    seams: ClientSeams = {}
  ) {
    const native = captureModule();
    uninstall();
    uninstall = installModules({
      'react-native': { Platform: { OS: 'ios' }, DeviceEventEmitter: native.events },
    });
    const { client, storage } = makeClient(transport, config, memoryStorage(), () => NOON, {
      attestModule: native.module,
      sessionProcess: newSessionProcess(),
      ...seams,
    });
    const events = () =>
      transport.requests
        .filter((r) => r.url.endsWith('/events'))
        .flatMap((r) => r.body.events as { id: string; name: string; at: number; properties?: object }[]);
    return { client, events, native, storage, transport };
  }

  it('sends what the module saw, with the time it happened', async () => {
    const { client, events, native } = phone();
    await client.startCapture();
    native.see('rh_permission_answered', { permission: 'push', answer: 'allowed', where: 'prompt' }, NOON - 90_000);
    native.see('rh_shared', { completed: false }, NOON - 1000);
    native.see('rh_manage_subscription_opened', {}, NOON);
    void client.recordAutomatic('rh_manage_subscription_opened'); // the app reported it too
    await client.flush();
    expect(events()).toMatchObject([
      {
        name: 'rh_permission_answered',
        at: NOON - 90_000,
        properties: { permission: 'push', answer: 'allowed', where: 'prompt' },
      },
      { name: 'rh_shared', at: NOON - 1000, properties: { completed: false } },
      { name: 'rh_manage_subscription_opened', at: NOON },
    ]);
    expect(new Set(events().map((event) => event.id)).size).toBe(3);
    expect(events()[2]).not.toHaveProperty('properties');
  });

  it('setAutomaticEventsEnabled(false) stops it, and what arrives late is not recorded', async () => {
    const { client, events, native } = phone();
    await client.startCapture();
    const late = native.events; // the listener is gone a moment after the call
    const off = client.setAutomaticEventsEnabled(false);
    late.emit('RevenueHogAutomaticEvent', { name: 'rh_shared', properties: { completed: true }, at: NOON });
    await off;
    expect(native.calls.at(-1)).toEqual(['stop']);
    await client.setAutomaticEventsEnabled(true);
    expect(native.calls.at(-1)?.[0]).toBe('start');
    await client.flush();
    expect(events()).toEqual([]);
  });

  it('follows the list in the answer to an open ping and to a batch', async () => {
    const answer = (...names: string[]) => ({
      status: 200,
      json: JSON.stringify({ ok: true, automaticOff: names }),
    });
    const { client, native, transport } = phone();
    await client.startCapture();
    transport.script.push(answer('rh_screenshot_taken'));
    await client.sendDailyOpen();
    expect(native.names()).not.toContain('rh_screenshot_taken');
    transport.script.push(answer());
    await client.track('own');
    await client.flush();
    expect(native.names()).toEqual(ALL);
  });

  it('enableMethodWrapping: false reaches the module', async () => {
    const { client, native } = phone({ enableMethodWrapping: false });
    await client.startCapture();
    expect(native.calls).toEqual([['start', ALL, false, '']]);
  });

  it('enableAutomaticEvents: false leaves the module alone', async () => {
    const { client, native } = phone({ enableAutomaticEvents: false });
    await client.startCapture();
    await client.appStateChanged('active');
    expect(native.calls).toEqual([]);
  });

  it('a phone that was locked at launch is watched when the app comes forward', async () => {
    const { client, native, storage } = phone();
    const read = storage.getItem;
    storage.getItem = async () => {
      throw new Error('locked');
    };
    await client.startCapture();
    expect(native.calls).toEqual([]);
    storage.getItem = read;
    await client.appStateChanged('active');
    await settle();
    expect(native.calls).toHaveLength(1);
  });

  it('stop() lets go of the module, and nothing is recorded any more', async () => {
    const { client, native, storage } = phone();
    await client.startCapture();
    client.stop();
    expect(native.calls.at(-1)).toEqual(['stop']);
    expect(native.listeners()).toBe(0);
    await client.recordAutomatic('rh_restore_finished', { ok: true });
    expect(await storage.getItem('rh_event_buffer')).toBeNull();
  });

  describe('on a device automatic events are not recorded on', () => {
    async function recorded(module: Partial<AttestModule>, seams: ClientSeams = {}) {
      const native = captureModule();
      const { client, transport } = phone({}, mockFetch(), {
        attestModule: { ...native.module, ...module },
        ...seams,
      });
      await client.startCapture();
      await client.appStateChanged('active');
      await client.recordAutomatic('rh_restore_finished', { ok: true });
      await client.flush();
      const batches = transport.requests.filter((r) => r.url.endsWith('/events'));
      return { started: native.calls.length > 0, batches: batches.length };
    }
    const nothing = { started: false, batches: 0 };
    const everything = { started: true, batches: 1 };

    it('the module says so', async () => {
      const context = vi.fn(async () => ({ deviceClass: 'phone' }));
      expect(
        await recorded({ automaticEventsSupported: async () => false, getDeviceContext: context })
      ).toEqual(nothing);
      expect(context).not.toHaveBeenCalled(); // that one also asks the App Store
      expect(await recorded({ automaticEventsSupported: async () => true })).toEqual(everything);
    });

    it('no answer is no reason to record nothing', async () => {
      expect(
        await recorded({
          automaticEventsSupported: () => Promise.reject(new Error('native')),
        })
      ).toEqual(everything);
      expect(
        await recorded(
          { automaticEventsSupported: () => new Promise(() => {}) },
          { nativeContextWaitMs: 1 }
        )
      ).toEqual(everything);
    });

    it('Android needs no question', async () => {
      const module = {
        automaticEventsSupported: vi.fn(async () => false),
        getDeviceContext: vi.fn(async () => ({ deviceClass: 'desktop' })), // a Chromebook
      };
      const device = { platform: 'android', bundleId: 'com.example.app' } as const;
      expect(await recorded(module, { device })).toEqual(everything);
      expect(module.automaticEventsSupported).not.toHaveBeenCalled();
      expect(module.getDeviceContext).not.toHaveBeenCalled();
    });

    it('a build from before 0.11.0 names the device', async () => {
      const older = { automaticEventsSupported: undefined };
      for (const deviceClass of ['mac', 'vision']) {
        expect(await recorded({ ...older, getDeviceContext: async () => ({ deviceClass }) })).toEqual(nothing);
      }
      expect(
        await recorded({ ...older, getDeviceContext: async () => ({ deviceClass: 'tablet' }) })
      ).toEqual(everything);
    });
  });
});
