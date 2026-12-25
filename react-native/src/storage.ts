import type { StorageAdapter } from './types';

/** How many bytes `value` takes as JSON. Counted without TextEncoder, which not every React Native has. */
export function byteLength(value: unknown): number {
  try {
    return encodeURIComponent(JSON.stringify(value)).replace(/%[0-9A-F]{2}/g, 'x').length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Fallback when async-storage isn't installed. Lives for the JS session. */
export function memoryStorage(): StorageAdapter {
  const values = new Map<string, string>();
  return {
    async getItem(key) {
      return values.has(key) ? (values.get(key) as string) : null;
    },
    async setItem(key, value) {
      values.set(key, value);
    },
    async removeItem(key) {
      values.delete(key);
    },
  };
}

/**
 * Storage for what says who uses the app. A value that it refuses (a full disk,
 * or the 6 MB that AsyncStorage takes on Android) counts all the same until the
 * app ends, as it does in the native SDKs.
 */
export class IdentityStorage implements StorageAdapter {
  private readonly refused = new Map<string, string | null>();

  constructor(private readonly storage: StorageAdapter) {}

  async getItem(key: string): Promise<string | null> {
    const value = this.refused.get(key);
    return value === undefined ? this.storage.getItem(key) : value;
  }

  setItem(key: string, value: string): Promise<void> {
    return this.write(key, value);
  }

  removeItem(key: string): Promise<void> {
    return this.write(key, null);
  }

  /** Whether the value is gone when the app ends. */
  isRefused(key: string): boolean {
    return this.refused.has(key);
  }

  /** Storage may take now what it refused before. */
  async tryAgain(): Promise<void> {
    for (const [key, value] of [...this.refused]) await this.write(key, value);
  }

  private async write(key: string, value: string | null): Promise<void> {
    // It counts from now on, also while it is on its way.
    this.refused.set(key, value);
    try {
      if (value === null) await this.storage.removeItem(key);
      else await this.storage.setItem(key, value);
    } catch {
      return;
    }
    if (this.refused.get(key) === value) this.refused.delete(key);
  }
}

/**
 * The JSON under `key`: null when there is none or it is damaged, and undefined
 * when storage does not answer, as a secure store while the phone is locked.
 * What is there must not be written over then.
 */
export async function readJson(storage: StorageAdapter, key: string): Promise<unknown> {
  let stored: string | null;
  try {
    stored = await storage.getItem(key);
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(stored ?? 'null') as unknown;
  } catch {
    return null;
  }
}

/**
 * Lazily picks up `@react-native-async-storage/async-storage` when the host
 * app has it installed. Literal require inside try/catch → Metro treats it
 * as an optional dependency and never fails the bundle.
 */
export function detectAsyncStorage(): StorageAdapter | undefined {
  try {
    const mod = require('@react-native-async-storage/async-storage') as {
      default?: StorageAdapter;
    } & StorageAdapter;
    const impl = mod?.default ?? mod;
    if (impl && typeof impl.getItem === 'function') return impl;
  } catch {
    // not installed — fine
  }
  return undefined;
}
