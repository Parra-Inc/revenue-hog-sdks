import type { AttestModule } from '../src/attestation';
import type { FetchLike, StorageAdapter } from '../src/types';
import type { MockFetch, Recorded } from './helpers';

/** What the native side keeps: one text with the keys, as the Keychain and the Keystore do. */
export interface KeyStore {
  /** '' when there is nothing. */
  text: string;
  /** As before the first unlock. */
  isLocked: boolean;
  /** A device that refuses to keep anything. */
  keepsNothing: boolean;
  module: AttestModule;
}

export function keyStore(more: Partial<AttestModule> = {}): KeyStore {
  let made = 0;
  const store: KeyStore = {
    text: '',
    isLocked: false,
    keepsNothing: false,
    module: {
      // No attestation, so that the tests see the requests of the messages alone.
      isSupported: async () => false,
      isSimulator: async () => true,
      generateKey: async () => 'unused',
      attestKey: async () => 'unused',
      requestIntegrityToken: async () => 'unused',
      messageKeys: async () => {
        if (store.isLocked) throw new Error('locked');
        return store.text;
      },
      keepMessageKeys: async (text) => {
        if (store.isLocked || store.keepsNothing) throw new Error('not kept');
        store.text = text;
      },
      newMessageKey: async () => String(++made).padStart(43, 'K'),
      ...more,
    },
  };
  return store;
}

/** The keys on the device by owner. */
export function ownersIn(store: KeyStore): Record<string, string[]> {
  const owners = JSON.parse(store.text || '[]') as { id: string; keys: { key: string }[] }[];
  return Object.fromEntries(owners.map(({ id, keys }) => [id, keys.map(({ key }) => key)]));
}

/** An answer that waits until it is let go. */
export function gate() {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

export const until = async (isSo: () => boolean): Promise<void> => {
  for (let tries = 0; !isSo(); tries++) {
    if (tries > 500) throw new Error('it never happened');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
};

export interface MessageServer extends MockFetch {
  isOffline: boolean;
  /** Threads that were deleted. */
  gone: Set<string>;
  /** What it says about the threads, and what it waits for before it does. */
  list: string | undefined;
  listGate: Promise<void> | undefined;
  onWrite: () => void;
  written: () => Recorded[];
  paths: () => string[];
}

/** Stores messages as the real one does: in the thread they name, or in a new one called `thread`. */
export function messageServer(thread = 't1'): MessageServer {
  let number = 0;
  const requests: Recorded[] = [];
  const fetch: FetchLike = async (url, init) => {
    const body = (init.body ? JSON.parse(init.body) : {}) as Record<string, unknown>;
    requests.push({ url, method: init.method, headers: init.headers, body });
    const seq = ++number;
    if (server.isOffline) throw new TypeError('Network request failed');
    const path = pathOf(url);
    if (path === '/api/sdk/v1/threads' && server.list !== undefined) {
      const { list } = server;
      await server.listGate;
      return { status: 200, text: async () => list };
    }
    if (path !== '/api/sdk/v1/messages') return { status: 200 };
    server.onWrite();
    const named = body.threadId as string | undefined;
    if (named && server.gone.has(named)) return { status: 410, text: async () => '{"error":"gone"}' };
    const message = {
      id: `m${seq}`,
      seq,
      author: 'customer',
      body: body.message,
      at: '2027-01-02T10:00:00.000Z',
      deleted: false,
      clientId: body.clientId,
    };
    const answer = JSON.stringify({ ok: true, threadId: named ?? thread, replies: true, message });
    return { status: 200, text: async () => answer };
  };
  const server: MessageServer = {
    fetch,
    requests,
    script: [],
    isOffline: false,
    gone: new Set(),
    list: undefined,
    listGate: undefined,
    onWrite: () => {},
    written: () => requests.filter(({ url }) => pathOf(url) === '/api/sdk/v1/messages'),
    paths: () => requests.map(({ url }) => pathOf(url)),
  };
  return server;
}

export const pathOf = (url: string): string => new URL(url).pathname;

/** Storage that can be made to refuse, as with a full disk. */
export function fullStorage(): { storage: StorageAdapter; isFull: boolean; values: Map<string, string> } {
  const values = new Map<string, string>();
  const disk = {
    isFull: false,
    values,
    storage: {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        if (disk.isFull) throw new Error('full');
        values.set(key, value);
      },
      removeItem: async (key: string) => {
        if (disk.isFull) throw new Error('full');
        values.delete(key);
      },
    },
  };
  return disk;
}

// What the server says, as text.

export const told = (seq: number, author: 'customer' | 'team', body: string, more: object = {}) => ({
  id: `m${seq}`,
  seq,
  author,
  body,
  at: `2027-01-02T09:0${seq}:00.000Z`,
  deleted: false,
  clientId: null,
  ...more,
});

export const thread = (id: string, rev: number, last: object, more: object = {}) => ({
  id,
  rev,
  seenSeq: 0,
  unread: 0,
  last,
  ...more,
});

export const list = (...threads: object[]): string =>
  JSON.stringify({ ok: true, on: true, replies: true, team: 'Acme', threads });

export const news = (rev: number, messages: object[], seenSeq = 0): string =>
  JSON.stringify({ ok: true, on: true, replies: true, rev, seenSeq, messages });

export const ok = (json: string) => ({ status: 200, json });
