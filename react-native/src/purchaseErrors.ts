/**
 * Cancelled and failed purchases: what the errors of the store libraries mean,
 * and the listeners that report them. A finished purchase is not recorded, the
 * server learns it from the store.
 */
import { deviceEvents, platformOS, type DeviceEvents } from './reactNative';
import {
  expoIap,
  keepListening,
  reactNativeIap,
  steady,
  type ExpoIap,
  type ReactNativeIap,
  type StoreHook,
} from './storeLibraries';

export type PurchaseFailureReason =
  | 'network'
  | 'not_allowed'
  | 'product_unavailable'
  | 'already_owned'
  | 'offer'
  | 'store_problem'
  | 'app_setup'
  | 'unknown';

/** The person closed the purchase sheet. */
const CANCELLED = 'user-cancelled';

/** The libraries' own codes, as `codeOf` writes them. */
const REASONS: Record<string, PurchaseFailureReason> = {
  'network-error': 'network',
  'iap-not-available': 'not_allowed',
  'billing-unavailable': 'not_allowed',
  'user-error': 'not_allowed',
  'item-unavailable': 'product_unavailable',
  'sku-not-found': 'product_unavailable',
  'query-product': 'product_unavailable',
  'already-owned': 'already_owned',
  'sku-offer-mismatch': 'offer',
  'service-error': 'store_problem',
  'service-disconnected': 'store_problem',
  'service-timeout': 'store_problem',
  'remote-error': 'store_problem',
  'connection-closed': 'store_problem',
  'feature-not-supported': 'store_problem',
  'billing-response-json-parse-error': 'store_problem',
  'developer-error': 'app_setup',
  'empty-sku-list': 'app_setup',
  'not-prepared': 'app_setup',
  'init-connection': 'app_setup',
  'activity-unavailable': 'app_setup',
  'item-not-owned': 'app_setup',
};

/** Play Billing's response codes, in the libraries' words. */
const PLAY_CODES: Record<number, string> = {
  [-3]: 'service-timeout',
  [-2]: 'feature-not-supported',
  [-1]: 'service-disconnected',
  1: CANCELLED,
  2: 'service-error',
  3: 'billing-unavailable',
  4: 'item-unavailable',
  5: 'developer-error',
  6: 'service-error',
  7: 'already-owned',
  8: 'item-not-owned',
  12: 'network-error',
};

/**
 * `SKError` codes. react-native-iap 12 and 13 report StoreKit 1 errors with
 * them, as text, next to a code of their own that lumps many together.
 */
const STOREKIT_REASONS: Record<number, PurchaseFailureReason> = {
  1: 'not_allowed', // clientInvalid
  3: 'app_setup', // paymentInvalid
  4: 'not_allowed', // paymentNotAllowed
  5: 'product_unavailable', // storeProductNotAvailable
  6: 'not_allowed', // cloudServicePermissionDenied
  7: 'network', // cloudServiceNetworkConnectionFailed
  8: 'not_allowed', // cloudServiceRevoked
  9: 'not_allowed', // privacyAcknowledgementRequired
  10: 'app_setup', // unauthorizedRequestData
  11: 'offer', // invalidOfferIdentifier
  12: 'offer', // invalidSignature
  13: 'offer', // missingOfferParams
  14: 'offer', // invalidOfferPrice
  18: 'offer', // ineligibleForOffer
};

/** Ask to Buy and other approvals, terms to accept first, a second tap: the purchase may still go through. */
const GOES_ON = ['deferred-payment', 'pending', 'interrupted', 'purchase-in-progress'];

/** Reported by the same listeners, but about something else than an attempt to buy. */
const NOT_A_PURCHASE = [
  'duplicate-purchase',
  'not-ended',
  'already-prepared',
  'sync-error',
  'transaction-validation-failed',
  'receipt-failed',
  'receipt-finished',
  'receipt-finished-failed',
  'purchase-verification-failed',
  'purchase-verification-finished',
  'purchase-verification-finish-failed',
];

/** On iOS these also come from calls that only look a product up, and then name it too. */
const LOOKUP_CODES = ['sku-not-found', 'query-product'];

/** On iOS these come from an attempt to buy only, also when no product is named. */
const ONLY_FROM_BUYING = ['item-unavailable', 'already-owned', 'sku-offer-mismatch', 'item-not-owned'];

/** What an error says about the purchase it belongs to. */
export type PurchaseOutcome =
  | 'cancelled'
  /** Not decided yet, or not about a purchase: nothing is recorded. */
  | 'none'
  | PurchaseFailureReason;

interface StoreError {
  code?: unknown;
  /** Android: Play's number. react-native-iap 12 and 13 on iOS: the `SKError` code as text. */
  responseCode?: unknown;
  productId?: unknown;
  /** RevenueCat's errors say it this way. */
  userCancelled?: unknown;
}

function storeError(error: unknown): StoreError {
  if (error !== null && typeof error === 'object') return error as StoreError;
  return { code: error };
}

/**
 * The error's code in one spelling. The libraries changed theirs over time:
 * `E_USER_CANCELLED`, `USER_CANCELLED`, `user-cancelled`. A number is a Play
 * response code; a number written as text is some other library's and says
 * nothing.
 */
function codeOf({ code, responseCode }: StoreError): string | undefined {
  // Play's own number is finer than the code react-native-iap 12 and 13 derive from it.
  if (typeof responseCode === 'number' && PLAY_CODES[responseCode]) return PLAY_CODES[responseCode];
  if (typeof code === 'number') return PLAY_CODES[code];
  if (typeof code !== 'string') return undefined;
  if (/cancel/i.test(code)) return CANCELLED;
  return code
    .replace(/^E_/, '')
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/_/g, '-')
    .toLowerCase();
}

/** What to record for `error`, whichever way it reached us. */
export function purchaseOutcome(error: unknown): PurchaseOutcome {
  const given = storeError(error);
  const code = codeOf(given);
  if (given.userCancelled === true || code === CANCELLED) return 'cancelled';
  if (typeof given.responseCode === 'string') {
    // First, because the code next to it calls some of these a receipt problem.
    const number = Number(given.responseCode);
    // NSURLErrorDomain: no connection, timed out, host not found.
    if (number <= -1001 && number >= -1020) return 'network';
    const reason = STOREKIT_REASONS[number];
    if (reason) return reason;
  }
  if (code === undefined) return 'unknown';
  if (GOES_ON.includes(code) || NOT_A_PURCHASE.includes(code)) return 'none';
  return REASONS[code] ?? 'unknown';
}

/** The product an error names, if it does. */
export function productOf(error: unknown): string | undefined {
  return cleanProductId(storeError(error).productId);
}

/** A store's product ID, or undefined for anything that cannot be one. */
export function cleanProductId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return /^[\x21-\x7e]{1,191}$/.test(id) ? id : undefined;
}

/**
 * Whether an error from a listener is about an attempt to buy. On Android every
 * one is. On iOS the libraries send all their errors through the same event:
 * a product that could not be looked up, a missing storefront, a transaction
 * that could not be finished. An attempt names its product there, apart from
 * react-native-iap 14, which leaves it out: then it counts when the code can
 * only come from buying, or when the app has said that a purchase is open.
 */
export function isAttempt(error: unknown, os: string | undefined, open: boolean): boolean {
  if (os !== 'ios' || open) return true;
  const code = codeOf(storeError(error)) ?? '';
  if (code === CANCELLED) return true;
  return productOf(error) !== undefined
    ? !LOOKUP_CODES.includes(code)
    : ONLY_FROM_BUYING.includes(code);
}

/** How long a purchase that was started lends its product to what follows. */
const STARTED_FOR_MS = 30 * 60_000;
/** How far apart a listener and the app's own call can be about the same purchase. */
const SAME_PURCHASE_MS = 30_000;
/** Google Play can report one failure to the same listener twice, right away. */
const SAME_REPORT_MS = 2000;

/** The end of one purchase, and who has told it: a store library's listener, or the app. */
interface PurchaseEnd {
  product?: string;
  at: number;
  sources: string[];
}

/** Keeps the last purchases in mind, to complete the reports about them and to count each end once. */
export class PurchaseAttempts {
  private started: { product?: string; at: number; open: boolean } | undefined;
  private ends: PurchaseEnd[] = [];

  start(product: string | undefined, at: number): void {
    this.started = { product, at, open: true };
  }

  /** Whether the app said that a purchase began, and nothing came of it yet. */
  isOpen(at: number): boolean {
    return this.started?.open === true && this.isRecent(at);
  }

  /** Something came of the purchase that was started. */
  close(): void {
    if (this.started) this.started.open = false;
  }

  /**
   * The purchase was cancelled or failed, says `source`. Returns its product,
   * that of the last started purchase when none is given. Undefined when this
   * end is known already.
   */
  end(given: string | undefined, source: string, at: number): { product?: string } | undefined {
    const product = given ?? (this.isRecent(at) ? this.started?.product : undefined);
    this.close();
    this.ends = this.ends.filter((end) => Math.abs(at - end.at) <= SAME_PURCHASE_MS);
    const known = this.ends.find(
      (end) =>
        (end.product === product || end.product === undefined || product === undefined) &&
        (!end.sources.includes(source) || Math.abs(at - end.at) <= SAME_REPORT_MS)
    );
    if (known) {
      known.sources.push(source);
      return undefined;
    }
    this.ends.push({ product, at, sources: [source] });
    return product === undefined ? {} : { product };
  }

  private isRecent(at: number): boolean {
    return this.started !== undefined && Math.abs(at - this.started.at) <= STARTED_FOR_MS;
  }
}

type Report = (error: unknown) => void;

/** Never lets our part reach the library's own listener loop. */
function guarded(report: Report): Report {
  return (error) => {
    try {
      report(error);
    } catch {
      // never break the host app's purchase flow
    }
  };
}

/** Listens to `expo-iap`. Its own `purchaseErrorListener` is only the fallback: it logs in version 2. */
export function hookExpoIapErrors(
  iap: ExpoIap | undefined,
  report: Report
): StoreHook | undefined {
  const listener = guarded(report);
  if (typeof iap?.emitter?.addListener === 'function') {
    return steady(iap.emitter.addListener('purchase-error', listener));
  }
  if (typeof iap?.purchaseErrorListener !== 'function') return undefined;
  return steady(iap.purchaseErrorListener(listener));
}

/**
 * Listens to `react-native-iap`. 12 and 13 hand every purchase that is still
 * waiting to the first native listener on iOS, and that has to be the app's. So
 * this one only joins on React Native's side there, where it gets what the
 * app's listener gets. For later versions see `keepListening`.
 */
export function hookReactNativeIapErrors(
  iap: ReactNativeIap | undefined,
  events: DeviceEvents | undefined,
  report: Report
): StoreHook | undefined {
  if (typeof iap?.purchaseErrorListener !== 'function') return undefined;
  const listener = guarded(report);
  if (typeof iap.withIAPContext !== 'function') {
    return keepListening(iap, iap.purchaseErrorListener, listener);
  }
  if (typeof events?.addListener !== 'function') return undefined;
  return steady(events.addListener('purchase-error', listener));
}

/**
 * Listens to whichever store library the app has. With both installed each
 * purchase still runs through one of them. Does nothing outside React Native,
 * in Expo Go and without either library.
 */
export function tryHookPurchaseErrors(
  report: (error: unknown, source: string, os: string | undefined) => void
): StoreHook {
  const os = platformOS();
  const attach = (hook: () => StoreHook | undefined): StoreHook | undefined => {
    try {
      return hook();
    } catch {
      // the library is there, its native code is not
      return undefined;
    }
  };
  const hooks = [
    attach(() => hookExpoIapErrors(expoIap(), (error) => report(error, 'expo-iap', os))),
    attach(() =>
      hookReactNativeIapErrors(reactNativeIap(), deviceEvents(), (error) =>
        report(error, 'react-native-iap', os)
      )
    ),
  ];
  return {
    renew: () => hooks.forEach((hook) => hook?.renew()),
    stop: () => hooks.forEach((hook) => hook?.stop()),
  };
}
