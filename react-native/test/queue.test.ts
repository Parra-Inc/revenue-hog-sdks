import { describe, expect, it } from 'vitest';
import { EVENTS_PATH, PersistentQueue } from '../src/queue';
import { memoryStorage } from '../src/storage';

describe('PersistentQueue', () => {
  it('round-trips appended items in FIFO order', async () => {
    const queue = new PersistentQueue(memoryStorage());
    await queue.append({ path: '/a', body: '1' });
    await queue.append({ path: '/b', body: '2' });

    expect(await queue.load()).toEqual([
      { path: '/a', body: '1' },
      { path: '/b', body: '2' },
    ]);
  });

  it('persists through the shared storage adapter', async () => {
    const storage = memoryStorage();
    await new PersistentQueue(storage).append({ path: '/a', body: '1' });

    expect(await new PersistentQueue(storage).load()).toEqual([
      { path: '/a', body: '1' },
    ]);
  });

  it('caps at 100 items, dropping the oldest', async () => {
    const queue = new PersistentQueue(memoryStorage());
    for (let i = 0; i < 105; i++) {
      await queue.append({ path: `/${i}`, body: '' });
    }
    const items = (await queue.load())!;
    expect(items).toHaveLength(100);
    expect(items[0]?.path).toBe('/5');
    expect(items[99]?.path).toBe('/104');
  });

  it('evicts event batches before any other request when full', async () => {
    const queue = new PersistentQueue(memoryStorage());
    await queue.append({ path: '/api/sdk/v1/attribute', body: 'purchase' });
    for (let i = 0; i < 99; i++) {
      await queue.append({ path: EVENTS_PATH, body: `batch ${i}` });
    }
    expect(await queue.append({ path: '/api/sdk/v1/identify', body: 'login' })).toBe(true);

    const items = (await queue.load())!;
    expect(items).toHaveLength(100);
    expect(items[0]).toEqual({ path: '/api/sdk/v1/attribute', body: 'purchase' });
    expect(items[1]?.body).toBe('batch 1');
    expect(items[99]).toEqual({ path: '/api/sdk/v1/identify', body: 'login' });
  });

  it('drops a new event batch rather than make room for it', async () => {
    const queue = new PersistentQueue(memoryStorage());
    for (let i = 0; i < 100; i++) await queue.append({ path: `/${i}`, body: '' });
    expect(await queue.append({ path: EVENTS_PATH, body: 'late' })).toBe(false);
    const items = (await queue.load())!;
    expect(items[0]?.path).toBe('/0');
    expect(items.some((i) => i.path === EVENTS_PATH)).toBe(false);
  });

  it('removeHead removes only a head that is still the delivered item', async () => {
    const queue = new PersistentQueue(memoryStorage());
    await queue.append({ path: '/a', body: '1' });
    await queue.append({ path: '/a', body: '1' });
    expect(await queue.removeHead({ path: '/a', body: '1' })).toBe(true);
    expect(await queue.load()).toEqual([{ path: '/a', body: '1' }]);
    expect(await queue.removeHead({ path: '/b', body: '2' })).toBe(true);
    expect(await queue.load()).toHaveLength(1);
  });

  it('reports a write that did not land', async () => {
    const storage = memoryStorage();
    storage.setItem = async () => {
      throw new Error('disk full');
    };
    expect(await new PersistentQueue(storage).append({ path: '/a', body: '1' })).toBe(false);
  });

  it('is not replaced by a shorter one when it cannot be read', async () => {
    const storage = memoryStorage();
    const [first, second] = [
      { path: '/a', body: '1' },
      { path: '/b', body: '2' },
    ] as const;
    await new PersistentQueue(storage).append(first);
    const queue = new PersistentQueue({
      ...storage,
      getItem: () => Promise.reject(new Error('locked')),
    });
    expect(await queue.load()).toBeUndefined();
    expect(await queue.append(second)).toBe(false);
    expect(await queue.removeHead(first)).toBe(false);
    await queue.rewrite(() => null);
    expect(await new PersistentQueue(storage).load()).toEqual([first]);
  });

  it('removeHead does not take a removal for done that it cannot check', async () => {
    const storage = memoryStorage();
    const item = { path: '/a', body: '1' };
    await new PersistentQueue(storage).append(item);
    let reads = 0;
    const flaky = {
      ...storage,
      getItem: async (key: string) => {
        if (++reads > 1) throw new Error('locked');
        return storage.getItem(key);
      },
    };
    expect(await new PersistentQueue(flaky).removeHead(item)).toBe(false);
  });

  it('returns [] for corrupt stored JSON', async () => {
    const storage = memoryStorage();
    await storage.setItem('rh_queue', 'not json');
    expect(await new PersistentQueue(storage).load()).toEqual([]);
  });

  it('leaves out stored entries that are no requests', async () => {
    const storage = memoryStorage();
    const good = { path: '/a', body: '1' };
    const damaged = [null, 7, 'text', {}, { path: '/b' }, { path: '/b', body: { not: 'text' } }];
    await storage.setItem('rh_queue', JSON.stringify([...damaged, good]));
    expect(await new PersistentQueue(storage).load()).toEqual([good]);
  });

  it('removeHead notices a store that swallows the write', async () => {
    const storage = memoryStorage();
    const item = { path: '/a', body: '1' };
    await new PersistentQueue(storage).append(item);
    const stuck = { ...storage, setItem: async () => {}, removeItem: async () => {} };
    expect(await new PersistentQueue(stuck).removeHead(item)).toBe(false);
  });

  it('removeHead takes one of two equal requests', async () => {
    const queue = new PersistentQueue(memoryStorage());
    const item = { path: '/a', body: '1' };
    await queue.append(item);
    await queue.append(item);
    expect(await queue.removeHead(item)).toBe(true);
    expect(await queue.load()).toEqual([item]);
  });

  it('removeHead is not confused by a request that is queued meanwhile', async () => {
    const storage = memoryStorage();
    const queue = new PersistentQueue(storage);
    const [first, second, late] = [
      { path: '/a', body: '1' },
      { path: '/a', body: '2' },
      { path: '/a', body: '3' },
    ] as const;
    await queue.append(first);
    await queue.append(second);
    let added: Promise<boolean> | undefined;
    const busy = {
      ...storage,
      setItem: async (key: string, value: string) => {
        await storage.setItem(key, value);
        added = queue.append(late);
      },
    };
    expect(await new PersistentQueue(busy).removeHead(first)).toBe(true);
    expect(await added).toBe(true);
    expect(await queue.load()).toEqual([second, late]);
  });

  it('clear() empties the queue', async () => {
    const queue = new PersistentQueue(memoryStorage());
    await queue.append({ path: '/a', body: '1' });
    await queue.clear();
    expect(await queue.load()).toEqual([]);
  });

  it('names the oldest request once what was to change before is written', async () => {
    const queue = new PersistentQueue(memoryStorage());
    await queue.append({ path: '/a', body: '1' });
    expect(await queue.head()).toEqual({ path: '/a', body: '1' });
    void queue.rewrite((item) => ({ ...item, body: '2' }));
    expect(await queue.head()).toEqual({ path: '/a', body: '2' });
    void queue.rewrite(() => null);
    expect(await queue.head()).toBeUndefined();
  });

  it('keeps what two clients add at the same moment', async () => {
    const storage = memoryStorage();
    const [one, other] = [new PersistentQueue(storage), new PersistentQueue(storage)];
    await Promise.all([one.append({ path: '/a', body: '1' }), other.append({ path: '/a', body: '2' })]);
    expect(await one.load()).toHaveLength(2);
  });
});
