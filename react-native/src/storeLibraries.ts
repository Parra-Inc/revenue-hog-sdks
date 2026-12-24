/**
 * The store libraries an app may have installed, `react-native-iap` and its
 * successor `expo-iap`. Both are optional, and only the parts used here are
 * described.
 */
import { platformOS, removing, type Subscription } from './reactNative';

export interface ReactNativeIap<Purchase = unknown> {
  getAvailablePurchases?: () => Promise<unknown[]>;
  purchaseUpdatedListener?: (
    listener: (purchase: Purchase) => void,
    /** From 15.2.4 on. Versions from 14 on ignore it before that, but 12 and 13 take a function here. */
    options?: { dedupeTransactionIOS?: boolean }
  ) => Subscription;
  purchaseErrorListener?: (listener: (error: unknown) => void) => Subscription;
  /** Exported by 12 and 13 only. */
  withIAPContext?: unknown;
  /** Exported by 14.7.16 and later. */
  resetListenerState?: unknown;
}

export interface ExpoIap<Purchase = unknown> {
  getAvailablePurchases?: () => Promise<unknown[]>;
  /** The native module: every listener gets every event, and none is held back for the first one. */
  emitter?: {
    addListener?: (event: string, listener: (payload: unknown) => void) => Subscription;
  };
  purchaseUpdatedListener?: (listener: (purchase: Purchase) => void) => Subscription;
  purchaseErrorListener?: (listener: (error: unknown) => void) => Subscription;
}

/** A listener of the SDK in a store library. */
export interface StoreHook {
  /** Attaches again where the library has dropped it. Call it when the app leaves the foreground. */
  renew: () => void;
  stop: () => void;
}

/** For a library that keeps a listener until it is removed. */
export function steady(subscription: Subscription | undefined): StoreHook {
  return { renew: () => undefined, stop: removing(subscription) };
}

/**
 * Listens to `react-native-iap` 14 and later, which has two traps:
 *
 * - 14 up to 14.7.15 attach each listener natively, and removing one on iOS
 *   removes them all, the app's too. So it is never removed, it only goes quiet.
 * - Later versions keep one list, which `endConnection()` empties in many of
 *   them. An app calls that when it closes its paywall. Adding the same
 *   function again is harmless, so it is added again each time the app leaves
 *   the foreground, which is when a purchase sheet opens.
 */
export function keepListening<Payload>(
  iap: ReactNativeIap,
  attach: (listener: (payload: Payload) => void) => Subscription,
  heard: (payload: Payload) => void
): StoreHook {
  let on = true;
  const listener = (payload: Payload) => {
    if (on) heard(payload);
  };
  let subscription = attach(listener);
  const oneList = typeof iap.resetListenerState === 'function';
  return {
    renew: () => {
      if (!on || !oneList) return;
      try {
        subscription = attach(listener);
      } catch {
        // tried again the next time
      }
    },
    stop: () => {
      on = false;
      if (oneList) removing(subscription)();
    },
  };
}

/**
 * Expo Go has the native code of neither library, and some versions throw as
 * soon as they are loaded there. Metro reports that as a fatal error even
 * inside try/catch, so they must not be looked up at all.
 */
export function isExpoGo(): boolean {
  try {
    const { expo } = globalThis as { expo?: { modules?: Record<string, unknown> } };
    return expo?.modules?.ExpoGo != null;
  } catch {
    return false;
  }
}

/** The web has no store, and the libraries fail there in the same way. */
function hasNoStore(): boolean {
  return isExpoGo() || platformOS() === 'web';
}

/** `react-native-iap`, or undefined when the app does not use it. */
export function reactNativeIap<Purchase>(): ReactNativeIap<Purchase> | undefined {
  if (hasNoStore()) return undefined;
  try {
    const mod = require('react-native-iap') as
      | (ReactNativeIap<Purchase> & { default?: ReactNativeIap<Purchase> })
      | undefined;
    return mod?.default?.purchaseUpdatedListener ? mod.default : mod;
  } catch {
    return undefined;
  }
}

/** `expo-iap`, or undefined when the app does not use it. */
export function expoIap<Purchase>(): ExpoIap<Purchase> | undefined {
  if (hasNoStore()) return undefined;
  try {
    return require('expo-iap') as ExpoIap<Purchase> | undefined;
  } catch {
    return undefined;
  }
}
