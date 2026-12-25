/**
 * The SDK header and the device and app context the daily open ping
 * carries. Nothing here is an identifier: no IDFA, no fingerprinting.
 */
import type { AttestModule } from './attestation';
import type { FetchLike } from './types';
import { SDK_VERSION } from './version';

export const SDK_HEADER = 'X-RevenueHog-SDK';
export const SDK_HEADER_VALUE = `react-native/${SDK_VERSION}`;

/** Wraps fetch so every request, attestation included, carries the SDK header. */
export function withSdkHeader(fetchFn: FetchLike): FetchLike {
  return (url, init) =>
    fetchFn(url, { ...init, headers: { ...init.headers, [SDK_HEADER]: SDK_HEADER_VALUE } });
}

/** What the native module reads; each field is omitted when unknown. */
export interface NativeDeviceContext {
  /** CFBundleVersion / versionCode. */
  buildNumber?: string;
  /** iOS only: the App Store storefront country (alpha-3, "USA"). */
  storefront?: string;
  /** The app's resolved UI language. */
  appLanguage?: string;
  /** `authorized` | `denied` | `notDetermined` | `provisional` | `ephemeral`. */
  pushPermission?: string;
  /** `phone` | `tablet` | `mac` | `vision` | `tv` | `watch` | `foldable` | `desktop`. */
  deviceClass?: string;
  /** iOS: `app_store` | `testflight` | `xcode`. Android: the installer package, or `sideload`. */
  installSource?: string;
}

const NATIVE_KEYS = [
  'buildNumber',
  'storefront',
  'appLanguage',
  'pushPermission',
  'deviceClass',
  'installSource',
] as const;

/** A trimmed non-empty string, else undefined: the ping never sends an empty value. */
export function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Keeps the known string fields of whatever the native module resolved. */
export function sanitizeNativeContext(raw: unknown): NativeDeviceContext {
  const out: NativeDeviceContext = {};
  if (!raw || typeof raw !== 'object') return out;
  const source = raw as Record<string, unknown>;
  for (const key of NATIVE_KEYS) {
    const value = nonEmpty(source[key]);
    if (value) out[key] = value;
  }
  return out;
}

/** What `read` resolves, or undefined when it fails or takes longer than `timeoutMs`. */
export async function withDeadline<T>(
  read: () => Promise<T>,
  timeoutMs: number
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads the native context with a deadline. A binary without the module
 * (Expo Go, a build from before 0.8.0), a rejection or a slow read all give
 * an empty context, never a delayed or failed ping.
 */
export async function readNativeContext(
  module: AttestModule | undefined,
  timeoutMs: number
): Promise<NativeDeviceContext> {
  const read = module?.getDeviceContext;
  if (typeof read !== 'function') return {};
  return sanitizeNativeContext(await withDeadline(() => read.call(module), timeoutMs));
}

interface ReactNativeVersion {
  major?: number;
  minor?: number;
  patch?: number;
  prerelease?: string | number | null;
}

/**
 * `react-native/0.79.2`, plus ` expo/54.0.0` when the app runs on Expo.
 * Undefined when the React Native version is unknown.
 */
export function frameworkString(
  rn: ReactNativeVersion | null | undefined,
  expoSdk?: string | null
): string | undefined {
  if (!rn || typeof rn.major !== 'number' || typeof rn.minor !== 'number') return undefined;
  const patch = typeof rn.patch === 'number' ? rn.patch : 0;
  const pre = rn.prerelease != null && rn.prerelease !== '' ? `-${rn.prerelease}` : '';
  const tokens = [`react-native/${rn.major}.${rn.minor}.${patch}${pre}`];
  const expo = nonEmpty(expoSdk);
  if (expo) tokens.push(`expo/${expo}`);
  return tokens.join(' ');
}

/** Context JavaScript can read itself, fresh for each ping. */
export interface RuntimeContext {
  /** IANA time zone id. */
  timeZone?: string;
  /** See `frameworkString`. */
  framework?: string;
}

export function detectRuntimeContext(): RuntimeContext {
  const out: RuntimeContext = {};
  try {
    const zone = nonEmpty(Intl.DateTimeFormat().resolvedOptions().timeZone);
    if (zone) out.timeZone = zone;
  } catch {
    // hermes without Intl
  }
  let rn: ReactNativeVersion | undefined;
  try {
    const mod = require('react-native') as
      | { Platform?: { constants?: { reactNativeVersion?: ReactNativeVersion } } }
      | undefined;
    rn = mod?.Platform?.constants?.reactNativeVersion;
  } catch {
    // not running inside react-native (tests, node)
  }
  let expo: string | undefined;
  try {
    const mod = require('expo-constants') as
      | {
          default?: { expoConfig?: { sdkVersion?: string } | null; expoVersion?: string | null };
          expoConfig?: { sdkVersion?: string } | null;
        }
      | undefined;
    const constants = mod?.default ?? mod;
    expo = nonEmpty(constants?.expoConfig?.sdkVersion) ?? nonEmpty(mod?.default?.expoVersion);
  } catch {
    // not an Expo app
  }
  const framework = frameworkString(rn, expo);
  if (framework) out.framework = framework;
  return out;
}
