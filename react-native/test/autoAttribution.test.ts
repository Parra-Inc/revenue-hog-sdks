import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hookExpoIap,
  hookReactNativeIap,
  jwsFromPurchase,
  renewalsFromPurchases,
  transactionIdFromPurchase,
  tryHookPurchases,
  tryReadAndroidRenewals,
  usesExpoIapOnAndroid,
} from '../src/autoAttribution';
import type { HogClient } from '../src/client';
import { Logger } from '../src/logger';
import { installModules } from './modules';
import {
  deviceEvents,
  expoIap,
  reactNativeIap12,
  reactNativeIap14,
  reactNativeIap15,
  reactNativeIap17,
} from './storeLibraries';

const JWS = 'eyJhbGciOiJFUzI1NiJ9.eyJidW5kbGVJZCI6ImNvbS5leGFtcGxlLmFwcCJ9.c2ln';

describe('jwsFromPurchase', () => {
  it('reads jwsRepresentationIos (react-native-iap ≥ 13)', () => {
    expect(jwsFromPurchase({ jwsRepresentationIos: JWS })).toBe(JWS);
  });

  it('falls back through the field-name variants in order', () => {
    expect(jwsFromPurchase({ jwsRepresentationIOS: JWS })).toBe(JWS);
    expect(jwsFromPurchase({ verificationResultIOS: JWS })).toBe(JWS);
    expect(
      jwsFromPurchase({ jwsRepresentationIos: JWS, verificationResultIOS: 'a.b.c' })
    ).toBe(JWS);
  });

  it('ignores values that do not look like a JWS', () => {
    expect(jwsFromPurchase({ jwsRepresentationIos: 'not-a-jws' })).toBeUndefined();
    expect(jwsFromPurchase({ verificationResultIOS: 'base64receipt==' })).toBeUndefined();
  });

  it('is undefined for Android purchases and empty objects', () => {
    expect(jwsFromPurchase({})).toBeUndefined();
    expect(jwsFromPurchase(undefined)).toBeUndefined();
  });
});

describe('transactionIdFromPurchase', () => {
  it('uses the Play purchase token on Android, not the per-renewal order id', () => {
    expect(
      transactionIdFromPurchase({ transactionId: 'GPA.1234-5678-9012-34567', purchaseToken: 'tok_play' })
    ).toBe('tok_play');
    expect(transactionIdFromPurchase({ transactionId: 'GPA.1', purchaseTokenAndroid: 'tok_old' })).toBe('tok_old');
  });

  it('keeps the original transaction id on iOS', () => {
    expect(
      transactionIdFromPurchase({ transactionId: '2000000999', originalTransactionIdentifierIOS: '2000000001' })
    ).toBe('2000000001');
    expect(transactionIdFromPurchase({ transactionId: '2000000999' })).toBe('2000000999');
    expect(transactionIdFromPurchase(undefined)).toBeUndefined();
  });
});

describe('react-native-iap 14/15 purchase shapes', () => {
  // v15 iOS: unified id + platform, JWS in purchaseToken, null for absent fields.
  const v15Ios = {
    id: '2000000999',
    transactionId: '2000000999',
    originalTransactionIdentifierIOS: '2000000001',
    productId: 'pro.monthly',
    platform: 'ios',
    purchaseToken: JWS,
    jwsRepresentationIos: null,
  };
  // v15 Android: unified id is the order id, purchaseToken is the Play token.
  const v15Android = {
    id: 'GPA.1234-5678',
    transactionId: 'GPA.1234-5678',
    productId: 'pro.monthly',
    platform: 'android',
    purchaseToken: 'opaque.AO-J1Oxyz',
    autoRenewingAndroid: true,
    originalTransactionIdentifierIOS: null,
  };
  // v14 iOS without originalTransactionIdentifierIOS: id only.
  const v14Ios = { id: '2000000777', productId: 'pro.yearly', platform: 'ios', purchaseToken: JWS };

  it('reads the JWS from purchaseToken on iOS', () => {
    expect(jwsFromPurchase(v15Ios)).toBe(JWS);
    expect(jwsFromPurchase(v14Ios)).toBe(JWS);
  });

  it('never uses the iOS JWS as the transaction id', () => {
    expect(transactionIdFromPurchase(v15Ios)).toBe('2000000001');
    expect(transactionIdFromPurchase(v14Ios)).toBe('2000000777');
  });

  it('keeps the Play token as the Android id and never treats it as a JWS', () => {
    expect(transactionIdFromPurchase(v15Android)).toBe('opaque.AO-J1Oxyz');
    expect(jwsFromPurchase(v15Android)).toBeUndefined();
    expect(jwsFromPurchase({ platform: 'android', purchaseToken: JWS })).toBeUndefined();
  });

  it('uses Platform.OS when the purchase carries no platform', () => {
    expect(jwsFromPurchase({ id: '1', purchaseToken: JWS }, 'ios')).toBe(JWS);
    expect(transactionIdFromPurchase({ id: '1', purchaseToken: JWS }, 'ios')).toBe('1');
    expect(transactionIdFromPurchase({ id: 'GPA.1', purchaseToken: 'tok' }, 'android')).toBe('tok');
  });

  it('prefers jwsRepresentationIos over purchaseToken', () => {
    const other = 'eyJvdGhlciI6MX0.eyJ4IjoxfQ.c2ln';
    expect(jwsFromPurchase({ platform: 'ios', jwsRepresentationIos: other, purchaseToken: JWS })).toBe(other);
  });

  it('ignores a non-JWS iOS purchaseToken', () => {
    expect(jwsFromPurchase({ platform: 'ios', purchaseToken: 'a.b.c' })).toBeUndefined();
  });
});

// expo-iap 4.4.0, as its types and its native code describe a purchase.
const EXPO_IOS = {
  id: '2000000999',
  transactionId: '2000000999',
  originalTransactionIdentifierIOS: '2000000001',
  productId: 'pro.monthly',
  platform: 'ios',
  store: 'apple',
  purchaseState: 'purchased',
  isAutoRenewing: true,
  quantity: 1,
  transactionDate: 1766577600000,
  purchaseToken: JWS,
};
const EXPO_ANDROID = {
  id: 'GPA.1234-5678',
  transactionId: 'GPA.1234-5678',
  productId: 'pro.monthly',
  platform: 'android',
  store: 'google',
  purchaseState: 'purchased',
  isAutoRenewing: true,
  autoRenewingAndroid: true,
  quantity: 1,
  transactionDate: 1766577600000,
  purchaseToken: 'opaque.AO-J1Oxyz',
  dataAndroid: '{"productId":"pro.monthly","purchaseToken":"opaque.AO-J1Oxyz","autoRenewing":true}',
};

function client() {
  const attributePurchase = vi.fn(async () => undefined);
  return { attributePurchase };
}

describe('attributing react-native-iap purchases', () => {
  const PURCHASE = {
    transactionId: '2000000999',
    originalTransactionIdentifierIOS: '2000000001',
    productId: 'pro.monthly',
  };
  const ATTRIBUTED = {
    originalTransactionId: '2000000001',
    productId: 'pro.monthly',
    jws: undefined,
  };

  it('12 and 13 on iOS: an unfinished purchase waits for the app, then both hear it', () => {
    const events = deviceEvents();
    const iap = reactNativeIap12(events, [PURCHASE]);
    const c = client();
    const hook = hookReactNativeIap(iap.module, c, 'ios', events)!;
    hook.renew();
    expect(iap.native).toEqual([]);
    const app = vi.fn();
    iap.module.purchaseUpdatedListener(app);
    expect(app.mock.calls).toEqual([[PURCHASE]]);
    expect(c.attributePurchase.mock.calls).toEqual([[ATTRIBUTED]]);
    hook.stop();
    events.emit('purchase-updated', PURCHASE);
    expect(app).toHaveBeenCalledTimes(2);
    expect(c.attributePurchase).toHaveBeenCalledTimes(1);
  });

  it('12 and 13 on iOS: reads a StoreKit 2 transaction as the library sends it', () => {
    const events = deviceEvents();
    const c = client();
    hookReactNativeIap(reactNativeIap12(events).module, c, 'ios', events);
    const sent = { id: 2000000999, originalID: 2000000001, productID: 'pro.monthly', purchaseDate: 1 };
    events.emit('purchase-updated', { ...sent, verificationResult: JWS }); // 12
    events.emit('purchase-updated', { ...sent, verificationResult: '', jwsRepresentationIos: JWS }); // 13
    events.emit('purchase-updated', { id: 7, productID: 'coins' });
    events.emit('purchase-updated', { productID: 'coins' });
    for (const odd of [undefined, null, 'purchase', {}]) events.emit('purchase-updated', odd);
    expect(c.attributePurchase.mock.calls).toEqual([
      [{ ...ATTRIBUTED, jws: JWS }],
      [{ ...ATTRIBUTED, jws: JWS }],
      [{ originalTransactionId: '7', productId: 'coins', jws: undefined }],
    ]);
  });

  it("12 and 13 on iOS: does nothing without React Native's events", () => {
    const iap = reactNativeIap12(deviceEvents());
    expect(hookReactNativeIap(iap.module, client(), 'ios', undefined)).toBeUndefined();
    expect(iap.native).toEqual([]);
  });

  it("14.0 to 14.7.15 on iOS: stops without taking the app's listeners away", () => {
    const iap = reactNativeIap14();
    const c = client();
    const app = vi.fn();
    iap.module.purchaseUpdatedListener(app);
    const hook = hookReactNativeIap(iap.module, c, 'ios')!;
    hook.renew(); // would attach a second native listener here
    iap.buy(PURCHASE);
    hook.stop();
    iap.buy(PURCHASE);
    expect(c.attributePurchase.mock.calls).toEqual([[ATTRIBUTED]]);
    expect(app).toHaveBeenCalledTimes(2);
  });

  it.each(['ios', 'android'])('14.7.16 and later on %s: comes back after endConnection()', async (os) => {
    const iap = reactNativeIap15();
    const c = client();
    const hook = hookReactNativeIap(iap.module, c, os)!;
    hook.renew();
    expect(iap.count('updated')).toBe(1);
    await iap.module.endConnection();
    iap.buy(PURCHASE);
    expect(c.attributePurchase).not.toHaveBeenCalled();
    hook.renew();
    iap.buy(PURCHASE);
    expect(c.attributePurchase).toHaveBeenCalledTimes(1);
    hook.stop();
    hook.renew();
    expect(iap.count('updated')).toBe(0);
  });

  it('16.5 and later on iOS: what the library kept for the app stays there', () => {
    const iap = reactNativeIap17();
    const c = client();
    const hook = hookReactNativeIap(iap.module, c, 'ios')!;
    iap.buy(PURCHASE);
    hook.renew();
    const app = vi.fn();
    iap.module.purchaseUpdatedListener(app);
    expect(app.mock.calls).toEqual([[PURCHASE]]);
    expect(c.attributePurchase.mock.calls).toEqual([[ATTRIBUTED]]);
    hook.stop();
    iap.buy(PURCHASE);
    expect(app).toHaveBeenCalledTimes(2);
    expect(c.attributePurchase).toHaveBeenCalledTimes(1);
  });

  it('Android: a listener like any other, and no option that 12 and 13 take for a function', () => {
    const events = deviceEvents();
    const iap = reactNativeIap12(events);
    const listen = vi.spyOn(iap.module, 'purchaseUpdatedListener');
    const c = client();
    hookReactNativeIap(iap.module, c, 'android', events);
    expect(iap.native).toEqual(['purchase-updated']);
    expect(listen.mock.calls[0]).toHaveLength(1);
    events.emit('purchase-updated', { transactionId: 'GPA.1', productId: 'pro', purchaseToken: 'token' });
    expect(c.attributePurchase.mock.calls).toEqual([
      [{ originalTransactionId: 'token', productId: 'pro', jws: undefined }],
    ]);
  });
});

describe('attributing expo-iap purchases', () => {
  it('sends the original transaction and the signed transaction on iOS', () => {
    const iap = expoIap();
    const c = client();
    const hook = hookExpoIap(iap.module, c, 'ios')!;
    iap.emitter.emit('purchase-updated', EXPO_IOS);
    expect(c.attributePurchase.mock.calls).toEqual([
      [{ originalTransactionId: '2000000001', productId: 'pro.monthly', jws: JWS }],
    ]);
    expect(iap.wrapped()).toBe(0);
    hook.stop();
    expect(iap.emitter.count('purchase-updated')).toBe(0);
  });

  it('sends the Play token on Android, never as a JWS', () => {
    const iap = expoIap();
    const c = client();
    hookExpoIap(iap.module, c, 'android');
    iap.emitter.emit('purchase-updated', EXPO_ANDROID);
    expect(c.attributePurchase.mock.calls).toEqual([
      [{ originalTransactionId: 'opaque.AO-J1Oxyz', productId: 'pro.monthly', jws: undefined }],
    ]);
  });

  it('goes through its own listener when there is no emitter', () => {
    const iap = expoIap();
    const c = client();
    hookExpoIap({ ...iap.module, emitter: undefined }, c, 'ios');
    iap.emitter.emit('purchase-updated', EXPO_IOS);
    expect(c.attributePurchase).toHaveBeenCalledTimes(1);
  });

  it('an odd purchase or a failing client never reaches the library', () => {
    const iap = expoIap();
    const c = {
      attributePurchase: vi.fn(() => {
        throw new Error('boom');
      }),
    };
    hookExpoIap(iap.module, c, 'ios');
    for (const purchase of [undefined, null, {}, 'purchase', EXPO_IOS]) {
      expect(() => iap.emitter.emit('purchase-updated', purchase)).not.toThrow();
    }
    expect(c.attributePurchase).toHaveBeenCalledTimes(1);
  });

  it('there is nothing to hook without a library', () => {
    expect(hookExpoIap(undefined, client(), 'ios')).toBeUndefined();
    expect(hookExpoIap({}, client(), 'ios')).toBeUndefined();
    expect(hookReactNativeIap(undefined, client(), 'ios')).toBeUndefined();
    expect(hookReactNativeIap({}, client(), 'ios')).toBeUndefined();
  });
});

describe('with the packages an app has installed', () => {
  let uninstall = () => {};
  afterEach(() => uninstall());
  const rn = (OS: string) => ({ Platform: { OS } });
  const silent = new Logger('silent');

  it('hooks whichever is there, and lets both go again', () => {
    const events = deviceEvents();
    const rniap = reactNativeIap12(events);
    const expo = expoIap();
    uninstall = installModules({
      'react-native': { ...rn('ios'), DeviceEventEmitter: events },
      'react-native-iap': { default: rniap.module }, // some builds have it all on the default export
      'expo-iap': expo.module,
    });
    const attributePurchase = vi.fn(async () => undefined);
    const hook = tryHookPurchases({ attributePurchase } as unknown as HogClient, silent);
    events.emit('purchase-updated', { transactionId: '1', originalTransactionIdentifierIOS: '1' });
    expo.emitter.emit('purchase-updated', { ...EXPO_IOS, originalTransactionIdentifierIOS: '2' });
    expect(attributePurchase.mock.calls.map(([p]: any) => p.originalTransactionId)).toEqual(['1', '2']);
    hook.stop();
    expect(events.count('purchase-updated')).toBe(0);
    expect(expo.emitter.count('purchase-updated')).toBe(0);
  });

  it('one library without its native code does not stop the other', () => {
    const expo = expoIap();
    uninstall = installModules({
      'react-native': rn('android'),
      'react-native-iap': {
        ...reactNativeIap15().module,
        purchaseUpdatedListener: () => {
          throw new Error('Nitro runtime not installed');
        },
      },
      'expo-iap': expo.module,
    });
    const attributePurchase = vi.fn(async () => undefined);
    tryHookPurchases({ attributePurchase } as unknown as HogClient, silent);
    expo.emitter.emit('purchase-updated', EXPO_ANDROID);
    expect(attributePurchase).toHaveBeenCalledTimes(1);
  });

  it('reads the renewals of expo-iap on Android', async () => {
    const cancelled = {
      ...EXPO_ANDROID,
      autoRenewingAndroid: false,
      isAutoRenewing: false,
      dataAndroid: '{"productId":"pro.monthly","autoRenewing":false}',
    };
    uninstall = installModules({ 'react-native': rn('android'), 'expo-iap': expoIap([cancelled]).module });
    expect(usesExpoIapOnAndroid()).toBe(true);
    expect(await tryReadAndroidRenewals()).toEqual([
      { originalId: 'opaque.AO-J1Oxyz', productId: 'pro.monthly', willAutoRenew: false },
    ]);
  });

  it('asks both libraries, and one that fails does not hide the other', async () => {
    const rniap = reactNativeIap15().module;
    uninstall = installModules({
      'react-native': rn('android'),
      'react-native-iap': {
        ...rniap,
        getAvailablePurchases: async () => Promise.reject(new Error('not connected')),
      },
      'expo-iap': expoIap([EXPO_ANDROID]).module,
    });
    expect(await tryReadAndroidRenewals()).toHaveLength(1);
  });

  it('never asks on iOS, where react-native-iap 12 and 13 would restore purchases', async () => {
    const asked = vi.fn(async () => [EXPO_IOS]);
    uninstall = installModules({
      'react-native': rn('ios'),
      'react-native-iap': { ...reactNativeIap15().module, getAvailablePurchases: asked },
      'expo-iap': { ...expoIap().module, getAvailablePurchases: asked },
    });
    expect(await tryReadAndroidRenewals()).toEqual([]);
    expect(usesExpoIapOnAndroid()).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('renewalsFromPurchases', () => {
  it('leaves out one-time purchases, which look like a cancelled subscription', () => {
    const lifetime = {
      ...EXPO_ANDROID,
      productId: 'lifetime',
      autoRenewingAndroid: false,
      isAutoRenewing: false,
      dataAndroid: '{"productId":"lifetime","purchaseToken":"t","acknowledged":true}',
    };
    expect(renewalsFromPurchases([lifetime])).toEqual([]);
    // The same text under the older name.
    expect(
      renewalsFromPurchases([
        { ...lifetime, dataAndroid: undefined, transactionReceipt: lifetime.dataAndroid },
      ])
    ).toEqual([]);
  });

  it('keeps a subscription whose Play text is missing or cannot be read', () => {
    for (const dataAndroid of [undefined, null, '', 'not json', 'null', '7']) {
      expect(renewalsFromPurchases([{ ...EXPO_ANDROID, dataAndroid }])).toEqual([
        { originalId: 'opaque.AO-J1Oxyz', productId: 'pro.monthly', willAutoRenew: true },
      ]);
    }
  });
});
