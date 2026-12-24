import type { HogClient } from './client';
import type { Logger } from './logger';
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

/**
 * The purchase fields RevenueHog reads, across react-native-iap 12 to 17 and
 * expo-iap 2 to 6. Values may be null (their generated types use
 * `string | null`).
 *
 * - 12/13: iOS `transactionId` + `originalTransactionIdentifierIOS`, StoreKit 2
 *   JWS in `jwsRepresentationIos` (or `verificationResultIOS`); Android
 *   `purchaseToken` (older builds: `purchaseTokenAndroid`).
 * - 14 and later, and expo-iap: unified `id` plus `platform: 'ios' | 'android'`;
 *   on iOS the JWS moved into the unified `purchaseToken`, on Android
 *   `purchaseToken` is the Play token. `productId` is stable across all of them.
 */
export interface IapPurchase {
  /** react-native-iap 14+: the transaction id (iOS) or order id (Android). */
  id?: string | null;
  transactionId?: string | null;
  originalTransactionIdentifierIOS?: string | null;
  /**
   * Android: the Play purchase token (react-native-iap >= 12).
   * iOS on react-native-iap 14+: the StoreKit 2 signed transaction (JWS).
   */
  purchaseToken?: string | null;
  /** Android: the same token under its older react-native-iap name. */
  purchaseTokenAndroid?: string | null;
  productId?: string | null;
  /** react-native-iap 14+: which store produced the purchase. */
  platform?: string | null;
  /** react-native-iap 13 (StoreKit 2 mode). */
  jwsRepresentationIos?: string | null;
  /** casing used by some react-native-iap builds */
  jwsRepresentationIOS?: string | null;
  /** older StoreKit 2 field that also carries the signed transaction */
  verificationResultIOS?: string | null;
  autoRenewingAndroid?: boolean | null;
  /** react-native-iap 14+ and expo-iap (both platforms). */
  isAutoRenewing?: boolean | null;
  /** Android: the purchase as Play describes it, as JSON text. */
  dataAndroid?: string | null;
  /** Android: the same text under its older name. iOS: a receipt. */
  transactionReceipt?: string | null;
}

type Attributor = Pick<HogClient, 'attributePurchase'>;

/** Attributes what a purchase listener hands over. */
function attributing(client: Attributor, os: string | undefined): (purchase: unknown) => void {
  return (raw) => {
    try {
      const purchase = raw as IapPurchase | undefined;
      const txn = transactionIdFromPurchase(purchase, os);
      if (!txn) return;
      void client.attributePurchase({
        originalTransactionId: txn,
        productId: purchase?.productId ?? undefined,
        jws: jwsFromPurchase(purchase, os),
      });
    } catch {
      // never let attribution break the host app's purchase flow
    }
  };
}

/**
 * What react-native-iap 12 and 13 send in StoreKit 2 mode. Their own function
 * translates it before a listener sees it.
 */
interface StoreKit2Transaction {
  id?: number | string | null;
  originalID?: number | string | null;
  productID?: string | null;
  verificationResult?: string | null;
  jwsRepresentationIos?: string | null;
}

/** The same translation, for the fields used here. Anything else stays as it is. */
function fromStoreKit2(payload: unknown): unknown {
  const sent = payload as StoreKit2Transaction | null | undefined;
  if (typeof sent?.productID !== 'string') return payload;
  const text = (id: number | string | null | undefined) => (id == null ? undefined : String(id));
  const purchase: IapPurchase = {
    productId: sent.productID,
    transactionId: text(sent.id),
    originalTransactionIdentifierIOS: text(sent.originalID),
    verificationResultIOS: sent.verificationResult,
    jwsRepresentationIos: sent.jwsRepresentationIos,
  };
  return purchase;
}

/**
 * Attributes purchases made with `react-native-iap`.
 *
 * On iOS a purchase that nobody finished comes again at each launch, and some
 * versions give it to the first listener only. That has to be the app's own,
 * because it delivers what was paid for, and this one is attached long before:
 *
 * - 12 and 13 hand everything over once, when the first native listener is
 *   attached. So this one only joins on React Native's side, where it hears
 *   what the app's listener hears.
 * - 16.5 and later keep a purchase until the first listener comes. Listeners
 *   that want repeats too are a group of their own there, so this one is never
 *   the first of the app's. A repeat does no harm: a purchase is sent once per
 *   user. The versions in between keep nothing for anybody.
 *
 * What else is special from 14 on is in `keepListening`.
 */
export function hookReactNativeIap(
  iap: ReactNativeIap | undefined,
  client: Attributor,
  os: string | undefined,
  events: DeviceEvents | undefined = deviceEvents()
): StoreHook | undefined {
  if (typeof iap?.purchaseUpdatedListener !== 'function') return undefined;
  const { purchaseUpdatedListener } = iap;
  const listener = attributing(client, os);
  if (typeof iap.withIAPContext !== 'function') {
    return os === 'ios'
      ? keepListening(iap, (l) => purchaseUpdatedListener(l, { dedupeTransactionIOS: false }), listener)
      : keepListening(iap, (l) => purchaseUpdatedListener(l), listener);
  }
  if (os !== 'ios') return steady(purchaseUpdatedListener(listener));
  if (typeof events?.addListener !== 'function') return undefined;
  return steady(
    events.addListener('purchase-updated', (payload) => listener(fromStoreKit2(payload)))
  );
}

/**
 * Attributes purchases made with `expo-iap`. Listens on the native module
 * itself, where every listener gets every event: `purchaseUpdatedListener`
 * holds back what it takes for a repeat.
 */
export function hookExpoIap(
  iap: ExpoIap | undefined,
  client: Attributor,
  os: string | undefined
): StoreHook | undefined {
  const listener = attributing(client, os);
  if (typeof iap?.emitter?.addListener === 'function') {
    return steady(iap.emitter.addListener('purchase-updated', listener));
  }
  if (typeof iap?.purchaseUpdatedListener !== 'function') return undefined;
  return steady(iap.purchaseUpdatedListener(listener));
}

/**
 * If the host app has `react-native-iap` or `expo-iap` installed, hook its
 * purchase listener and attribute purchases automatically. With both, a
 * purchase that both report is sent once. Completely inert (and silent) when
 * neither is there.
 */
export function tryHookPurchases(client: HogClient, log: Logger): StoreHook {
  const os = platformOS();
  const attach = (name: string, listen: () => StoreHook | undefined) => {
    try {
      const hook = listen();
      if (hook) log.info(`auto-attribution: hooked ${name}`);
      return hook;
    } catch {
      // installed without its native code: auto-attribution silently off
      return undefined;
    }
  };
  const hooks = [
    attach('react-native-iap', () => hookReactNativeIap(reactNativeIap(), client, os)),
    attach('expo-iap', () => hookExpoIap(expoIap(), client, os)),
  ];
  return {
    renew: () => hooks.forEach((hook) => hook?.renew()),
    stop: () => hooks.forEach((hook) => hook?.stop()),
  };
}

function str(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * True when `value` looks like a compact JWS: three base64url segments with a
 * JSON header (`eyJ` is base64url for `{"`). Play purchase tokens never match.
 */
export function looksLikeJws(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('.');
  return (
    parts.length === 3 &&
    parts[0]!.startsWith('eyJ') &&
    parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))
  );
}

/**
 * Which store a purchase came from. react-native-iap 14+ says so in
 * `platform`; older shapes are told apart by their platform-suffixed fields,
 * then by the JS runtime's `Platform.OS`.
 */
function purchasePlatform(
  purchase: IapPurchase | undefined,
  platformOS: string | undefined
): 'ios' | 'android' | undefined {
  const declared = purchase?.platform?.toLowerCase();
  if (declared === 'ios' || declared === 'android') return declared;
  if (
    str(purchase?.originalTransactionIdentifierIOS) ||
    str(purchase?.jwsRepresentationIos) ||
    str(purchase?.jwsRepresentationIOS) ||
    str(purchase?.verificationResultIOS)
  ) {
    return 'ios';
  }
  if (str(purchase?.purchaseTokenAndroid) || typeof purchase?.autoRenewingAndroid === 'boolean') {
    return 'android';
  }
  if (platformOS === 'ios' || platformOS === 'android') return platformOS;
  if (looksLikeJws(purchase?.purchaseToken)) return 'ios';
  return str(purchase?.purchaseToken) ? 'android' : undefined;
}

/**
 * The id RevenueHog links a purchase by. On iOS, the original transaction id
 * (falling back to the transaction id). On Android, the Play purchase token:
 * stable across renewals and the key Google Play's notifications carry.
 * react-native-iap's Android `transactionId` / `id` is the ORDER id, which
 * changes with every renewal, so it would never join the subscription's
 * events. On iOS with react-native-iap 14+, `purchaseToken` is the JWS, never
 * an id.
 */
export function transactionIdFromPurchase(
  purchase: IapPurchase | undefined,
  platformOS?: string
): string | undefined {
  const fallback = str(purchase?.transactionId) ?? str(purchase?.id);
  if (purchasePlatform(purchase, platformOS) === 'android') {
    return str(purchase?.purchaseToken) ?? str(purchase?.purchaseTokenAndroid) ?? fallback;
  }
  return str(purchase?.originalTransactionIdentifierIOS) ?? fallback;
}

/**
 * StoreKit 2 signed transaction from a react-native-iap purchase (iOS only).
 * Prefers the dedicated JWS fields of react-native-iap 13; on 14+ the JWS is
 * the unified `purchaseToken`. Anything that does not look like a JWS is
 * ignored.
 */
export function jwsFromPurchase(
  purchase: IapPurchase | undefined,
  platformOS?: string
): string | undefined {
  for (const candidate of [
    purchase?.jwsRepresentationIos,
    purchase?.jwsRepresentationIOS,
    purchase?.verificationResultIOS,
  ]) {
    if (looksLikeJws(candidate)) return candidate;
  }
  if (purchasePlatform(purchase, platformOS) !== 'ios') return undefined;
  return looksLikeJws(purchase?.purchaseToken) ? purchase!.purchaseToken! : undefined;
}

/** The state of one subscription, for the churn survey. */
export interface Renewal {
  originalId: string;
  productId?: string;
  willAutoRenew: boolean;
}

/**
 * Android only: auto-renew state of the user's current subscriptions, from
 * `getAvailablePurchases()` of whichever store library is installed. Empty on
 * iOS, where neither exposes renewal info. They must not even be asked there:
 * react-native-iap 12 and 13 answer by restoring purchases, which can prompt
 * for the App Store password.
 *
 * expo-iap answers with an empty list until the app has connected to the store
 * itself, so `usesExpoIapOnAndroid` says when asking again later is worth it.
 */
export async function tryReadAndroidRenewals(): Promise<Renewal[]> {
  if (platformOS() !== 'android') return [];
  const read = async (iap: ReactNativeIap | ExpoIap | undefined): Promise<Renewal[]> => {
    try {
      return renewalsFromPurchases((await iap?.getAvailablePurchases?.()) ?? []);
    } catch {
      return [];
    }
  };
  return [...(await read(reactNativeIap())), ...(await read(expoIap()))];
}

export function usesExpoIapOnAndroid(): boolean {
  return platformOS() === 'android' && typeof expoIap()?.getAvailablePurchases === 'function';
}

/** Purchases carrying `autoRenewingAndroid` become renewal states. */
export function renewalsFromPurchases(purchases: unknown[]): Renewal[] {
  const out: Renewal[] = [];
  for (const p of Array.isArray(purchases) ? purchases : []) {
    if (!p || typeof p !== 'object') continue;
    const row = p as IapPurchase;
    // autoRenewingAndroid is still set by the newest versions; isAutoRenewing
    // is the unified fallback, trusted only on a purchase marked Android.
    const willAutoRenew =
      typeof row.autoRenewingAndroid === 'boolean'
        ? row.autoRenewingAndroid
        : row.platform?.toLowerCase() === 'android' && typeof row.isAutoRenewing === 'boolean'
          ? row.isAutoRenewing
          : undefined;
    if (willAutoRenew === undefined || isOneTime(row)) continue;
    const id = str(row.purchaseToken) ?? str(row.purchaseTokenAndroid);
    if (!id) continue;
    out.push({ originalId: id, productId: str(row.productId), willAutoRenew });
  }
  return out;
}

/**
 * Since react-native-iap 14, and in expo-iap, a one-time purchase says
 * `autoRenewingAndroid: false` as well, just like a cancelled subscription.
 * Play's own text tells them apart: only a subscription has `autoRenewing`.
 */
function isOneTime(row: IapPurchase): boolean {
  try {
    const play = JSON.parse(row.dataAndroid ?? row.transactionReceipt ?? '') as unknown;
    return typeof play === 'object' && play !== null && !('autoRenewing' in play);
  } catch {
    return false;
  }
}
