import { describe, expect, it, vi } from 'vitest';
import { AutomaticEvent } from '../src/automaticEvents';
import type { ClientSeams } from '../src/client';
import { newOpeningProcess } from '../src/openings';
import { newSessionProcess } from '../src/sessions';
import { memoryStorage } from '../src/storage';
import type { RevenueHogConfig, StorageAdapter } from '../src/types';
import {
  fakeAttest,
  lockedStorage,
  makeClient,
  mockFetch,
  type MockFetch,
  type ScriptedResponse,
} from './helpers';

const NOON = Date.UTC(2026, 11, 24, 12, 0, 0);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Batch {
  bundleId: string;
  platform: string;
  environment?: string;
  events: { id: string; name: string; at: number; appUserId: string; properties?: unknown }[];
  sessions?: { appUserId: string; key: string; sessions: number; cold: number; seconds: number }[];
}

/** A phone with one process. `client` can be made again on the same storage for a relaunch. */
function phone(
  transport: MockFetch = mockFetch(),
  config: Partial<RevenueHogConfig> = {},
  seams: ClientSeams = {},
  storage: StorageAdapter = memoryStorage()
) {
  const world = {
    now: NOON,
    transport,
    storage,
    launch: (more: Partial<RevenueHogConfig> = {}) =>
      (world.client = makeClient(transport, { ...config, ...more }, storage, () => world.now, {
        sessionProcess: newSessionProcess(),
        openingProcess: newOpeningProcess(),
        ...seams,
      }).client),
    client: undefined as unknown as ReturnType<typeof makeClient>['client'],
    batches: () =>
      transport.requests
        .filter((r) => r.url.endsWith('/api/sdk/v1/events'))
        .map((r) => r.body as unknown as Batch),
    names: () => world.batches().flatMap((b) => b.events.map((e) => e.name)),
    /** `[name, properties]` of everything sent. */
    sent: () => world.batches().flatMap((b) => b.events.map((e) => [e.name, e.properties])),
  };
  world.launch();
  return world;
}

const off = (names: string[]) => ({ status: 200, json: JSON.stringify({ ok: true, automaticOff: names }) });

/** Lets everything run that has been set off. */
const settle = () => new Promise((r) => setTimeout(r, 0));

/** `hold()` keeps back the answer to the next request until what it returns is called. */
function slowTransport(script?: ScriptedResponse[]) {
  const transport = mockFetch(script);
  const { fetch } = transport;
  let held: Promise<void> | undefined;
  transport.fetch = async (url, init) => {
    const response = fetch(url, init);
    response.catch(() => {}); // thrown below, when it is time
    const wait = held;
    held = undefined;
    await wait;
    return response;
  };
  const hold = () => {
    let answer = () => {};
    held = new Promise<void>((resolve) => (answer = resolve));
    return () => answer();
  };
  return { transport, hold };
}

describe('event batches on the wire', () => {
  it('has an id for every event, the time of the call, and the environment', async () => {
    const app = phone(mockFetch(), { storeEnvironment: 'Sandbox' });
    void app.client.track('onboarding_step', { step: 'welcome', index: 0 });
    app.now += 1500;
    void app.client.recordAutomatic('rh_screenshot_taken');
    app.now += 60_000; // the batch goes out later than both happened
    await app.client.flush();
    const [batch, ...more] = app.batches();
    expect(more).toEqual([]);
    expect(batch).toEqual({
      bundleId: 'com.example.app',
      platform: 'ios',
      environment: 'Sandbox',
      events: [
        {
          id: expect.stringMatching(UUID),
          name: 'onboarding_step',
          properties: { step: 'welcome', index: 0 },
          at: NOON,
          appUserId: expect.stringMatching(/^\$anon_/),
        },
        {
          id: expect.stringMatching(UUID),
          name: 'rh_screenshot_taken',
          at: NOON + 1500,
          appUserId: expect.stringMatching(/^\$anon_/),
        },
      ],
    });
    expect(batch!.events[0]!.id).not.toBe(batch!.events[1]!.id);
  });

  it('declares the same environment as the open ping, or none', async () => {
    for (const storeEnvironment of ['Sandbox', 'Production', undefined]) {
      const app = phone(mockFetch(), storeEnvironment ? { storeEnvironment } : {});
      await app.client.sendDailyOpen();
      await app.client.track('step');
      await app.client.flush();
      const open = app.transport.requests.find((r) => r.url.endsWith('/open'))!.body;
      expect(open.environment).toBe(storeEnvironment);
      expect(app.batches()[0]!.environment).toBe(storeEnvironment);
    }
  });

  it('track still refuses the names of automatic events', async () => {
    const app = phone();
    await app.client.track('rh_screenshot_taken');
    await app.client.track('rh_anything');
    await app.client.flush();
    expect(app.batches()).toEqual([]);
  });

  it('sends an event that got no answer again, with the same id', async () => {
    const app = phone(mockFetch(['hang']));
    await app.client.track('paid');
    void app.client.flush(); // the app is killed while this is under way
    await new Promise((r) => setTimeout(r, 0));
    app.launch();
    await app.client.flush();
    const ids = app.batches().map((b) => b.events.map((e) => e.id));
    expect(ids).toHaveLength(2);
    expect(ids[1]).toEqual(ids[0]);
    await app.client.flush();
    expect(app.batches()).toHaveLength(2); // the server has it now
  });

  it('gives events of an older version an id, once', async () => {
    const storage = memoryStorage();
    await storage.setItem(
      'rh_event_buffer',
      JSON.stringify([{ name: 'old_step', at: NOON - 5000, appUserId: 'user_1' }])
    );
    const app = phone(mockFetch(['hang']), {}, {}, storage);
    void app.client.flush();
    await new Promise((r) => setTimeout(r, 0));
    app.launch();
    await app.client.flush();
    const [first, second] = app.batches().map((b) => b.events[0]!);
    expect(first).toEqual({
      name: 'old_step',
      at: NOON - 5000,
      appUserId: 'user_1',
      id: expect.stringMatching(UUID),
    });
    expect(second).toEqual(first);
  });

  it('queues a batch that cannot be delivered, and replays it with its ids', async () => {
    const app = phone(mockFetch(['network-error', 500, 429]));
    await app.client.recordAutomatic('rh_shared', { completed: true, to: 'mail' });
    await app.client.flush(); // three attempts, then the queue, whose replay lands
    const batches = app.batches();
    expect(batches).toHaveLength(4);
    expect(new Set(batches.map((b) => b.events[0]!.id)).size).toBe(1);
    expect(batches[3]!.events[0]!.properties).toEqual({ completed: true, to: 'mail' });
  });

  it('an event recorded while a batch is under way is not lost', async () => {
    const { transport, hold } = slowTransport();
    const app = phone(transport);
    await app.client.track('one');
    const answer = hold();
    const flushed = app.client.flush();
    await settle();
    const tracked = app.client.track('two');
    answer();
    await flushed;
    await tracked;
    await app.client.flush();
    expect(app.names()).toEqual(['one', 'two']);
  });
});

describe('stored values that are damaged', () => {
  /** Fails after so many reads that something must be going round in circles. */
  function limited(storage: StorageAdapter) {
    const world = { reads: 0, storage: { ...storage } };
    world.storage.getItem = async (key) => {
      if (++world.reads > 200) throw new Error('read without end');
      return storage.getItem(key);
    };
    return world;
  }
  const EVENTS = '/api/sdk/v1/events';

  it('a queued request that is not text is not sent without end', async () => {
    const world = limited(memoryStorage());
    await world.storage.setItem('rh_queue', JSON.stringify([{ path: EVENTS, body: { events: [] } }, null]));
    const app = phone(mockFetch(), {}, {}, world.storage);
    await app.client.setAttributes({ plan: 'pro' }); // replays the queue behind it
    await app.client.flush();
    expect(app.transport.requests).toHaveLength(1);
    expect(world.reads).toBeLessThan(200);
  });

  it('a store that swallows writes does not keep a flush going', async () => {
    for (const name of ['own', 'rh_shared']) {
      const inner = memoryStorage();
      await inner.setItem('rh_auto_events', '{"off":true}');
      const event = { id: 'a', name, at: NOON, appUserId: 'user_1' };
      await inner.setItem('rh_queue', JSON.stringify([{ path: EVENTS, body: JSON.stringify({ events: [event] }) }]));
      const world = limited({ ...inner, setItem: async () => {}, removeItem: async () => {} });
      const app = phone(mockFetch(), {}, {}, world.storage);
      await app.client.flush();
      expect(app.names()).toEqual(name === 'own' ? ['own'] : []);
      expect(world.reads).toBeLessThan(200);
    }
  });

  it('a store that swallows writes sends a waiting event once per flush, with one id', async () => {
    const inner = memoryStorage();
    const event = { id: 'a', name: 'step', at: NOON, appUserId: 'user_1' };
    await inner.setItem('rh_event_buffer', JSON.stringify([event]));
    const world = limited({ ...inner, setItem: async () => {}, removeItem: async () => {} });
    const app = phone(mockFetch(), {}, {}, world.storage);
    await app.client.flush();
    expect(app.batches().map((b) => b.events)).toEqual([[event]]);
    await app.client.flush();
    expect(app.batches().map((b) => b.events)).toEqual([[event], [event]]);
  });

  it('a flush ends, whatever storage says is in the queue', async () => {
    for (const path of ['feedback', 'identify']) {
      const inner = memoryStorage();
      let reads = 0;
      const never = async (key: string) => {
        if (key !== 'rh_queue') return inner.getItem(key);
        if (++reads > 1000) throw new Error('read without end');
        return JSON.stringify([{ path: `/api/sdk/v1/${path}`, body: `${reads}` }]);
      };
      const app = phone(mockFetch(), {}, {}, { ...inner, getItem: never });
      await app.client.flush();
      expect(app.transport.requests).toHaveLength(100);
    }
  });

  describe('a list that cannot be read is not replaced by a shorter one', () => {
    const old = { id: 'a', name: 'step', at: NOON, appUserId: 'user_1' };

    it('by a new event, by a flush, or when automatic events are switched off', async () => {
      const locked = lockedStorage({ rh_event_buffer: JSON.stringify([old]) }, 'rh_event_buffer');
      const app = phone(mockFetch(), {}, {}, locked.storage);
      await app.client.track('late');
      await app.client.flush();
      await app.client.setAutomaticEventsEnabled(false);
      expect(app.batches()).toEqual([]);
      locked.locked = false;
      await app.client.track('own');
      await app.client.flush();
      expect(app.names()).toEqual(['step', 'own']);
    });

    it('after a batch was sent, which then goes out once more with the same id', async () => {
      const locked = lockedStorage({ rh_event_buffer: JSON.stringify([old]) }, 'rh_event_buffer');
      locked.locked = false;
      const transport = mockFetch();
      const app = phone(
        { ...transport, fetch: (url, init) => ((locked.locked = true), transport.fetch(url, init)) },
        {},
        {},
        locked.storage
      );
      await app.client.flush();
      locked.locked = false;
      await app.client.flush();
      expect(app.batches().map(({ events }) => events)).toEqual([[old], [old]]);
    });
  });

  it('one damaged event does not hold up the others', async () => {
    const storage = memoryStorage();
    const good = { id: 'a', name: 'step', at: NOON, appUserId: 'user_1' };
    await storage.setItem('rh_event_buffer', JSON.stringify([null, 7, { at: NOON }, good]));
    const app = phone(mockFetch(), {}, {}, storage);
    await app.client.flush();
    expect(app.names()).toEqual(['step']);
    expect(await storage.getItem('rh_event_buffer')).toBeNull();
  });
});

describe('sessions on the wire', () => {
  it('goes alone at launch, with the next batch, and at going to the background', async () => {
    const app = phone();
    void app.client.appStateChanged('active');
    await app.client.flush();
    expect(app.batches()).toEqual([
      {
        bundleId: 'com.example.app',
        platform: 'ios',
        events: [],
        sessions: [
          {
            appUserId: expect.stringMatching(/^\$anon_/),
            day: '2026-12-24',
            key: expect.stringMatching(/^[0-9a-f]{16}$/),
            sessions: 1,
            cold: 1,
            seconds: 0,
          },
        ],
      },
    ]);
    const { key } = app.batches()[0]!.sessions![0]!;

    app.now += 20_000;
    await app.client.track('step');
    await app.client.flush();
    expect(app.batches()[1]!.events).toHaveLength(1);
    expect(app.batches()[1]!.sessions).toMatchObject([{ key, sessions: 1, seconds: 20 }]);

    app.now += 10_000;
    await app.client.appStateChanged('background');
    expect(app.batches()[2]!.sessions).toMatchObject([{ key, sessions: 1, seconds: 30 }]);

    await app.client.flush(); // nothing new
    expect(app.batches()).toHaveLength(3);
  });

  it('going to the background sends the events that are waiting', async () => {
    const app = phone();
    await app.client.track('almost_paid');
    await app.client.appStateChanged('background');
    expect(app.names()).toEqual(['almost_paid']);
  });

  it('stores the session before it sends anything', async () => {
    const storage = memoryStorage();
    let storedWhenSending: string | null = null;
    const transport = mockFetch();
    const inner = transport.fetch;
    transport.fetch = async (url, init) => {
      storedWhenSending = await storage.getItem('rh_sessions');
      return inner(url, init);
    };
    const app = phone(transport, {}, {}, storage);
    await app.client.appStateChanged('active');
    app.now += 33_000;
    await app.client.appStateChanged('background');
    expect(storedWhenSending).toContain('33000');
  });

  it('are not queued when offline: the next request has the newer totals', async () => {
    const app = phone(mockFetch(['network-error']));
    await app.client.appStateChanged('active');
    app.now += 5000;
    await app.client.appStateChanged('background');
    expect(app.batches()).toHaveLength(1); // one attempt is enough for totals
    expect(await app.storage.getItem('rh_queue')).toBeNull();
    app.now += 60_000;
    await app.client.appStateChanged('active');
    app.now += 5000;
    await app.client.appStateChanged('background');
    expect(app.batches()[1]!.sessions).toMatchObject([{ sessions: 2, cold: 1, seconds: 10 }]);
  });

  it('a batch that has to be queued goes into the queue without them', async () => {
    const app = phone(mockFetch(['network-error', 'network-error', 'network-error', 'network-error']));
    await app.client.appStateChanged('active');
    await app.client.track('step');
    await app.client.flush();
    const queue = JSON.parse((await app.storage.getItem('rh_queue'))!) as { body: string }[];
    expect(queue).toHaveLength(1);
    const body = JSON.parse(queue[0]!.body) as Batch;
    expect(body.events).toHaveLength(1);
    expect(body).not.toHaveProperty('sessions');
    await app.client.flush();
    expect(app.batches().at(-2)!.sessions).toHaveLength(1);
  });

  it('move along when an anonymous person logs in, without a request of their own', async () => {
    const app = phone();
    void app.client.appStateChanged('active');
    await app.client.flush();
    const before = app.batches()[0]!.sessions![0]!;
    app.now += 8000;
    await app.client.identify('user_1');
    expect(app.batches()).toHaveLength(1);
    app.now += 2000;
    await app.client.appStateChanged('background');
    expect(app.batches()[1]!.sessions).toEqual([{ ...before, appUserId: 'user_1', seconds: 10 }]);
  });

  it('move along when a guest signs in', async () => {
    const app = phone();
    await app.client.identify('guest_1', undefined, { isGuest: true });
    await app.client.appStateChanged('active');
    app.now += 60_000;
    await app.client.flush();
    const before = app.batches().at(-1)!.sessions![0]!;
    expect(before).toMatchObject({ appUserId: 'guest_1', seconds: 60 });
    await app.client.identify('user_1');
    app.now += 2000;
    await app.client.appStateChanged('background');
    expect(app.batches().at(-1)!.sessions).toEqual([{ ...before, appUserId: 'user_1', seconds: 62 }]);
  });

  it('come after a login that had to wait, like everything else of the new user', async () => {
    const app = phone(mockFetch(Array(30).fill('network-error')));
    await app.client.appStateChanged('active');
    await app.client.track('before');
    await app.client.identify('user_1');
    await app.client.track('after');
    app.transport.script.length = 0; // online again
    const offline = app.transport.requests.length;
    app.now += 5000;
    await app.client.appStateChanged('background');
    const sent = app.transport.requests.slice(offline).map(({ url, body }) => ({
      path: url.split('/v1/')[1],
      events: (body as unknown as Batch).events?.map((e) => e.name),
      totals: (body as unknown as Batch).sessions?.map((s) => [s.appUserId, s.seconds]),
    }));
    expect(sent).toEqual([
      { path: 'events', events: ['before'], totals: undefined },
      { path: 'identify', events: undefined, totals: undefined },
      { path: 'events', events: ['after'], totals: [['user_1', 5]] },
    ]);
  });

  it('are held back while a login cannot be sent', async () => {
    const app = phone(mockFetch(Array(30).fill('network-error')));
    await app.client.appStateChanged('active');
    await app.client.identify('user_1');
    app.transport.script.length = 1; // the login fails once more
    const offline = app.transport.requests.length;
    await app.client.flush();
    const paths = () => app.transport.requests.slice(offline).map((r) => r.url.split('/v1/')[1]);
    expect(paths()).toEqual(['identify']);
    await app.client.flush();
    expect(paths()).toEqual(['identify', 'identify', 'events']);
    expect(app.batches().at(-1)!.sessions).toMatchObject([{ appUserId: 'user_1', sessions: 1 }]);
  });

  it('start over with a new key after reset()', async () => {
    const app = phone();
    await app.client.identify('user_1');
    await app.client.appStateChanged('active');
    app.now += 8000;
    await app.client.reset();
    app.now += 2000;
    await app.client.appStateChanged('background');
    const [old, fresh] = app.batches().at(-1)!.sessions!;
    expect(old).toMatchObject({ appUserId: 'user_1', sessions: 1, seconds: 8 });
    expect(fresh).toMatchObject({ sessions: 1, cold: 1, seconds: 2 });
    expect(fresh!.appUserId).toMatch(/^\$anon_/);
    expect(fresh!.key).not.toBe(old!.key);
  });

  it('a first launch has one anonymous id, whoever asks first', async () => {
    const base = memoryStorage();
    const slowly = () => new Promise((r) => setTimeout(r, 1));
    const app = phone(mockFetch(), {}, {}, {
      ...base,
      getItem: async (k) => (await slowly(), base.getItem(k)),
      // Long enough for everybody to ask before it is stored.
      setItem: async (k, v) => {
        if (k === 'rh_anon_id') for (let i = 0; i < 10; i++) await slowly();
        await base.setItem(k, v);
      },
    });
    void app.client.appStateChanged('active');
    void app.client.track('first_open');
    void app.client.paywall('pro', ['pro.monthly']);
    await app.client.sendDailyOpen();
    await app.client.flush();
    const ids = app.transport.requests.flatMap((r) => {
      const body = r.body as unknown as Partial<Batch> & { appUserId?: string };
      return [body.appUserId, ...(body.events ?? []).map((e) => e.appUserId), ...(body.sessions ?? []).map((s) => s.appUserId)];
    });
    expect(ids.filter(Boolean).length).toBeGreaterThanOrEqual(4);
    expect(new Set(ids.filter(Boolean)).size).toBe(1);
  });
});

describe('the switches and what was recorded already', () => {
  it("setAutomaticEventsEnabled(false) throws it away, and leaves the app's own events", async () => {
    const app = phone(mockFetch(['network-error', 'network-error', 'network-error', 'network-error']));
    await app.client.appStateChanged('active');
    await app.client.track('own_queued');
    await app.client.recordAutomatic('rh_shared', { completed: false });
    await app.client.flush(); // offline: both wait in one queued batch now
    await app.client.track('own_buffered');
    await app.client.recordAutomatic('rh_screenshot_taken');
    app.transport.requests.splice(0);

    await app.client.setAutomaticEventsEnabled(false);
    expect(app.transport.requests).toEqual([]);
    expect(await app.storage.getItem('rh_sessions')).toBeNull();
    await app.client.recordAutomatic('rh_screenshot_taken');
    app.now += 5000;
    await app.client.appStateChanged('background');
    expect(app.names().sort()).toEqual(['own_buffered', 'own_queued']);
    expect(app.batches().every((b) => b.sessions === undefined)).toBe(true);
  });

  it('throws it away for good, also when it is switched on again before anything is sent', async () => {
    const app = phone(mockFetch(['network-error', 'network-error', 'network-error', 'network-error']));
    await app.client.recordAutomatic('rh_shared', { completed: false });
    await app.client.flush(); // offline: queued
    await app.client.recordAutomatic('rh_screenshot_taken');
    app.transport.requests.splice(0);
    await app.client.setAutomaticEventsEnabled(false);
    await app.client.setAutomaticEventsEnabled(true);
    await app.client.flush();
    expect(app.transport.requests).toEqual([]);
  });

  describe.each([
    ['a no', [false]],
    ['a no and then a yes', [false, true]],
  ])('%s while a request is under way', (_name, answers) => {
    const say = (app: ReturnType<typeof phone>) =>
      answers.forEach((on) => void app.client.setAutomaticEventsEnabled(on));

    it('holds for its next attempt', async () => {
      const { transport, hold } = slowTransport(['network-error']);
      const app = phone(transport);
      await app.client.appStateChanged('active');
      await app.client.recordAutomatic('rh_screenshot_taken');
      await app.client.track('own');
      const answer = hold();
      const flushed = app.client.flush();
      await settle();
      say(app);
      answer();
      await flushed;
      const [first, second, ...more] = app.batches();
      expect(first).toMatchObject({ events: [{ name: 'rh_screenshot_taken' }, { name: 'own' }], sessions: [{}] });
      expect(second!.events.map((e) => e.name)).toEqual(['own']);
      expect(second!.sessions).toBeUndefined();
      expect(more).toEqual([]);
    });

    it('holds when that was its last attempt', async () => {
      const transport = mockFetch(Array(3).fill('network-error'));
      const { fetch } = transport;
      transport.fetch = (url, init) => {
        const answer = fetch(url, init);
        if (transport.requests.length === 3) say(app);
        return answer;
      };
      const app = phone(transport);
      await app.client.recordAutomatic('rh_screenshot_taken');
      await app.client.track('own');
      await app.client.flush();
      await app.client.flush();
      const both = ['rh_screenshot_taken', 'own'];
      expect(app.batches().map((b) => b.events.map((e) => e.name))).toEqual([both, both, both, ['own']]);
    });

    it('holds for what waits in the queue behind it', async () => {
      const { transport, hold } = slowTransport(Array(4).fill('network-error'));
      const app = phone(transport);
      await app.client.recordAutomatic('rh_screenshot_taken');
      await app.client.track('own_queued');
      await app.client.flush(); // offline
      await app.client.track('own');
      transport.requests.length = 0;
      const answer = hold();
      const flushed = app.client.flush();
      await settle();
      expect(app.names()).toEqual(['own']);
      say(app);
      answer();
      await flushed;
      expect(app.names()).toEqual(['own', 'own_queued']);
    });

    it('holds for what is on its way to the buffer', async () => {
      const { transport, hold } = slowTransport();
      const app = phone(transport);
      await app.client.track('own');
      const answer = hold();
      void app.client.flush();
      await settle();
      void app.client.recordAutomatic('rh_screenshot_taken');
      say(app);
      void app.client.recordAutomatic('rh_shared', { completed: true });
      answer();
      await app.client.flush();
      expect(app.names()).toEqual(answers.at(-1) ? ['own', 'rh_shared'] : ['own']);
    });
  });

  it('a session that begins with a yes is not taken for one the server has', async () => {
    const { transport, hold } = slowTransport(Array(30).fill('network-error'));
    const app = phone(transport);
    await app.client.appStateChanged('active');
    await app.client.identify('user_1'); // offline, so it waits, and the next flush sends it first
    transport.script.length = 0;
    const answer = hold();
    const flushed = app.client.flush();
    await settle();
    void app.client.setAutomaticEventsEnabled(false);
    void app.client.setAutomaticEventsEnabled(true);
    answer();
    await flushed;
    await app.client.flush();
    expect(app.batches().flatMap((b) => b.sessions ?? [])).toMatchObject([{ appUserId: 'user_1', sessions: 1 }]);
  });

  it('a no holds when storage refuses it, and rejects nothing', async () => {
    const storage = memoryStorage();
    const { transport, hold } = slowTransport();
    const removeItem = async (key: string) => {
      if (key === 'rh_event_buffer') throw new Error('full');
      await storage.removeItem(key);
    };
    const app = phone(transport, {}, {}, { ...storage, removeItem });
    await app.client.recordAutomatic('rh_screenshot_taken');
    const answer = hold();
    const flushed = app.client.flush();
    await settle();
    const said = app.client.setAutomaticEventsEnabled(false);
    await settle();
    answer();
    await Promise.all([flushed, said]);
    transport.requests.length = 0;
    await app.client.flush();
    expect(app.batches()).toEqual([]);
  });

  it('is remembered, and switching on again starts from there', async () => {
    const app = phone();
    await app.client.setAutomaticEventsEnabled(false);
    app.launch();
    await app.client.appStateChanged('active');
    await app.client.recordAutomatic('rh_screenshot_taken');
    app.now += 10_000;
    await app.client.setAutomaticEventsEnabled(true);
    await app.client.recordAutomatic('rh_shared', { completed: true });
    app.now += 5000;
    await app.client.appStateChanged('background');
    expect(app.sent()).toEqual([['rh_shared', { completed: true }]]);
    expect(app.batches()[0]!.sessions).toMatchObject([{ sessions: 1, seconds: 5 }]);
  });

  it('counts from the moment it is called, whatever is still under way', async () => {
    const app = phone();
    await app.client.flush();
    void app.client.track('own');
    void app.client.recordAutomatic('rh_screenshot_taken');
    void app.client.setAutomaticEventsEnabled(false);
    await app.client.flush();
    expect(app.names()).toEqual(['own']);
  });

  it('enableAutomaticEvents: false records nothing by itself, track goes on', async () => {
    const app = phone(mockFetch(), { enableAutomaticEvents: false });
    await app.client.setAutomaticEventsEnabled(true);
    await app.client.appStateChanged('active');
    await app.client.purchaseStarted('pro');
    await app.client.purchaseCancelled();
    await app.client.track('own');
    app.now += 5000;
    await app.client.appStateChanged('background');
    expect(app.names()).toEqual(['own']);
    expect(app.batches()[0]!.sessions).toBeUndefined();
    expect(app.client.mayRecord('purchases')).toBe(false);
  });

  it('automaticEvents names the groups', async () => {
    const app = phone(mockFetch(), { automaticEvents: ['purchases'] });
    await app.client.appStateChanged('active');
    await app.client.purchaseStarted('pro');
    await app.client.recordAutomatic('rh_shared', { completed: true });
    await app.client.appStateChanged('background');
    expect(app.names()).toEqual(['rh_purchase_started']);
    expect(app.batches()[0]!.sessions).toBeUndefined();
  });

  it('an update that leaves a group out does not send what an older version recorded', async () => {
    const app = phone();
    await app.client.recordAutomatic('rh_shared', { completed: true });
    await app.client.recordAutomatic('rh_screenshot_taken');
    app.launch({ automaticEvents: ['screenshots'] });
    await app.client.flush();
    expect(app.names()).toEqual(['rh_screenshot_taken']);
    app.launch();
    await app.client.flush();
    expect(app.names()).toEqual(['rh_screenshot_taken']); // gone, not waiting
  });
});

describe('the server switches automatic events off', () => {
  it('with the answer to an open ping: single events', async () => {
    const app = phone(mockFetch([off(['rh_screenshot_taken'])]));
    await app.client.sendDailyOpen();
    await app.client.recordAutomatic('rh_screenshot_taken');
    await app.client.recordAutomatic('rh_shared', { completed: true });
    app.launch();
    await app.client.recordAutomatic('rh_screenshot_taken');
    await app.client.flush();
    expect(app.names()).toEqual(['rh_shared']);
  });

  it('with the answer to a batch: sessions', async () => {
    const app = phone(mockFetch([off(['rh_session'])]));
    void app.client.appStateChanged('active');
    await app.client.flush();
    expect(app.batches()).toHaveLength(1);
    expect(await app.storage.getItem('rh_sessions')).toBeNull();
    app.now += 5000;
    await app.client.recordAutomatic('rh_shared', { completed: true });
    await app.client.appStateChanged('background');
    expect(app.batches()[1]!.sessions).toBeUndefined();
  });

  it('everything, also what waits in the queue, and on again', async () => {
    const transport = mockFetch(['network-error', 'network-error', 'network-error', 'network-error']);
    const app = phone(transport);
    await app.client.track('own');
    await app.client.recordAutomatic('rh_shared', { completed: true });
    await app.client.flush();
    transport.requests.splice(0);

    transport.script.push(off(['*']), 200, off([]));
    await app.client.sendDailyOpen();
    await app.client.recordAutomatic('rh_screenshot_taken');
    await app.client.flush();
    expect(app.names()).toEqual(['own']);

    app.now += 86_400_000;
    await app.client.sendDailyOpen();
    await app.client.recordAutomatic('rh_screenshot_taken');
    await app.client.flush();
    expect(app.names()).toEqual(['own', 'rh_screenshot_taken']);
  });

  it('a queued batch with nothing else in it is not sent at all', async () => {
    const transport = mockFetch(['network-error', 'network-error', 'network-error', 'network-error']);
    const app = phone(transport);
    await app.client.recordAutomatic('rh_shared', { completed: true });
    await app.client.flush();
    transport.requests.splice(0);
    transport.script.push(off(['rh_shared']));
    await app.client.sendDailyOpen();
    await app.client.flush();
    expect(app.batches()).toEqual([]);
    // It is gone, not waiting for the switch to change back.
    app.now += 86_400_000;
    transport.script.push(off([]));
    await app.client.sendDailyOpen();
    await app.client.flush();
    expect(app.batches()).toEqual([]);
  });

  it('an answer without the list, an error or something unreadable changes nothing', async () => {
    const app = phone(
      mockFetch([
        off(['rh_shared']),
        { status: 200, json: '{"ok":true}' },
        { status: 200, json: '<html>' },
        { status: 200, json: 'null' },
        { status: 400, json: '{"automaticOff":[]}' },
        200,
      ])
    );
    for (let i = 0; i < 6; i++) {
      await app.client.track(`step_${i}`);
      await app.client.flush();
    }
    await app.client.recordAutomatic('rh_shared', { completed: true });
    await app.client.recordAutomatic('rh_screenshot_taken');
    await app.client.flush();
    expect(app.names()).not.toContain('rh_shared');
    expect(app.names()).toContain('rh_screenshot_taken');
  });

  it('only listens to answers that have the switches', async () => {
    const app = phone(mockFetch([off(['*'])]));
    await app.client.identify('user_1'); // the first answer belongs to this
    await app.client.recordAutomatic('rh_shared', { completed: true });
    await app.client.flush();
    expect(app.names()).toEqual(['rh_shared']);
  });
});

describe('limits', () => {
  it('sends 50 of one name a day', async () => {
    const app = phone();
    for (let i = 0; i < 60; i++) await app.client.recordAutomatic('rh_screenshot_taken');
    await app.client.flush();
    expect(app.names()).toHaveLength(50);
  });

  it('counts a link to the subscriptions page once when the app reports it too', async () => {
    const app = phone();
    await app.client.recordAutomatic('rh_manage_subscription_opened');
    app.now += 200;
    await app.client.recordAutomatic('rh_manage_subscription_opened');
    await app.client.flush();
    expect(app.names()).toHaveLength(1);
  });
});

describe('purchases', () => {
  it('sends started, cancelled and failed with their product', async () => {
    const app = phone();
    await app.client.purchaseStarted('pro.monthly');
    app.now += 5000;
    await app.client.purchaseCancelled();
    app.now += 60_000;
    await app.client.purchaseStarted('pro.yearly');
    app.now += 5000;
    await app.client.purchaseFailed(undefined, { code: 'network-error' });
    app.now += 60_000;
    await app.client.purchaseFailed('lifetime', new Error('no idea'));
    await app.client.flush();
    expect(app.sent()).toEqual([
      ['rh_purchase_started', { product: 'pro.monthly' }],
      ['rh_purchase_cancelled', { product: 'pro.monthly' }],
      ['rh_purchase_started', { product: 'pro.yearly' }],
      ['rh_purchase_failed', { product: 'pro.yearly', reason: 'network' }],
      ['rh_purchase_failed', { product: 'lifetime', reason: 'unknown' }],
    ]);
  });

  it('leaves the product out when nobody knows it', async () => {
    const app = phone();
    await app.client.purchaseStarted();
    app.now += 40_000;
    await app.client.purchaseCancelled('not a product id');
    await app.client.flush();
    expect(app.sent()).toEqual([
      ['rh_purchase_started', undefined],
      ['rh_purchase_cancelled', undefined],
    ]);
  });

  it('purchaseFailed with a cancelled purchase is cancelled, one that waits for approval is nothing', async () => {
    const app = phone();
    await app.client.purchaseFailed('pro', { code: 'E_USER_CANCELLED' });
    await app.client.purchaseFailed('kids', { code: 'deferred-payment' });
    await app.client.flush();
    expect(app.sent()).toEqual([['rh_purchase_cancelled', { product: 'pro' }]]);
  });

  it('takes the product from the error when the app gives none', async () => {
    const app = phone();
    await app.client.purchaseFailed(undefined, { code: 'already-owned', productId: 'pro' });
    await app.client.flush();
    expect(app.sent()).toEqual([['rh_purchase_failed', { product: 'pro', reason: 'already_owned' }]]);
  });

  it('counts what a listener and the app both report once', async () => {
    const app = phone();
    await app.client.purchaseStarted('pro');
    await app.client.purchaseError({ code: 'user-cancelled' }, 'expo-iap', 'android');
    await app.client.purchaseCancelled('pro');
    await app.client.flush();
    expect(app.sent()).toEqual([
      ['rh_purchase_started', { product: 'pro' }],
      ['rh_purchase_cancelled', { product: 'pro' }],
    ]);
  });

  it('leaves out errors of other store calls on iOS, unless a purchase is open', async () => {
    const app = phone();
    const error = { code: 'service-error' };
    await app.client.purchaseError(error, 'expo-iap', 'ios');
    await app.client.purchaseStarted('pro');
    await app.client.purchaseError(error, 'expo-iap', 'ios');
    app.now += 10_000;
    await app.client.purchaseError(error, 'expo-iap', 'ios'); // that purchase is over
    await app.client.purchaseStarted('pro');
    await app.client.attributePurchase({ originalTransactionId: '1', productId: 'pro' });
    app.now += 60_000;
    await app.client.purchaseError(error, 'expo-iap', 'ios'); // so is this one, it went through
    await app.client.flush();
    expect(app.sent()).toEqual([
      ['rh_purchase_started', { product: 'pro' }],
      ['rh_purchase_failed', { product: 'pro', reason: 'store_problem' }],
      ['rh_purchase_started', { product: 'pro' }],
    ]);
  });
});

describe('what the app says about a sign-in', () => {
  it('is sent with the provider and the result', async () => {
    const app = phone();
    await app.client.signInFinished('google', 'finished');
    await app.client.signInFinished('passkey', 'cancelled');
    await app.client.flush();
    expect(app.sent()).toEqual([
      ['rh_sign_in_finished', { provider: 'google', result: 'finished' }],
      ['rh_sign_in_finished', { provider: 'passkey', result: 'cancelled' }],
    ]);
  });

  it('names no provider that has no name here', async () => {
    const app = phone();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const provider of ['login.example.com', 'Google', '', undefined, null, 7]) {
      await app.client.signInFinished(provider as never, 'failed');
    }
    await app.client.flush();
    const other = ['rh_sign_in_finished', { provider: 'other', result: 'failed' }];
    expect(app.sent()).toEqual([other, other, other, other, other, other]);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('is ignored without a result that there is, and the log says so', async () => {
    const app = phone(mockFetch(), { logLevel: 'warn' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const result of ['success', '', undefined, null, {}]) {
      await app.client.signInFinished('google', result as never);
    }
    expect(log).toHaveBeenCalledTimes(5);
    expect(log.mock.calls[0]!.join(' ')).toMatch(/has to be one of finished, cancelled, failed$/);
    log.mockRestore();
    await app.client.flush();
    expect(app.sent()).toEqual([]);
  });

  it('is recorded only with its group', async () => {
    const app = phone(mockFetch(), { automaticEvents: ['purchases'] });
    await app.client.signInFinished('google', 'finished');
    await app.client.flush();
    expect(app.sent()).toEqual([]);
  });
});

describe('screens', () => {
  const WITH_SCREENS = { automaticEvents: [...AutomaticEvent.standard, 'screens'] as const };

  it('travel with the totals of the day, and are no events', async () => {
    const app = phone(mockFetch(), WITH_SCREENS);
    await app.client.appStateChanged('active');
    await app.client.screen('Home');
    await app.client.screen('  Paywall\n');
    app.now += 5000;
    await app.client.appStateChanged('background');
    await app.client.flush();
    expect(app.sent()).toEqual([]);
    expect(app.batches().at(-1)!.sessions).toMatchObject([
      { sessions: 1, seconds: 5, screens: { Home: [1, 0], Paywall: [1, 1] } },
    ]);
  });

  it('are not counted for an app that did not ask', async () => {
    const app = phone();
    await app.client.appStateChanged('active');
    await app.client.screen('Home');
    await app.client.flush();
    expect(app.batches().at(-1)!.sessions![0]).not.toHaveProperty('screens');
  });

  it('need a name, and the log says so', async () => {
    const app = phone(mockFetch(), { ...WITH_SCREENS, logLevel: 'warn' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await app.client.appStateChanged('active');
    for (const name of ['', ' \n', undefined, null, 7, {}]) await app.client.screen(name as never);
    expect(log.mock.calls.filter(([line]) => String(line).includes('screen called without a name'))).toHaveLength(6);
    log.mockRestore();
    await app.client.flush();
    expect(app.batches().at(-1)!.sessions![0]).not.toHaveProperty('screens');
  });
});

describe('ownPages', () => {
  it('that are no pages are named in the log, once', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    phone(mockFetch(), {
      logLevel: 'warn',
      ownPages: ['example.com/terms', 'https://example.com', 'Example.com'],
    });
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('ownPages'));
    log.mockRestore();
    expect(lines).toEqual([
      '[revenuehog] ownPages: "https://example.com" is no page, or one too many, ignored',
      '[revenuehog] ownPages: "Example.com" is no page, or one too many, ignored',
    ]);
  });
});

describe('where it runs', () => {
  const native = (deviceClass?: string) => ({
    ...fakeAttest(),
    getDeviceContext: async () => (deviceClass ? { deviceClass } : {}),
  });

  it.each(['mac', 'vision', 'tv', 'desktop'])('records nothing on a %s', async (deviceClass) => {
    const app = phone(mockFetch(), {}, { attestModule: native(deviceClass) });
    await app.client.appStateChanged('active');
    await app.client.recordAutomatic('rh_screenshot_taken');
    await app.client.track('own');
    await app.client.flush();
    expect(app.names()).toEqual(['own']);
    expect(app.batches()[0]!.sessions).toBeUndefined();
  });

  it.each([
    ['iPhone', native('phone')],
    ['iPad', native('tablet')],
    ['native build that does not say', native()],
    ['native build from before 0.8.0', fakeAttest()],
    ['Expo Go', null],
    ['native build that never answers', { ...fakeAttest(), getDeviceContext: () => new Promise<never>(() => {}) }],
  ])('records on an %s', async (_where, attestModule) => {
    const app = phone(mockFetch(), {}, { attestModule, nativeContextWaitMs: 5 });
    await app.client.recordAutomatic('rh_screenshot_taken');
    await app.client.flush();
    expect(app.names()).toEqual(['rh_screenshot_taken']);
  });
});
