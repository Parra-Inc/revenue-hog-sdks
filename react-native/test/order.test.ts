import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StorageAdapter } from '../src/types';
import { makeClient, mockFetch, type MockFetch, type Recorded } from './helpers';

// Requests are written down before they go out, and go out in the order of the
// calls. So nothing gets lost with an app that ends, and nothing old replaces
// anything new.

let values = new Map<string, string>();

beforeEach(() => {
  values = new Map();
});

/** `isFull` storage takes everything but the queue. `wrote` hears of every write once it is there. */
function storageOf(stored: Map<string, string>, { isFull = false, wrote = () => {} } = {}): StorageAdapter {
  return {
    getItem: async (key) => stored.get(key) ?? null,
    setItem: async (key, value) => {
      if (isFull && key === 'rh_queue') throw new Error('full');
      stored.set(key, value);
      wrote();
    },
    removeItem: async (key) => {
      stored.delete(key);
      wrote();
    },
  };
}

const launch = (transport: MockFetch, storage = storageOf(values)) =>
  makeClient(transport, {}, storage, undefined, { attestModule: null }).client;

/** What the next launch reports after the app ended with this in storage. */
async function nextLaunch(ended: Map<string, string>): Promise<Recorded[]> {
  const transport = mockFetch();
  await launch(transport, storageOf(ended)).flush();
  return transport.requests;
}

const pathOf = (request: Recorded) => request.url.split('/').at(-1);
/** The property that most tests here set. */
const planOf = (body: unknown) => (body as { properties?: { plan?: unknown } }).properties?.plan;
const plansOf = (transport: MockFetch, from = 0) => transport.requests.slice(from).map((r) => planOf(r.body));
const queued = () =>
  (JSON.parse(values.get('rh_queue') ?? '[]') as { body: string }[]).map((item) => planOf(JSON.parse(item.body)));

describe('an app that ends', () => {
  const purchase = { originalTransactionId: '1000', productId: 'pro', jws: 'signed' };

  it('keeps a purchase while it is reported', async () => {
    const transport = mockFetch();
    const { fetch } = transport;
    let ended: Map<string, string> | undefined;
    transport.fetch = (url, init) => {
      ended ??= new Map(values);
      return fetch(url, init);
    };
    await launch(transport).attributePurchase(purchase);

    const sent = await nextLaunch(ended as Map<string, string>);
    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) {
      expect(pathOf(request)).toBe('attribute');
      expect(request.body).toMatchObject(purchase);
    }
    expect(transport.requests).toHaveLength(1);
    expect([...values.keys()]).not.toContain('rh_purchases');
    expect(queued()).toEqual([]);
  });

  it('keeps a purchase that waits for its turn', async () => {
    const client = launch(mockFetch(['hang']));
    void client.sendDailyOpen();
    void client.attributePurchase(purchase);
    await vi.waitFor(() => expect(values.has('rh_purchases')).toBe(true));

    const sent = await nextLaunch(new Map(values));
    expect(sent.map(pathOf)).toEqual(['attribute']);
    expect(sent[0]?.body).toMatchObject(purchase);
  });

  // An app that says at every launch who is there and what they have.
  it('reports a purchase from this launch after the login before it', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    void client.flush();
    void client.identify('user_42');
    await client.attributePurchase(purchase);
    expect(transport.requests.map((r) => [pathOf(r), r.body.appUserId])).toEqual([
      ['identify', 'user_42'],
      ['attribute', 'user_42'],
    ]);
    expect(values.has('rh_purchases')).toBe(false);
  });

  it('gives nobody else a purchase that waited', async () => {
    void launch(mockFetch(['hang'])).sendDailyOpen();
    const client = launch(mockFetch(['hang']));
    void client.sendDailyOpen();
    void client.attributePurchase(purchase);
    await vi.waitFor(() => expect(values.has('rh_purchases')).toBe(true));
    await launch(mockFetch()).reset();
    expect(await nextLaunch(new Map(values))).toEqual([]);
  });

  it('reports a purchase again that neither the server nor storage took', async () => {
    const transport = mockFetch(['network-error', 'network-error', 'network-error']);
    const client = launch(transport, storageOf(values, { isFull: true }));
    await client.attributePurchase(purchase);
    expect(transport.requests).toHaveLength(3);
    await client.attributePurchase(purchase);
    expect(transport.requests).toHaveLength(4);
    // Now the server has it.
    await client.attributePurchase(purchase);
    expect(transport.requests).toHaveLength(4);
  });

  it('keeps a purchase wherever it ends', async () => {
    await launch(mockFetch()).identify('guest_1', undefined, { isGuest: true });
    const transport = mockFetch();
    const moments: { ended: Map<string, string>; answered: number }[] = [];
    const wrote = () => void moments.push({ ended: new Map(values), answered: transport.requests.length });
    const client = launch(transport, storageOf(values, { wrote }));
    await client.attributePurchase(purchase);
    await client.identify('user_42');
    expect(moments.length).toBeGreaterThan(5);
    for (const { ended, answered } of moments) {
      let buyer: unknown;
      // What the server does with them.
      for (const { url, body } of [...transport.requests.slice(0, answered), ...(await nextLaunch(ended))]) {
        if (url.endsWith('/attribute') || (buyer && body.previousAppUserId === buyer)) buyer = body.appUserId;
      }
      expect(buyer).toBe(ended.get('rh_user_id'));
    }
  });
});

// The second account on a device gets what was bought on it, and the server does not know why.
it('hands on every purchase with a login although the app ends meanwhile', async () => {
  const first = launch(mockFetch());
  await first.identify('user_1');
  await first.attributePurchase({ originalTransactionId: '1' });
  await first.attributePurchase({ originalTransactionId: '2' });
  const transport = mockFetch();
  const { fetch } = transport;
  const moments: Map<string, string>[] = [];
  transport.fetch = (url, init) => {
    moments.push(new Map(values));
    return fetch(url, init);
  };
  await launch(transport).identify('user_2');
  expect(transport.requests.map(pathOf)).toEqual(['identify', 'attribute', 'attribute']);
  for (const [answered, ended] of moments.entries()) {
    const sent = [...transport.requests.slice(0, answered), ...(await nextLaunch(ended))];
    const owners = sent.filter((r) => pathOf(r) === 'attribute').map((r) => [r.body.originalTransactionId, r.body.appUserId]);
    expect(new Map(owners as [string, string][])).toEqual(new Map([['1', 'user_2'], ['2', 'user_2']]));
  }
});

describe('the order', () => {
  it('never lets an older property replace a newer one', async () => {
    const transport = mockFetch(['network-error', 'network-error', 'network-error']);
    const client = launch(transport);
    await client.setUserProperties({ plan: 'free' });
    expect(queued()).toEqual(['free']);
    await client.setUserProperties({ plan: 'pro' });
    expect(plansOf(transport)).toEqual(['free', 'free', 'free', 'free', 'pro']);
    expect(queued()).toEqual([]);
  });

  // What is new gets there all the same, and once more after the older one,
  // which may set the same property.
  it('holds up nothing new behind a request the server fails on', async () => {
    let isRepaired = false;
    const transport = mockFetch();
    const { fetch } = transport;
    transport.fetch = async (url, init) => {
      const answer = await fetch(url, init);
      return !isRepaired && planOf(JSON.parse(init.body ?? '{}')) === 'broken' ? { status: 500 } : answer;
    };
    const client = launch(transport);
    await client.setUserProperties({ plan: 'broken' });
    await client.setUserProperties({ plan: 'pro' });
    expect(plansOf(transport).at(-1)).toBe('pro');
    expect(queued()).toEqual(['broken', 'pro']);

    isRepaired = true;
    const before = transport.requests.length;
    await client.flush();
    expect(plansOf(transport, before)).toEqual(['broken', 'pro']);
    expect(queued()).toEqual([]);
  });

  it('forgets no login of thirty people in a row, without a network and without room in the queue', async () => {
    const client = launch(
      mockFetch(Array.from({ length: 400 }, () => 'network-error' as const)),
      storageOf(values, { isFull: true })
    );
    const people = Array.from({ length: 30 }, (_, i) => `user_${i}`);
    for (const id of people) {
      await client.identify(id, undefined, { isGuest: false });
      await client.reset();
    }
    const sent = (await nextLaunch(new Map(values))).filter((r) => pathOf(r) === 'identify');
    expect(sent.map((r) => r.body.appUserId)).toEqual(people);
  });
});
