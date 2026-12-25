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
