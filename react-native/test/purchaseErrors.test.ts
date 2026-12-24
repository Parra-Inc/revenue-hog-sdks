import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanProductId,
  hookExpoIapErrors,
  hookReactNativeIapErrors,
  isAttempt,
  productOf,
  PurchaseAttempts,
  purchaseOutcome,
  tryHookPurchaseErrors,
} from '../src/purchaseErrors';
import { installModules } from './modules';
import {
  deviceEvents,
  expoIap,
  reactNativeIap12,
  reactNativeIap14,
  reactNativeIap15,
} from './storeLibraries';

describe('purchaseOutcome', () => {
  it.each([
    ['expo-iap and react-native-iap 14.7+', { code: 'user-cancelled', productId: 'pro' }],
    ['react-native-iap 14.4', { code: 'USER_CANCELLED' }],
    ['react-native-iap 12 to 14.0, expo-iap 2', { code: 'E_USER_CANCELLED', responseCode: 1 }],
    ['StoreKit 1 in react-native-iap 12', { code: 'E_USER_CANCELLED', responseCode: '2' }],
    ['Play Billing', { code: 1 }],
    ['RevenueCat', { code: '1', userCancelled: true }],
    ['a code by itself', 'user-cancelled'],
    ['the enum of expo-iap', { code: 'UserCancelled' }],
    ['the web spelling of other libraries', { code: 'PURCHASE_CANCELED' }],
  ])('%s: cancelled', (_library, error) => {
    expect(purchaseOutcome(error)).toBe('cancelled');
  });

  it.each([
    ['network-error', 'network'],
    ['iap-not-available', 'not_allowed'],
    ['billing-unavailable', 'not_allowed'],
    ['user-error', 'not_allowed'],
    ['item-unavailable', 'product_unavailable'],
    ['sku-not-found', 'product_unavailable'],
    ['already-owned', 'already_owned'],
    ['sku-offer-mismatch', 'offer'],
    ['service-error', 'store_problem'],
    ['service-disconnected', 'store_problem'],
    ['service-timeout', 'store_problem'],
    ['remote-error', 'store_problem'],
    ['developer-error', 'app_setup'],
    ['not-prepared', 'app_setup'],
    ['purchase-error', 'unknown'],
    ['unknown', 'unknown'],
    ['a-code-of-tomorrow', 'unknown'],
  ])('%s is %s, however it is written', (code, reason) => {
    const upper = code.toUpperCase().replace(/-/g, '_');
    expect(purchaseOutcome({ code })).toBe(reason);
    expect(purchaseOutcome({ code: upper })).toBe(reason);
    expect(purchaseOutcome({ code: `E_${upper}` })).toBe(reason);
  });

  it.each([
    [-3, 'store_problem'],
    [-1, 'store_problem'],
    [2, 'store_problem'],
    [3, 'not_allowed'],
    [4, 'product_unavailable'],
    [5, 'app_setup'],
    [6, 'store_problem'],
    [7, 'already_owned'],
    [12, 'network'],
    [99, 'unknown'],
  ])('Play response code %i is %s', (responseCode, reason) => {
    expect(purchaseOutcome({ code: 'E_UNKNOWN', responseCode })).toBe(reason);
    expect(purchaseOutcome({ code: responseCode })).toBe(reason);
  });

  it.each([
    ['3', 'app_setup'],
    ['4', 'not_allowed'],
    ['5', 'product_unavailable'],
    ['7', 'network'],
    ['12', 'offer'],
    ['18', 'offer'],
    ['-1009', 'network'],
    ['-1001', 'network'],
    ['0', 'unknown'],
  ])('StoreKit 1 code %s is %s', (responseCode, reason) => {
    expect(purchaseOutcome({ code: 'E_UNKNOWN', responseCode })).toBe(reason);
  });

  it('looks at the StoreKit 1 code before the vague code next to it', () => {
    expect(purchaseOutcome({ code: 'E_RECEIPT_FAILED', responseCode: '14' })).toBe('offer');
  });

  it.each(['E_DEFERRED_PAYMENT', 'deferred-payment', 'pending', 'PENDING', 'interrupted'])(
    '%s may still become a purchase: nothing',
    (code) => {
      expect(purchaseOutcome({ code })).toBe('none');
    }
  );

  it.each(['receipt-failed', 'sync-error', 'duplicate-purchase', 'purchase-verification-failed'])(
    '%s is not about buying: nothing',
    (code) => {
      expect(purchaseOutcome({ code })).toBe('none');
    }
  );

  it.each([undefined, null, '', 0, {}, [], new Error('boom'), { code: null }, { code: {} }, Symbol('x')])(
    'an error that says nothing is unknown (%#)',
    (error) => {
      expect(purchaseOutcome(error)).toBe('unknown');
    }
  );

  it('does not take a number in text for a Play code', () => {
    // RevenueCat's own numbering, where 1 is a cancelled purchase and 7 is something else.
    expect(purchaseOutcome({ code: '7' })).toBe('unknown');
  });
});

describe('cleanProductId and productOf', () => {
  it('takes what can be a product ID and nothing else', () => {
    expect(cleanProductId(' pro.monthly ')).toBe('pro.monthly');
    expect(cleanProductId('a'.repeat(191))).toHaveLength(191);
    for (const value of ['', '  ', 'a'.repeat(192), 'pro monthly', 'pró', 7, null, undefined, {}]) {
      expect(cleanProductId(value)).toBeUndefined();
    }
  });

  it('reads it from an error', () => {
    expect(productOf({ code: 'user-cancelled', productId: 'pro' })).toBe('pro');
    expect(productOf({ code: 'user-cancelled', productId: null })).toBeUndefined();
    expect(productOf(new Error('boom'))).toBeUndefined();
    expect(productOf(undefined)).toBeUndefined();
  });
});

describe('isAttempt', () => {
  it('takes every error on Android', () => {
    expect(isAttempt({ code: 'service-disconnected' }, 'android', false)).toBe(true);
  });

  it('on iOS takes what can only come from buying, or names a product', () => {
    expect(isAttempt({ code: 'user-cancelled' }, 'ios', false)).toBe(true);
    expect(isAttempt({ code: 'item-unavailable' }, 'ios', false)).toBe(true);
    expect(isAttempt({ code: 'purchase-error', productId: 'pro' }, 'ios', false)).toBe(true);
    expect(isAttempt({ code: 'E_UNKNOWN', productId: 'pro', responseCode: '0' }, 'ios', false)).toBe(true);
  });

  it('on iOS leaves out what other calls report through the same event', () => {
    expect(isAttempt({ code: 'service-error' }, 'ios', false)).toBe(false);
    expect(isAttempt({ code: 'purchase-error' }, 'ios', false)).toBe(false);
    expect(isAttempt({ code: 'sku-not-found', productId: 'pro' }, 'ios', false)).toBe(false);
    expect(isAttempt({ code: 'query-product', productId: 'pro' }, 'ios', false)).toBe(false);
    expect(isAttempt(undefined, 'ios', false)).toBe(false);
  });

  it('on iOS takes those too while the app says that a purchase is open', () => {
    expect(isAttempt({ code: 'purchase-error' }, 'ios', true)).toBe(true);
  });
});

describe('PurchaseAttempts', () => {
  const T = Date.UTC(2026, 11, 24);
  const MINUTE = 60_000;

  it('lends the product of the last started purchase for 30 minutes', () => {
    const attempts = new PurchaseAttempts();
    attempts.start('first', T);
    attempts.start('second', T);
    expect(attempts.end(undefined, 'app', T + 30 * MINUTE)).toEqual({ product: 'second' });
    expect(attempts.end(undefined, 'app', T + 30 * MINUTE + 1000 * 60)).toEqual({});
  });

  it('prefers the product it is given', () => {
    const attempts = new PurchaseAttempts();
    attempts.start('started', T);
    expect(attempts.end('named', 'app', T)).toEqual({ product: 'named' });
  });

  it('knows no product when nothing was started', () => {
    expect(new PurchaseAttempts().end(undefined, 'app', T)).toEqual({});
  });

  it('is open from the start until something comes of it, or 30 minutes', () => {
    const attempts = new PurchaseAttempts();
    expect(attempts.isOpen(T)).toBe(false);
    attempts.start('pro', T);
    expect(attempts.isOpen(T + 30 * MINUTE)).toBe(true);
    expect(attempts.isOpen(T + 30 * MINUTE + 1)).toBe(false);
    attempts.end(undefined, 'app', T + 1000);
    expect(attempts.isOpen(T + 1001)).toBe(false);
    attempts.start('pro', T + 2000);
    attempts.close(); // it went through
    expect(attempts.isOpen(T + 2001)).toBe(false);
  });

  it('counts one end that the listener and the app both report once', () => {
    const attempts = new PurchaseAttempts();
    expect(attempts.end('pro', 'expo-iap', T)).toEqual({ product: 'pro' });
    expect(attempts.end('pro', 'app', T + 100)).toBeUndefined();
    expect(attempts.end(undefined, 'react-native-iap', T + 200)).toBeUndefined();
  });

  it('takes a report half a minute later for the next purchase', () => {
    const attempts = new PurchaseAttempts();
    expect(attempts.end('pro', 'expo-iap', T)).toEqual({ product: 'pro' });
    expect(attempts.end('pro', 'app', T + 31_000)).toEqual({ product: 'pro' });
  });

  it('keeps nothing in mind for longer when the clock is set back', () => {
    const attempts = new PurchaseAttempts();
    attempts.start('pro', T);
    expect(attempts.isOpen(T - 60 * MINUTE)).toBe(false);
    expect(attempts.end('pro', 'app', T)).toEqual({ product: 'pro' });
    expect(attempts.end('pro', 'expo-iap', T - 60 * MINUTE)).toEqual({ product: 'pro' });
    expect(attempts.end('pro', 'expo-iap', T - 60 * MINUTE - 10_000)).toEqual({ product: 'pro' });
  });

  it('counts one end that the same listener reports twice at once, once', () => {
    const attempts = new PurchaseAttempts();
    expect(attempts.end('pro', 'expo-iap', T)).toEqual({ product: 'pro' });
    expect(attempts.end('pro', 'expo-iap', T + 5)).toBeUndefined();
  });

  it('counts a second try of the person, also right after the first', () => {
    const attempts = new PurchaseAttempts();
    expect(attempts.end('pro', 'expo-iap', T)).toEqual({ product: 'pro' });
    expect(attempts.end('pro', 'expo-iap', T + 4000)).toEqual({ product: 'pro' });
    // The app's own report about the second one is not a third.
    expect(attempts.end('pro', 'app', T + 4100)).toBeUndefined();
  });

  it('keeps two products apart', () => {
    const attempts = new PurchaseAttempts();
    expect(attempts.end('monthly', 'expo-iap', T)).toEqual({ product: 'monthly' });
    expect(attempts.end('yearly', 'app', T + 100)).toEqual({ product: 'yearly' });
  });
});

describe('the listeners', () => {
  const CANCEL = { code: 'user-cancelled', productId: 'pro' };

  it('expo-iap: listens on the native module, not through the logging wrapper', () => {
    const iap = expoIap();
    const report = vi.fn();
    const hook = hookExpoIapErrors(iap.module, report)!;
    iap.emitter.emit('purchase-error', CANCEL);
    expect(report.mock.calls).toEqual([[CANCEL]]);
    expect(iap.wrapped()).toBe(0);
    hook.renew();
    expect(iap.emitter.count('purchase-error')).toBe(1);
    hook.stop();
    expect(iap.emitter.count('purchase-error')).toBe(0);
  });

  it('expo-iap: uses its own function when there is no emitter', () => {
    const iap = expoIap();
    const report = vi.fn();
    const hook = hookExpoIapErrors({ ...iap.module, emitter: undefined }, report)!;
    iap.emitter.emit('purchase-error', CANCEL);
    expect(report).toHaveBeenCalledTimes(1);
    hook.stop();
    expect(iap.emitter.count('purchase-error')).toBe(0);
  });

  it('react-native-iap 12 and 13: never attaches a native listener', () => {
    const events = deviceEvents();
    const iap = reactNativeIap12(events);
    const report = vi.fn();
    const hook = hookReactNativeIapErrors(iap.module, events, report)!;
    expect(iap.native).toEqual([]);
    iap.module.purchaseErrorListener(() => {}); // the app's own, which makes the library send
    events.emit('purchase-error', CANCEL);
    expect(report.mock.calls).toEqual([[CANCEL]]);
    hook.renew();
    hook.stop();
    events.emit('purchase-error', CANCEL);
    expect(report).toHaveBeenCalledTimes(1);
    expect(events.count('purchase-error')).toBe(1); // the app's is still there
  });

  it("react-native-iap 14: stops without taking the app's listeners away", () => {
    const iap = reactNativeIap14();
    const report = vi.fn();
    const own = vi.fn();
    iap.module.purchaseErrorListener(own);
    const hook = hookReactNativeIapErrors(iap.module, undefined, report)!;
    hook.renew(); // would attach a second native listener here
    iap.fail(CANCEL);
    expect(report).toHaveBeenCalledTimes(1);
    hook.stop();
    iap.fail(CANCEL);
    expect(report).toHaveBeenCalledTimes(1);
    expect(own).toHaveBeenCalledTimes(2);
  });

  it('react-native-iap 14.7.16 and later: comes back after endConnection()', async () => {
    const iap = reactNativeIap15();
    const report = vi.fn();
    const hook = hookReactNativeIapErrors(iap.module, undefined, report)!;
    hook.renew();
    expect(iap.count('error')).toBe(1);
    await iap.module.endConnection();
    iap.fail(CANCEL);
    expect(report).not.toHaveBeenCalled();
    hook.renew();
    iap.fail(CANCEL);
    expect(report).toHaveBeenCalledTimes(1);
    hook.stop();
    hook.renew();
    expect(iap.count('error')).toBe(0);
  });

  it('nothing thrown in a report reaches the library', () => {
    const iap = expoIap();
    hookExpoIapErrors(iap.module, () => {
      throw new Error('boom');
    });
    expect(() => iap.emitter.emit('purchase-error', CANCEL)).not.toThrow();
  });

  it('there is nothing to hook without a library', () => {
    expect(hookExpoIapErrors(undefined, () => {})).toBeUndefined();
    expect(hookExpoIapErrors({}, () => {})).toBeUndefined();
    expect(hookReactNativeIapErrors(undefined, undefined, () => {})).toBeUndefined();
    expect(hookReactNativeIapErrors({}, undefined, () => {})).toBeUndefined();
    const events = deviceEvents();
    expect(hookReactNativeIapErrors(reactNativeIap12(events).module, undefined, () => {})).toBeUndefined();
  });
});

describe('tryHookPurchaseErrors', () => {
  let uninstall = () => {};
  afterEach(() => {
    uninstall();
    delete (globalThis as { expo?: unknown }).expo;
  });
  const CANCEL = { code: 'user-cancelled', productId: 'pro' };
  const rn = (OS: string, events = deviceEvents()) => ({ Platform: { OS }, DeviceEventEmitter: events });

  it('listens to both libraries, and says which one reported', () => {
    const expo = expoIap();
    const rniap = reactNativeIap15();
    uninstall = installModules({
      'react-native': rn('ios'),
      'expo-iap': expo.module,
      'react-native-iap': rniap.module,
    });
    const report = vi.fn();
    const hook = tryHookPurchaseErrors(report);
    expo.emitter.emit('purchase-error', CANCEL);
    rniap.fail(CANCEL);
    expect(report.mock.calls).toEqual([
      [CANCEL, 'expo-iap', 'ios'],
      [CANCEL, 'react-native-iap', 'ios'],
    ]);
    hook.stop();
    expect(expo.emitter.count('purchase-error')).toBe(0);
    expect(rniap.count('error')).toBe(0);
  });

  it('is inert without a library, and outside React Native', () => {
    const hook = tryHookPurchaseErrors(() => {});
    expect(() => {
      hook.renew();
      hook.stop();
    }).not.toThrow();
  });

  it('is inert when a library throws, for want of its native code', () => {
    const rniap = reactNativeIap15();
    uninstall = installModules({
      'react-native': rn('android'),
      'expo-iap': new Error("Cannot find native module 'ExpoIap'"),
      'react-native-iap': {
        ...rniap.module,
        purchaseErrorListener: () => {
          throw new Error('Nitro runtime not installed');
        },
      },
    });
    const hook = tryHookPurchaseErrors(() => {});
    expect(() => {
      hook.renew();
      hook.stop();
    }).not.toThrow();
  });

  it.each([
    ['in Expo Go', 'ios', { modules: { ExpoGo: {} } }],
    ['on the web', 'web', undefined],
  ])('does not even look for a library %s', (_where, OS, expo) => {
    (globalThis as { expo?: unknown }).expo = expo;
    const lookups: string[] = [];
    const watched = {
      'react-native': rn(OS),
      get 'expo-iap'() {
        lookups.push('expo-iap');
        return {};
      },
      get 'react-native-iap'() {
        lookups.push('react-native-iap');
        return {};
      },
    };
    uninstall = installModules(watched);
    tryHookPurchaseErrors(() => {});
    expect(lookups).toEqual([]);
  });
});
