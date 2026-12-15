import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryStorage } from '../src/storage';
import type { StorageAdapter } from '../src/types';

// An Android user whose subscription just had auto-renew turned off, so the
// launch check goes on to claim the cancellation.
vi.mock('../src/autoAttribution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/autoAttribution')>();
  return {
    ...actual,
    tryReadAndroidRenewals: async () => [
      { originalId: 'token_1', productId: 'pro_monthly', willAutoRenew: false },
    ],
  };
});

const { default: RevenueHog } = await import('../src/index');

describe('churn survey auto-trigger at configure', () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);

  afterEach(() => {
    process.off('unhandledRejection', onRejection);
    rejections.length = 0;
  });

  it('a failure while claiming the cancellation is not an unhandled rejection', async () => {
    process.on('unhandledRejection', onRejection);
    const base = memoryStorage();
    const storage: StorageAdapter = {
      getItem: (k) => base.getItem(k),
      removeItem: (k) => base.removeItem(k),
      setItem: async (k, v) => {
        if (k === 'rh_churn_handled') throw new Error('disk full');
        return base.setItem(k, v);
      },
    };
    expect(() =>
      RevenueHog.configure({
        baseUrl: 'https://example.test',
        bundleId: 'com.example.app',
        storage,
        logLevel: 'silent',
        enableInTests: true,
        fetch: async () => ({ status: 200 }),
        autoAttribution: false,
      })
    ).not.toThrow();
    // Let the launch work settle, then give Node a turn to report rejections.
    await new Promise((r) => setTimeout(r, 50));
    expect(rejections).toEqual([]);
  });
});
