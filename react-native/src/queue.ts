import { inTurn } from './automaticEvents';
import { readJson } from './storage';
import type { PendingRequest, StorageAdapter } from './types';

const KEY = 'rh_queue';
/** How many requests are kept. */
export const MAX_QUEUED = 100;

/** Event batches are what a full queue gives up first. */
export const EVENTS_PATH = '/api/sdk/v1/events';

const isEventBatch = (item: PendingRequest): boolean => item.path === EVENTS_PATH;

const sameRequest = (a: PendingRequest | undefined, b: PendingRequest): boolean =>
  a !== undefined && a.path === b.path && a.body === b.body;

/** Anything else in storage is damaged. At the head it would block the queue, or be sent without end. */
const isRequest = (item: unknown): item is PendingRequest => {
  const { path, body } = (item ?? {}) as Partial<PendingRequest>;
  return typeof path === 'string' && typeof body === 'string';
};

/**
 * FIFO queue of undelivered requests, persisted through the storage
 * adapter. Identify and attribute are idempotent, and the server stores the id
 * of an event once, so their replays are safe; feedback replayed after its
 * response was lost is stored twice, since it has no id.
 */
export class PersistentQueue {
  constructor(private readonly storage: StorageAdapter) {}

  /** Undefined when storage does not answer. Nothing is written then: it would replace what is there. */
  async load(): Promise<PendingRequest[] | undefined> {
    const stored = await readJson(this.storage, KEY);
    if (stored === undefined) return undefined;
    return Array.isArray(stored) ? stored.filter(isRequest) : [];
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

  /** The oldest request, once everything that was to change before this is written. */
  head(): Promise<PendingRequest | undefined> {
    return inTurn(async () => (await this.load())?.[0]);
  }

  /**
   * Appends `item`, keeping the queue to the cap. Event batches make the
   * room, oldest first; only when none is queued does the oldest request go.
   * A batch never makes room for itself: a full queue does not take it. So a
   * backlog of events can never cost a purchase's attribution, an identify,
   * or feedback its place. Returns whether `item` was written.
   */
  append(item: PendingRequest): Promise<boolean> {
    return inTurn(() => this.appendNow(item));
  }

  private async appendNow(item: PendingRequest): Promise<boolean> {
    const items = await this.load();
    if (!items || (items.length >= MAX_QUEUED && isEventBatch(item))) return false;
    items.push(item);
    while (items.length > MAX_QUEUED) {
      const victim = items.findIndex(isEventBatch);
      items.splice(victim === -1 ? 0 : victim, 1);
    }
    return this.save(items);
  }

  /**
   * Removes the head if it is still `item`. A flush only ever delivers the
   * head and nothing is put in front of it, so a different head means an
   * append over the cap evicted `item` while it was out for delivery. Returns
   * false when nobody can say that it is gone.
   */
  removeHead(item: PendingRequest): Promise<boolean> {
    return inTurn(() => this.removeHeadNow(item));
  }

  private async removeHeadNow(item: PendingRequest): Promise<boolean> {
    const items = await this.load();
    if (!items) return false;
    if (!sameRequest(items[0], item)) return true;
    items.shift();
    if (!(await this.save(items))) return false;
    // A store can swallow a write that failed. Taken for removed, the head
    // would be sent again, and again.
    const now = await this.load();
    return now !== undefined && now.length <= items.length;
  }

  /** Puts what `change` returns in the place of each request, and takes out those it returns null for. */
  rewrite(change: (item: PendingRequest) => PendingRequest | null): Promise<void> {
    return inTurn(async () => {
      const items = (await this.load()) ?? [];
      const next = items.flatMap((item) => change(item) ?? []);
      if (next.length < items.length || next.some((item, i) => item !== items[i])) await this.save(next);
    });
  }

  async clear(): Promise<void> {
    await this.save([]);
  }
}
