import type { PendingRequest, StorageAdapter } from './types';

const KEY = 'rh_queue';
const MAX = 100;

/** Event batches are what a full queue gives up first. */
export const EVENTS_PATH = '/api/sdk/v1/events';

const isEventBatch = (item: PendingRequest): boolean => item.path === EVENTS_PATH;

const sameRequest = (a: PendingRequest | undefined, b: PendingRequest): boolean =>
  a !== undefined && a.path === b.path && a.body === b.body;

/**
 * FIFO queue of undelivered requests, persisted through the storage
 * adapter. Identify and attribute are idempotent, so their replays are
 * safe; an event batch or feedback replayed after its response was lost is
 * stored twice, since the server keeps no id for them.
 */
export class PersistentQueue {
  constructor(private readonly storage: StorageAdapter) {}

  async load(): Promise<PendingRequest[]> {
    try {
      const raw = await this.storage.getItem(KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as PendingRequest[]) : [];
    } catch {
      return [];
    }
  }

  /** Writes the queue. Returns whether the write landed. */
  async save(items: PendingRequest[]): Promise<boolean> {
    try {
      if (items.length === 0) await this.storage.removeItem(KEY);
      else await this.storage.setItem(KEY, JSON.stringify(items));
      return true;
    } catch {
      // storage failed: never crash the host
      return false;
    }
  }

  /**
   * Appends `item`, keeping the queue to the cap. Event batches make the
   * room, oldest first; only when none is queued does the oldest request go.
   * A batch never makes room for itself: a full queue drops it instead. So a
   * backlog of events can never cost a purchase's attribution, an identify,
   * or feedback its place. Returns whether `item` was written.
   */
  async append(item: PendingRequest): Promise<boolean> {
    const items = await this.load();
    if (items.length >= MAX && isEventBatch(item)) return false;
    items.push(item);
    while (items.length > MAX) {
      const victim = items.findIndex(isEventBatch);
      items.splice(victim === -1 ? 0 : victim, 1);
    }
    return this.save(items);
  }

  /**
   * Removes the head if it is still `item`. A flush only ever delivers the
   * head and nothing is put in front of it, so a different head means an
   * append over the cap evicted `item` while it was out for delivery. Returns
   * false only when the removal could not be written.
   */
  async removeHead(item: PendingRequest): Promise<boolean> {
    const items = await this.load();
    if (!sameRequest(items[0], item)) return true;
    items.shift();
    return this.save(items);
  }

  async clear(): Promise<void> {
    await this.save([]);
  }
}
