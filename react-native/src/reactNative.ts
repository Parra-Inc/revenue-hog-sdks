/**
 * The parts of `react-native` that more than one file needs. It is looked up
 * when it is used, because the SDK also loads without it (tests, node).
 */

/** What a call that adds a listener returns. */
export interface Subscription {
  remove?: () => void;
}

/** Ends a subscription, whatever the library behind it thinks of that. */
export function removing(subscription: Subscription | undefined): () => void {
  return () => {
    try {
      subscription?.remove?.();
    } catch {
      // ignore
    }
  };
}

/** The slice of `DeviceEventEmitter` the SDK uses. Every native module sends its events through it. */
export interface DeviceEvents {
  addListener?: (event: string, listener: (payload: unknown) => void) => Subscription;
}

/** `DeviceEventEmitter`, or undefined outside React Native. */
export function deviceEvents(): DeviceEvents | undefined {
  try {
    const rn = require('react-native') as { DeviceEventEmitter?: DeviceEvents } | undefined;
    return rn?.DeviceEventEmitter;
  } catch {
    return undefined;
  }
}

/** `Platform.OS`, or undefined outside React Native. */
export function platformOS(): string | undefined {
  try {
    const rn = require('react-native') as { Platform?: { OS?: string } } | undefined;
    return rn?.Platform?.OS;
  } catch {
    return undefined;
  }
}

/** A native module by its name, in the old architecture and the new one. Undefined when this build has none. */
export function nativeModule(name: string): unknown {
  try {
    const rn = require('react-native') as
      | {
          TurboModuleRegistry?: { get?: (name: string) => unknown };
          NativeModules?: Record<string, unknown>;
        }
      | undefined;
    return rn?.TurboModuleRegistry?.get?.(name) ?? rn?.NativeModules?.[name] ?? undefined;
  } catch {
    return undefined;
  }
}

/** The slice of `Linking` the SDK uses. */
export interface Linking {
  getInitialURL?: () => Promise<string | null>;
  addEventListener?: (type: 'url', listener: (event: { url?: unknown }) => void) => Subscription;
}

/**
 * `Linking`, or undefined where there is none. On iOS it throws as soon as it is
 * loaded without its native code, and Metro reports that as a fatal error even
 * inside try/catch, so that code is looked up first.
 */
export function linking(): Linking | undefined {
  if (platformOS() === 'ios' && !nativeModule('LinkingManager')) return undefined;
  try {
    const rn = require('react-native') as { Linking?: Linking } | undefined;
    return rn?.Linking;
  } catch {
    return undefined;
  }
}
