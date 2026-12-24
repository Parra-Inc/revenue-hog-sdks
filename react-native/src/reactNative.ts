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
