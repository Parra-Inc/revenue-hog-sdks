/**
 * What AppState tells the SDK. An app left in the background overnight is
 * resumed, not relaunched, so the open ping sent at `configure()` alone would
 * miss the next day.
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
 * Subscribes `onChange` to every change of `appState`. Returns an unsubscribe
 * function, or undefined when there is nothing to subscribe to. A throwing
 * listener never reaches the host app.
 */
export function hookAppState(
  appState: AppStateLike | undefined,
  onChange: (state: string) => void
): (() => void) | undefined {
  if (typeof appState?.addEventListener !== 'function') return undefined;
  const subscription = appState.addEventListener('change', (state) => {
    try {
      onChange(state);
    } catch {
      // never let our part break the host app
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

/** `hookAppState` on react-native's own AppState. Inert outside React Native. */
export function tryHookAppState(onChange: (state: string) => void): (() => void) | undefined {
  try {
    const rn = require('react-native') as { AppState?: AppStateLike } | undefined;
    return hookAppState(rn?.AppState, onChange);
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

/** Whether somebody can see the app right now. True when nobody knows. */
export function appIsActive(): boolean {
  try {
    const rn = require('react-native') as { AppState?: AppStateLike } | undefined;
    const state = rn?.AppState?.currentState;
    return state !== 'background' && state !== 'inactive';
  } catch {
    return true;
  }
}

const DAY_MS = 86_400_000;

/** Milliseconds from `now` until the next UTC day begins. */
export function msUntilNextUtcDay(now: number): number {
  return DAY_MS - (((now % DAY_MS) + DAY_MS) % DAY_MS);
}

/**
 * How long after UTC midnight the rollover ping goes out: at least a minute,
 * so a device clock running slightly fast still lands on the server's new
 * day, spread over four more so every open app does not ping at once.
 */
export const ROLLOVER_MIN_DELAY_MS = 60_000;
export const ROLLOVER_SPREAD_MS = 240_000;

/** The clock and timers `scheduleDayRollover` runs on, injectable for tests. */
export interface RolloverClock {
  now: () => number;
  random: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const systemClock: RolloverClock = {
  now: () => Date.now(),
  random: () => Math.random(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Calls `onNewDay` shortly after each UTC midnight if the app is in the
 * foreground then. A session that runs across midnight never returns from
 * the background, so without this the person would count on the first day
 * only (UTC midnight is late afternoon in the Americas). Returns a stop
 * function. A throwing callback never reaches the host app.
 */
export function scheduleDayRollover(
  onNewDay: () => void,
  isActive: () => boolean,
  clock: RolloverClock = systemClock
): () => void {
  let handle: unknown;
  let stopped = false;
  const arm = () => {
    const delay =
      msUntilNextUtcDay(clock.now()) +
      ROLLOVER_MIN_DELAY_MS +
      Math.floor(clock.random() * ROLLOVER_SPREAD_MS);
    handle = clock.setTimeout(() => {
      if (stopped) return;
      try {
        if (isActive()) onNewDay();
      } catch {
        // never let the ping break the host app
      }
      arm();
    }, delay);
  };
  arm();
  return () => {
    stopped = true;
    try {
      clock.clearTimeout(handle);
    } catch {
      // ignore
    }
  };
}

/** `scheduleDayRollover` on react-native's own AppState. Inert outside React Native. */
export function tryStartDayRollover(onNewDay: () => void): (() => void) | undefined {
  try {
    const rn = require('react-native') as { AppState?: AppStateLike } | undefined;
    const appState = rn?.AppState;
    if (!appState) return undefined;
    return scheduleDayRollover(onNewDay, () => appState.currentState === 'active');
  } catch {
    // not running inside react-native (tests, node)
    return undefined;
  }
}

