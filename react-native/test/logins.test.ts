import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttestModule } from '../src/attestation';
import { isMadeUp, personBehind, SECONDS_FOR_SOON, type CurrentUser } from '../src/logins';
import type { StorageAdapter } from '../src/types';
import { fakeAttest, lockedStorage, makeClient, mockFetch, type MockFetch } from './helpers';

/** The cases every SDK runs. */
const cases = JSON.parse(readFileSync(new URL('../../docs/logins.json', import.meta.url), 'utf8')) as {
  secondsForSoon: number;
  people: { case: string; current?: CurrentUser; id: string; isGuest?: boolean; is: string }[];
  nobody: string[];
  somebody: string[];
  guests: string[];
  notGuests: string[];
};

const MADE_UP = '$RCAnonymousID:87c6049c58069238dce29853916d624c';

let clock = 1_766_664_000_000;
let values = new Map<string, string>();
let lines: string[] = [];

beforeEach(() => {
  clock = 1_766_664_000_000;
  values = new Map();
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void lines.push(String(line)));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** `wrote` hears of every write once it is there. */
function storageOf(stored: Map<string, string>, wrote: () => void = () => {}): StorageAdapter {
  return {
    getItem: async (key) => stored.get(key) ?? null,
    setItem: async (key, value) => {
      stored.set(key, value);
      wrote();
    },
    removeItem: async (key) => {
      stored.delete(key);
      wrote();
    },
  };
}

type Ask = NonNullable<AttestModule['isGuestAccount']>;

/** Another launch of the app when it is called again: the same storage and a new client. */
function launch(
  transport: MockFetch = mockFetch(),
  { storage = storageOf(values), isGuestAccount }: { storage?: StorageAdapter; isGuestAccount?: Ask } = {}
) {
  const module: AttestModule = { ...fakeAttest(), isSimulator: async () => true, isGuestAccount };
  return makeClient(transport, { logLevel: 'debug' }, storage, () => clock, { attestModule: module }).client;
}

const pathsOf = (transport: MockFetch) => transport.requests.map((r) => r.url.split('/').at(-1));
const loginsOf = (transport: MockFetch) =>
  transport.requests.filter((r) => r.url.endsWith('/identify')).map((r) => r.body);
const queued = () =>
  (JSON.parse(values.get('rh_queue') ?? '[]') as { path: string }[]).map((r) => r.path.split('/').at(-1));

/** What storage held while the first request was under way, which is where the app ends. */
function endingAtTheFirstRequest(transport: MockFetch) {
  const { fetch } = transport;
  const found: { values?: Map<string, string> } = {};
  transport.fetch = (url, init) => {
    found.values ??= new Map(values);
    return fetch(url, init);
  };
  return found as { values: Map<string, string> };
}

describe('the rules', () => {
  it('knows the person behind an ID', () => {
    expect(SECONDS_FOR_SOON).toBe(cases.secondsForSoon);
    expect(cases.people.length).toBeGreaterThan(15);
    for (const one of cases.people) {
      expect(personBehind(one.id, one.isGuest, one.current), one.case).toBe(one.is);
    }
  });

  it('takes no text for an ID that is none', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.sendDailyOpen();
    const anonymous = values.get('rh_anon_id');
    transport.requests.length = 0;
    expect(cases.nobody.length).toBeGreaterThan(20);
    for (const id of cases.nobody) await client.identify(id);
    // What JavaScript passes when it has no ID, or an object instead of one.
    for (const id of [undefined, null, {}, Number.NaN]) await client.identify(id as unknown as string);
    expect(transport.requests).toEqual([]);
    expect(values.get('rh_user_id')).toBeUndefined();
    expect(values.get('rh_anon_id')).toBe(anonymous);

    for (const id of cases.somebody) {
      await client.identify(id);
      expect(values.get('rh_user_id')).toBe(id);
      await client.reset();
    }
  });

  it('knows the IDs that others make up', () => {
    for (const id of cases.guests) expect(isMadeUp(id), id).toBe(true);
    for (const id of cases.notGuests) expect(isMadeUp(id), id).toBe(false);
  });

  it('takes a number, and leaves out blanks', async () => {
    const transport = mockFetch();
    const asked: string[] = [];
    const client = launch(transport, { isGuestAccount: async (id) => (asked.push(id), null) });
    await client.identify(4711 as unknown as string, undefined, null as never);
    await client.reset();
    await client.identify(' user_42\n');
    expect(loginsOf(transport).map((r) => r.appUserId)).toEqual(['4711', 'user_42']);
    expect(asked).toEqual(['4711', 'user_42']);
  });
});

describe('who it is', () => {
  it('a guest who signs in stays one person', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('guest_1', undefined, { isGuest: true });
    const anonymous = values.get('rh_anon_id');
    values.set('rh_paywall_cache', '{"pro":{}}');
    clock += 3_600_000;
    await client.identify('user_42');

    // What it holds was asked for under the old ID.
    expect(values.has('rh_paywall_cache')).toBe(false);
    const [first, second] = loginsOf(transport);
    expect(first).toMatchObject({ appUserId: 'guest_1', anonymousAppUserId: anonymous });
    expect(first).not.toHaveProperty('previousAppUserId');
    expect(second).toMatchObject({
      appUserId: 'user_42',
      anonymousAppUserId: anonymous,
      previousAppUserId: 'guest_1',
      previousReason: 'guest',
    });
    expect(values.get('rh_user_id')).toBe('user_42');
    expect(lines.some((line) => line.includes('without reset()'))).toBe(false);
  });

  it('a guest is remembered across launches', async () => {
    await launch(mockFetch(), { isGuestAccount: async () => true }).identify('firebase_1');
    clock += 3 * 86_400_000;
    const transport = mockFetch();
    await launch(transport).identify('user_42');
    expect(loginsOf(transport)[0].previousAppUserId).toBe('firebase_1');
  });

  it('an ID of a purchase library is a guest', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify(MADE_UP);
    clock += 60_000;
    await client.identify('user_42');
    expect(loginsOf(transport)[1].previousAppUserId).toBe(MADE_UP);
  });

  it('two IDs in one go are one person', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('abc');
    clock += 9_000;
    await client.identify('user_42');
    expect(loginsOf(transport)[1]).toMatchObject({ previousAppUserId: 'abc', previousReason: 'soon' });
  });

  // The first request can take longer than ten seconds, and the second call waits for it.
  it('goes by the time of the calls, not by when they get their turn', async () => {
    const transport = mockFetch();
    const { fetch } = transport;
    transport.fetch = (url, init) => {
      clock += 45_000;
      return fetch(url, init);
    };
    const client = launch(transport);
    const first = client.identify('abc');
    clock += 1_000;
    await Promise.all([first, client.identify('user_42')]);
    expect(loginsOf(transport)[1].previousReason).toBe('soon');
  });

  it('an ID of an earlier launch is not soon', async () => {
    await launch().identify('user_1');
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('user_1');
    await client.identify('user_2');
    expect(loginsOf(transport)[1]).not.toHaveProperty('previousAppUserId');
  });

  it('another user starts with a fresh anonymous ID', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('user_1');
    const anonymous = values.get('rh_anon_id');
    await client.attributePurchase({ originalTransactionId: 'txn_1' });
    clock += 60_000;
    await client.identify('user_2');

    const second = loginsOf(transport)[1];
    expect(second).not.toHaveProperty('previousAppUserId');
    expect(second).not.toHaveProperty('previousReason');
    expect(second.anonymousAppUserId).toMatch(/^\$anon_/);
    expect(second.anonymousAppUserId).not.toBe(anonymous);
    // The purchases of the device follow the user, as they always did.
    expect(JSON.parse(values.get('rh_sent_txns') ?? '')).toEqual({ txn_1: 'user_2' });
    const warnings = lines.filter((line) => line.includes('without reset()'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toMatch(/user_1|user_2|\n/);
  });

  it('a guest after an account is somebody new', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('user_1');
    const anonymous = values.get('rh_anon_id');
    await client.attributePurchase({ originalTransactionId: 'txn_1' });
    await client.identify('guest_1', undefined, { isGuest: true });

    const second = loginsOf(transport)[1];
    expect(second.appUserId).toBe('guest_1');
    expect(second).not.toHaveProperty('previousAppUserId');
    expect(second.anonymousAppUserId).not.toBe(anonymous);
    // Like after reset(): what the last one bought is theirs.
    expect(values.has('rh_sent_txns')).toBe(false);
    expect(lines.some((line) => line.includes('without reset()'))).toBe(false);
  });

  // Some apps report the ID of the guest at every launch, and the one of the account a moment later.
  it('an earlier ID is the user it became', async () => {
    const before = launch();
    await before.identify('guest_1', undefined, { isGuest: true });
    await before.identify('user_42');
    clock += 86_400_000;
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('guest_1', undefined, { isGuest: true });
    expect(values.get('rh_user_id')).toBe('user_42');
    // Said about an ID they no longer have.
    expect(values.has('rh_guest')).toBe(false);
    await client.identify('user_42');
    expect(loginsOf(transport).map((r) => r.appUserId)).toEqual(['user_42', 'user_42']);
    expect(loginsOf(transport).some((r) => 'anonymousAppUserId' in r)).toBe(false);

    // Not any more once somebody signed out.
    await client.reset();
    await client.identify('user_9', undefined, { isGuest: false });
    await client.identify('guest_1');
    expect(values.get('rh_user_id')).toBe('guest_1');
    expect(loginsOf(transport).at(-1)).not.toHaveProperty('previousAppUserId');
  });

  it('reset() forgets who was there', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('abc', undefined, { isGuest: true });
    await client.identify('guest_1', undefined, { isGuest: true });
    await client.attributePurchase({ originalTransactionId: 'txn_1' });
    values.set('rh_paywall_cache', '{}');
    await client.reset();
    expect([...values.keys()].filter((key) => key !== 'rh_install_id')).toEqual(['rh_anon_id']);
    transport.requests.length = 0;
    await client.identify('user_42');
    await client.reset();
    await client.identify('user_43');
    const [first, second] = loginsOf(transport);
    expect(first).not.toHaveProperty('previousAppUserId');
    expect(second).not.toHaveProperty('previousAppUserId');
    expect(second.anonymousAppUserId).not.toBe(first.anonymousAppUserId);
  });
});

describe('guests who keep their ID', () => {
  it('a guest who became an account under the same ID', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('id_1', undefined, { isGuest: true });
    clock += 60_000;
    await client.identify('id_1');
    clock += 60_000;
    await client.identify('id_2');
    expect(loginsOf(transport).at(-1)).not.toHaveProperty('previousAppUserId');
  });

  // Firebase can link an account to a guest, and the app has nothing to report then.
  it.each(['flush', 'active', 'background'])('asks Firebase again: %s', async (signal) => {
    let answer: boolean | null = true;
    const client = launch(mockFetch(), { isGuestAccount: async () => answer });
    const look = async () => {
      if (signal !== 'flush') await client.appStateChanged(signal);
      await (signal === 'flush' ? client.flush() : client.setAttributes({}));
    };
    await client.identify('id_1');
    await look();
    expect(values.get('rh_guest')).toBe('found');
    answer = null; // nobody is signed in to it, which says nothing
    await look();
    expect(values.get('rh_guest')).toBe('found');
    answer = false;
    await look();
    expect(values.has('rh_guest')).toBe(false);
  });

  it('what the app says counts, and is not asked again', async () => {
    const asked: string[] = [];
    const client = launch(mockFetch(), { isGuestAccount: async (id) => asked.push(id) > 0 });
    await client.identify('id_1', undefined, { isGuest: false });
    await client.flush();
    expect(values.get('rh_guest')).toBe('no');
    await client.reset();
    await client.identify('id_2', undefined, { isGuest: true });
    await client.flush();
    expect(values.get('rh_guest')).toBe('yes');
    expect(asked).toEqual([]);
    // A field that is not there says nothing.
    await client.reset();
    await client.identify('id_3', undefined, { isGuest: undefined });
    expect(values.get('rh_guest')).toBe('found');
  });

  it.each<[string, Ask | undefined]>([
    ['is from before 0.13.0', undefined],
    ['fails', () => Promise.reject(new Error('no'))],
    ['throws', () => { throw new Error('no'); }],
    ['does not answer', () => new Promise(() => {})],
  ])('goes on when the native module %s', async (_, isGuestAccount) => {
    const transport = mockFetch();
    const module: AttestModule = { ...fakeAttest(), isSimulator: async () => true, isGuestAccount };
    const { client } = makeClient(transport, {}, storageOf(values), () => clock, {
      attestModule: module,
      nativeContextWaitMs: 5,
    });
    await client.identify('user_42');
    expect(loginsOf(transport)).toHaveLength(1);
    expect(values.has('rh_guest')).toBe(false);
  });
});

describe('an app that ends in between', () => {
  it('sends the login at the next launch', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.identify('guest_1', undefined, { isGuest: true });
    const anonymous = values.get('rh_anon_id');
    await client.track('before');
    // The batch with the event is under way when the app ends.
    transport.requests.length = 0;
    const found = endingAtTheFirstRequest(transport);
    await launch(transport).identify('user_42');
    expect(values.has('rh_logins')).toBe(false);

    const next = mockFetch();
    await launch(next, { storage: storageOf(found.values) }).flush();
    expect(pathsOf(next)).toEqual(['events', 'identify']);
    expect(next.requests[0].body.events).toMatchObject([{ name: 'before', appUserId: 'guest_1' }]);
    expect(loginsOf(next)[0]).toMatchObject({
      appUserId: 'user_42',
      previousAppUserId: 'guest_1',
      anonymousAppUserId: anonymous,
    });
    expect(found.values.has('rh_logins')).toBe(false);
  });

  it('re-attributes the purchases then', async () => {
    const transport = mockFetch();
    await launch(transport).attributePurchase({ originalTransactionId: 'txn_1' });
    const found = endingAtTheFirstRequest(transport);
    await launch(transport).identify('user_42');

    const next = mockFetch();
    await launch(next, { storage: storageOf(found.values) }).flush();
    expect(pathsOf(next)).toEqual(['identify', 'attribute']);
    expect(next.requests[1].body.appUserId).toBe('user_42');
  });

  /** What storage holds after every write of `work`. */
  async function momentsOf(work: (client: ReturnType<typeof launch>) => Promise<unknown>) {
    const moments: Map<string, string>[] = [];
    await work(launch(mockFetch(), { storage: storageOf(values, () => moments.push(new Map(values))) }));
    return moments;
  }

  it('is finished at the next launch, wherever the app ends', async () => {
    await launch().identify('guest_1', undefined, { isGuest: true });
    const anonymous = values.get('rh_anon_id');
    const moments = await momentsOf((client) => client.identify('user_42'));
    const started = moments.filter((moment) => moment.get('rh_logins')?.includes('user_42'));
    expect(started.length).toBeGreaterThan(3);
    for (const moment of started) {
      const next = mockFetch();
      await launch(next, { storage: storageOf(moment) }).flush();
      expect(moment.get('rh_user_id')).toBe('user_42');
      expect(moment.has('rh_guest')).toBe(false);
      expect(loginsOf(next)).toMatchObject([
        { appUserId: 'user_42', previousAppUserId: 'guest_1', anonymousAppUserId: anonymous },
      ]);
    }
  });

  it('is nobody else when the app ends while somebody signs out', async () => {
    const first = launch();
    await first.identify('user_1');
    await first.attributePurchase({ originalTransactionId: 'txn_1' });
    const anonymous = values.get('rh_anon_id');
    const moments = await momentsOf((client) => client.reset());
    expect(moments.length).toBeGreaterThan(4);
    for (const moment of moments) {
      const next = mockFetch();
      const client = launch(next, { storage: storageOf(moment) });
      await client.identify('user_9');
      await client.flush();
      expect(pathsOf(next)).toEqual(['identify']);
      expect(next.requests[0].body).not.toHaveProperty('previousAppUserId');
      expect(next.requests[0].body.anonymousAppUserId).not.toBe(anonymous);
    }
  });

  // The app can end after any write. Two people must never be taken for one then.
  it('leaves nothing behind that belongs to somebody else', async () => {
    const moments: Map<string, string>[] = [];
    const client = launch(mockFetch(), { storage: storageOf(values, () => moments.push(new Map(values))) });
    await client.identify('guest_1', undefined, { isGuest: true });
    const anonymous = values.get('rh_anon_id');
    moments.length = 0;
    await client.identify('user_42');
    const signedIn = moments.filter((moment) => moment.get('rh_user_id') === 'user_42');
    expect(signedIn.length).toBeGreaterThan(1);
    expect(signedIn[0].get('rh_logins')).toContain('user_42');
    expect(signedIn.some((moment) => moment.has('rh_guest'))).toBe(false);

    moments.length = 0;
    await client.reset();
    const gone = moments.filter((moment) => !moment.has('rh_user_id'));
    expect(gone.length).toBeGreaterThan(1);
    expect(gone.some((moment) => moment.get('rh_anon_id') === anonymous)).toBe(false);
  });

  it('keeps a login while storage cannot be read', async () => {
    const login = { appUserId: 'user_42', bundleId: 'com.example.app', platform: 'ios' };
    const phone = lockedStorage(
      { rh_user_id: 'user_42', rh_anon_id: '$anon_1', rh_logins: JSON.stringify([{ request: login }]) },
      'rh_logins'
    );
    const transport = mockFetch();
    const client = launch(transport, { storage: phone.storage });
    await client.flush();
    expect(transport.requests).toEqual([]);
    phone.locked = false;
    await client.flush();
    expect(loginsOf(transport)).toMatchObject([login]);
    await client.flush();
    expect(transport.requests).toHaveLength(1);
  });
});

describe('nothing gets there before the login', () => {
  it('waits in the queue without a network, and everything behind it', async () => {
    const transport = mockFetch(Array.from({ length: 10 }, () => 'network-error' as const));
    const client = launch(transport);
    await client.identify('user_42');
    expect(values.has('rh_logins')).toBe(false);
    await client.attributePurchase({ originalTransactionId: 'txn_1' });
    await client.setUserProperties({ plan: 'pro' });
    await client.track('tap');
    await client.flush();
    expect(new Set(pathsOf(transport))).toEqual(new Set(['identify']));
    expect(queued()).toEqual(['identify', 'attribute', 'properties', 'events']);

    transport.requests.length = 0;
    await client.flush();
    expect(pathsOf(transport)).toEqual(['identify', 'attribute', 'properties', 'events']);
    expect(queued()).toEqual([]);
  });

  it('does not get overtaken by a purchase from before it', async () => {
    await launch().identify('guest_1', undefined, { isGuest: true });
    const client = launch(mockFetch(Array.from({ length: 20 }, () => 'network-error' as const)));
    await client.attributePurchase({ originalTransactionId: 'txn_1' });
    await client.identify('user_42');
    const next = mockFetch();
    await launch(next).flush();
    expect(next.requests.map((r) => [r.url.split('/').at(-1), r.body.appUserId])).toEqual([
      ['attribute', 'guest_1'],
      ['identify', 'user_42'],
      ['attribute', 'user_42'],
    ]);
  });

  it('keeps its place in a full queue, and what the queue did not take comes after it', async () => {
    const waiting = Array.from({ length: 100 }, (_, i) => ({
      path: '/api/sdk/v1/properties',
      body: JSON.stringify({ appUserId: 'user_0', properties: { [`p${i}`]: 'x' } }),
    }));
    values.set('rh_queue', JSON.stringify(waiting));
    const client = launch(mockFetch(Array.from({ length: 20 }, () => 'network-error' as const)));
    await client.track('before');
    await client.identify('user_42');
    for (const plan of ['a', 'b', 'c']) await client.setUserProperties({ plan });
    expect(queued()).toHaveLength(100);
    expect(queued()).toContain('identify');

    const next = mockFetch();
    await launch(next).flush();
    await launch(next).flush();
    const batch = next.requests.find((r) => r.url.endsWith('/events'))?.body;
    expect(batch?.events).toMatchObject([{ name: 'before', appUserId: 'user_42' }]);
    expect(pathsOf(next).indexOf('identify')).toBeLessThan(pathsOf(next).indexOf('events'));
  });

  it.each(['loses', 'refuses'])('goes out once with storage that %s what it is given', async (how) => {
    const transport = mockFetch();
    const found = endingAtTheFirstRequest(transport);
    await launch(transport).identify('user_1');
    const write = async () => {
      if (how === 'refuses') throw new Error('full');
    };
    const stuck: StorageAdapter = { ...storageOf(found.values), setItem: write, removeItem: write };
    const next = mockFetch();
    const client = launch(next, { storage: stuck });
    await client.flush();
    await client.flush();
    expect(loginsOf(next).map((r) => r.appUserId)).toEqual(['user_1']);
  });

  it('is tried again when neither the server nor the queue took it', async () => {
    const transport = mockFetch(Array.from({ length: 6 }, () => 'network-error' as const));
    const full = { is: true };
    const inner = storageOf(values);
    const storage: StorageAdapter = {
      ...inner,
      setItem: async (key, value) => {
        if (full.is && key === 'rh_queue') throw new Error('full');
        await inner.setItem(key, value);
      },
    };
    const client = launch(transport, { storage });
    await client.identify('user_42');
    // The server would make a second user of this.
    await client.track('after');
    await client.flush();
    expect(new Set(pathsOf(transport))).toEqual(new Set(['identify']));
    expect(values.get('rh_logins')).toContain('user_42');
    full.is = false;
    transport.requests.length = 0;
    await client.flush();
    expect(pathsOf(transport)).toEqual(['identify', 'events']);
    expect(values.has('rh_logins')).toBe(false);
  });
});

describe('a user from before 0.13.0', () => {
  it('who is none is forgotten', async () => {
    values.set('rh_user_id', 'null').set('rh_anon_id', '$anon_1');
    const transport = mockFetch();
    const client = launch(transport);
    await client.flush();
    expect(values.has('rh_user_id')).toBe(false);
    await client.identify('user_42');
    expect(loginsOf(transport)[0]).not.toHaveProperty('previousAppUserId');
    expect(loginsOf(transport)[0].anonymousAppUserId).not.toBe('$anon_1');
  });

  it('whose ID a purchase library made up is a guest', async () => {
    values.set('rh_user_id', MADE_UP).set('rh_anon_id', '$anon_1');
    const transport = mockFetch();
    await launch(transport).identify('user_42');
    expect(loginsOf(transport)).toMatchObject([{ previousAppUserId: MADE_UP, previousReason: 'guest' }]);
  });
});

it('storage that takes nothing keeps two people apart until the app ends', async () => {
  const full: StorageAdapter = {
    getItem: async () => null,
    setItem: async () => Promise.reject(new Error('full')),
    removeItem: async () => {},
  };
  const transport = mockFetch();
  const client = launch(transport, { storage: full });
  await client.identify('guest_1', undefined, { isGuest: true });
  await client.identify('user_42');
  await client.reset();
  await client.identify('user_9');
  const [guest, account, other] = loginsOf(transport);
  expect(account).toMatchObject({ previousAppUserId: 'guest_1', anonymousAppUserId: guest.anonymousAppUserId });
  expect(other).not.toHaveProperty('previousAppUserId');
  expect(other.anonymousAppUserId).not.toBe(guest.anonymousAppUserId);
});

it('the open ping carries the anonymous ID once there is a user', async () => {
  const transport = mockFetch();
  const client = launch(transport);
  await client.sendDailyOpen();
  const anonymous = values.get('rh_anon_id');
  clock += 86_400_000;
  await client.identify('user_42');
  await client.sendDailyOpen();
  const opens = transport.requests.filter((r) => r.url.endsWith('/open')).map((r) => r.body);
  expect(opens).toHaveLength(2);
  expect(opens[0].appUserId).toBe(anonymous);
  expect(opens[0]).not.toHaveProperty('anonymousAppUserId');
  expect(opens[1]).toMatchObject({ appUserId: 'user_42', anonymousAppUserId: anonymous });
});
