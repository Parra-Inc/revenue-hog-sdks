/**
 * Calls back each time the app returns to the foreground. An app left in the
 * background overnight is resumed, not relaunched, so the open ping sent at
 * `configure()` alone would miss the next day.
 */

/** The slice of react-native's `AppState` this needs. */
export interface AppStateLike {
  currentState?: string | null;
  addEventListener?: (
    type: 'change',
    listener: (state: string) => void
  ) => { remove?: () => void } | undefined | void;
}

/**
 * Subscribes `onActive` to `appState` changes to `'active'`. Returns an
 * unsubscribe function, or undefined when there is nothing to subscribe to.
 * A throwing listener never reaches the host app.
 */
export function hookForeground(
  appState: AppStateLike | undefined,
  onActive: () => void
): (() => void) | undefined {
  if (typeof appState?.addEventListener !== 'function') return undefined;
  const subscription = appState.addEventListener('change', (state) => {
    if (state !== 'active') return;
    try {
      onActive();
    } catch {
      // never let the ping break the host app
    }
  });
  return () => {
    try {
      subscription?.remove?.();
    } catch {
      // ignore
    }
  };
}

/** `hookForeground` on react-native's own AppState. Inert outside React Native. */
export function tryHookAppState(onActive: () => void): (() => void) | undefined {
  try {
    const rn = require('react-native') as { AppState?: AppStateLike } | undefined;
    return hookForeground(rn?.AppState, onActive);
  } catch {
    // not running inside react-native (tests, node)
    return undefined;
  }
}

/**
 * True when the app was started without the person opening it: an iOS
 * background launch (background fetch, a silent push) or an Android headless
 * task. Only `'background'` counts; an unknown state is treated as a
 * foreground launch so an app that is already open never misses its ping.
 */
export function launchedInBackground(appState: AppStateLike | undefined): boolean {
  return appState?.currentState === 'background';
}

/** `launchedInBackground` on react-native's own AppState. False outside React Native. */
export function tryLaunchedInBackground(): boolean {
  try {
    const rn = require('react-native') as { AppState?: AppStateLike } | undefined;
    return launchedInBackground(rn?.AppState);
  } catch {
    return false;
  }
}
