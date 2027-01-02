import type { AttestModule } from './attestation';
import { inTurn } from './automaticEvents';
import type { KeyOwner, OutgoingMessage } from './messageRules';
import { readJson } from './storage';
import type { StorageAdapter } from './types';

export const KEYS_KEY = 'rh_message_keys';
export const OUTBOX_KEY = 'rh_messages';

export interface SecretStorage extends StorageAdapter {
  /** 32 random bytes, which are 43 characters. */
  newKey(): Promise<string>;
}

/**
 * Where the keys to the messages live: the Keychain, and on Android a file that the
 * Keystore seals. Never in the app's `StorageAdapter`, which may be a plain file.
 * Undefined in a build without the native part or with an older one. There is one
 * value in it, whatever its name.
 */
export function secretStorage(native: AttestModule | undefined): SecretStorage | undefined {
  const { messageKeys, keepMessageKeys, newMessageKey } = native ?? {};
  if (!native || !messageKeys || !keepMessageKeys || !newMessageKey) return undefined;
  return {
    getItem: async () => (await messageKeys.call(native)) || null,
    setItem: (_key, value) => keepMessageKeys.call(native, value),
    removeItem: () => keepMessageKeys.call(native, ''),
    newKey: () => newMessageKey.call(native),
  };
}

const isOwner = (one: unknown): one is KeyOwner => {
  const { id, keys } = (one ?? {}) as Partial<KeyOwner>;
  return (
    typeof id === 'string' &&
    Array.isArray(keys) &&
    keys.every((key) => typeof key?.key === 'string' && typeof key.mark === 'string')
  );
};

/** The keys of everybody who wrote on this device. They stay at `reset()`, each under the ID of its owner. */
export class KeyRing {
  constructor(
    private readonly secrets: StorageAdapter,
    readonly newKey: () => Promise<string>
  ) {}

  /** Undefined when nobody can say now, as before the first unlock. */
  async owners(): Promise<KeyOwner[] | undefined> {
    const stored = await readJson(this.secrets, KEYS_KEY);
    if (stored === undefined) return undefined;
    return Array.isArray(stored) ? stored.filter(isOwner) : [];
  }

  /** Returns whether the keys are written down the way `change` left them. */
  change(change: (owners: KeyOwner[]) => KeyOwner[] | Promise<KeyOwner[]>): Promise<boolean> {
    return inTurn(async () => {
      const before = await this.owners();
      if (!before) return false;
      const after = await change(before);
      if (JSON.stringify(after) === JSON.stringify(before)) return true;
      await this.secrets.setItem(KEYS_KEY, JSON.stringify(after));
      return true;
    }).catch(() => false);
  }
}

const isOutgoing = (one: unknown): one is OutgoingMessage => {
  const { clientId, body, threadId, person, at, since, tries } = (one ?? {}) as Partial<OutgoingMessage>;
  return (
    [clientId, body, threadId, person].every((text) => typeof text === 'string') &&
    [at, since, tries].every((number) => typeof number === 'number')
  );
};

/**
 * Messages that the server does not have yet, apart from the request queue. That
 * one gives up what is old when it is full, and drops what the server refuses. A
 * text that somebody wrote has to stay, and they have to see that it did not
 * arrive.
 */
export class Outbox {
  constructor(private readonly storage: StorageAdapter) {}

  async load(): Promise<OutgoingMessage[]> {
    return (await this.read()) ?? [];
  }

  /** Undefined when storage does not answer. Writing would replace what is there. */
  private async read(): Promise<OutgoingMessage[] | undefined> {
    const stored = await readJson(this.storage, OUTBOX_KEY);
    if (stored === undefined) return undefined;
    return Array.isArray(stored) ? stored.filter(isOutgoing) : [];
  }

  /** Returns whether storage holds what `change` left. */
  change(change: (messages: OutgoingMessage[]) => OutgoingMessage[]): Promise<boolean> {
    return inTurn(async () => {
      const before = await this.read();
      if (!before) return false;
      const after = change(before);
      if (JSON.stringify(after) === JSON.stringify(before)) return true;
      if (after.length === 0) await this.storage.removeItem(OUTBOX_KEY);
      else await this.storage.setItem(OUTBOX_KEY, JSON.stringify(after));
      return true;
    }).catch(() => false);
  }
}
