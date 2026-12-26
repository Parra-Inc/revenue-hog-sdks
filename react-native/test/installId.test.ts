import { describe, expect, it } from 'vitest';
import { memoryStorage } from '../src/storage';
import type { AttributePayload, StorageAdapter } from '../src/types';
import { lockedStorage, makeClient, mockFetch, type MockFetch } from './helpers';

/**
 * The install ID leads from a purchase to the Apple Ads install it came from,
 * so every report about a user or a purchase has to name the same one as the
 * Apple Ads token.
 */
const bodies = (transport: MockFetch, path: string) =>
  transport.requests.filter((r) => r.url.endsWith(`/api/sdk/v1/${path}`)).map((r) => r.body);
const installs = (transport: MockFetch, path: string) => bodies(transport, path).map((body) => body.installId);

describe('the install ID', () => {
  it('is the one of the Apple Ads token in every report', async () => {
    const transport = mockFetch();
    const { client } = makeClient(transport);
    await client.sendAdServicesToken('tok');
    await client.sendDailyOpen();
    await client.identify('u1');
    await client.identify('u1');
    await client.setAttributes({ plan: 'pro' });
    await client.attributePurchase({ originalTransactionId: 'txn_1', productId: 'pro.monthly' });

    const [id] = installs(transport, 'adservices');
    expect(id).toMatch(/^[0-9A-F-]{36}$/);
    expect(installs(transport, 'open')).toEqual([id]);
    expect(installs(transport, 'identify')).toEqual([id, id, id]);
    expect(installs(transport, 'attribute')).toEqual([id]);
  });

  it('stays at a login and at reset()', async () => {
    const transport = mockFetch();
    const { client } = makeClient(transport);
    await client.attributePurchase({ originalTransactionId: 'txn_1' });
    await client.identify('u1');
    await client.reset();
    await client.identify('u2');
    await client.attributePurchase({ originalTransactionId: 'txn_2' });

    const sent = [...installs(transport, 'identify'), ...installs(transport, 'attribute')];
    expect(sent).toHaveLength(5); // txn_1 went to u1 with the login
    expect(new Set(sent)).toEqual(new Set([await client.installId()]));
  });

  it('is made once, also when everything asks at the first launch', async () => {
    const inner = memoryStorage();
    const storage: StorageAdapter = {
      ...inner,
      // What was there when it was asked arrives a little later, as from the native side.
      getItem: async (key) => {
        const value = await inner.getItem(key);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return value;
      },
    };
    const transport = mockFetch();
    const { client } = makeClient(transport, {}, storage);
    const [asked] = await Promise.all([
      client.installId(),
      client.installId(),
      client.paywall('pro', []),
      client.sendDailyOpen(),
      client.sendAdServicesToken('tok'),
    ]);

    expect(await storage.getItem('rh_install_id')).toBe(asked);
    for (const path of ['paywall', 'open', 'adservices']) expect(installs(transport, path)).toEqual([asked]);
  });

  it('is left out while storage does not answer for it', async () => {
    const phone = lockedStorage({ rh_install_id: 'INSTALL' }, 'rh_install_id');
    const transport = mockFetch();
    const { client } = makeClient(transport, {}, phone.storage);
    await client.sendDailyOpen();
    await client.identify('u1');
    await client.attributePurchase({ originalTransactionId: 'txn_1' });
    for (const path of ['open', 'identify', 'attribute']) {
      expect(bodies(transport, path)).toHaveLength(1);
      expect(bodies(transport, path)[0]).not.toHaveProperty('installId');
    }

    phone.locked = false;
    await client.attributePurchase({ originalTransactionId: 'txn_2' });
    expect(installs(transport, 'attribute')).toEqual([undefined, 'INSTALL']);
  });
});

describe('requests of an older version', () => {
  const stored = (path: string, body: object) => ({ path: `/api/sdk/v1/${path}`, body: JSON.stringify(body) });

  it('still go out, as they are', async () => {
    const storage = memoryStorage();
    const purchase = { appUserId: '$anon_x', bundleId: 'com.example.app', originalTransactionId: 'txn_1' };
    const login = { appUserId: 'u1', bundleId: 'com.example.app', platform: 'ios', anonymousAppUserId: '$anon_x' };
    await storage.setItem('rh_anon_id', '$anon_x');
    await storage.setItem('rh_user_id', 'u1');
    await storage.setItem('rh_queue', JSON.stringify([stored('attribute', purchase)]));
    await storage.setItem('rh_logins', JSON.stringify([{ request: login, guest: 'no' }]));
    const transport = mockFetch();
    await makeClient(transport, {}, storage).client.flush();

    expect(bodies(transport, 'attribute')).toEqual([purchase]);
    expect(bodies(transport, 'identify')).toEqual([login]);
    expect(await storage.getItem('rh_queue')).toBeNull();
  });

  it('keep the install of the purchase under a new owner', async () => {
    const storage = memoryStorage();
    const purchase: AttributePayload = {
      appUserId: '$anon_x',
      bundleId: 'com.example.app',
      originalTransactionId: 'txn_1',
      installId: 'INSTALL',
    };
    await storage.setItem('rh_user_id', 'u1');
    await storage.setItem('rh_sent_txns', JSON.stringify({ txn_1: 'u1' }));
    await storage.setItem('rh_queue', JSON.stringify([stored('attribute', purchase)]));
    const transport = mockFetch();
    await makeClient(transport, {}, storage).client.flush();

    expect(bodies(transport, 'attribute')).toEqual([{ ...purchase, appUserId: 'u1' }]);
  });
});
