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
    const items = await queue.load();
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

    const items = await queue.load();
    expect(items).toHaveLength(100);
    expect(items[0]).toEqual({ path: '/api/sdk/v1/attribute', body: 'purchase' });
    expect(items[1]?.body).toBe('batch 1');
    expect(items[99]).toEqual({ path: '/api/sdk/v1/identify', body: 'login' });
  });

  it('drops a new event batch rather than make room for it', async () => {
    const queue = new PersistentQueue(memoryStorage());
    for (let i = 0; i < 100; i++) await queue.append({ path: `/${i}`, body: '' });
    expect(await queue.append({ path: EVENTS_PATH, body: 'late' })).toBe(false);
    const items = await queue.load();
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

  it('returns [] for corrupt stored JSON', async () => {
    const storage = memoryStorage();
    await storage.setItem('rh_queue', 'not json');
    expect(await new PersistentQueue(storage).load()).toEqual([]);
  });

  it('clear() empties the queue', async () => {
    const queue = new PersistentQueue(memoryStorage());
    await queue.append({ path: '/a', body: '1' });
    await queue.clear();
    expect(await queue.load()).toEqual([]);
  });
});
