import { describe, expect, it, vi } from 'vitest';
import {
  hookAppState,
  launchedInBackground,
  msUntilNextUtcDay,
  ROLLOVER_MIN_DELAY_MS,
  ROLLOVER_SPREAD_MS,
  scheduleDayRollover,
  tryHookAppState,
  tryLaunchedInBackground,
  type AppStateLike,
} from '../src/foreground';
import { memoryStorage } from '../src/storage';
import { makeClient, mockFetch } from './helpers';

function fakeAppState() {
  const listeners = new Set<(state: string) => void>();
  const appState: AppStateLike = {
    addEventListener: (_type, listener) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  };
  return { appState, emit: (state: string) => listeners.forEach((l) => l(state)), listeners };
}

describe('hookAppState', () => {
  it('passes every change on, and stops after unsubscribe', () => {
    const { appState, emit, listeners } = fakeAppState();
    const onChange = vi.fn();
    const unhook = hookAppState(appState, onChange);
    emit('inactive');
    emit('background');
    emit('active');
    expect(onChange.mock.calls).toEqual([['inactive'], ['background'], ['active']]);
    unhook?.();
    expect(listeners.size).toBe(0);
  });

  it('never lets a throwing callback reach the host app', () => {
    const { appState, emit } = fakeAppState();
    hookAppState(appState, () => {
      throw new Error('boom');
    });
    expect(() => emit('active')).not.toThrow();
  });

  it('is inert without an AppState, and outside React Native', () => {
    expect(hookAppState(undefined, () => {})).toBeUndefined();
    expect(hookAppState({}, () => {})).toBeUndefined();
    expect(tryHookAppState(() => {})).toBeUndefined();
  });

  it('sends the open on the first foreground of a new UTC day, and only then', async () => {
    const transport = mockFetch();
    let now = Date.UTC(2026, 11, 14, 23, 50);
    const { client } = makeClient(transport, {}, memoryStorage(), () => now);
    const { appState, emit } = fakeAppState();
    const pending: Promise<void>[] = [];
    hookAppState(appState, (state) => {
      if (state === 'active') pending.push(client.sendDailyOpen());
    });
    const opens = () => transport.requests.filter((r) => r.url.endsWith('/api/sdk/v1/open')).length;

    await client.sendDailyOpen(); // launch
    emit('active'); // same day
    await Promise.all(pending);
    expect(opens()).toBe(1);

    now += 20 * 60 * 1000; // past UTC midnight, app never relaunched
    emit('active');
    emit('active');
    await Promise.all(pending);
    expect(opens()).toBe(2);
  });
});

describe('launchedInBackground', () => {
  it('is true only for a background launch', () => {
    expect(launchedInBackground({ currentState: 'background' })).toBe(true);
    expect(launchedInBackground({ currentState: 'active' })).toBe(false);
    expect(launchedInBackground({ currentState: 'inactive' })).toBe(false);
    expect(launchedInBackground({ currentState: 'unknown' })).toBe(false);
    expect(launchedInBackground({})).toBe(false);
    expect(launchedInBackground(undefined)).toBe(false);
  });

  it('is false outside React Native', () => {
    expect(tryLaunchedInBackground()).toBe(false);
  });
});

describe('day rollover', () => {
  const NOON = Date.UTC(2026, 11, 11, 12, 0, 0);
  const DAY = 86_400_000;

  function fakeClock(start: number, random = 0) {
    let now = start;
    let pending: { fn: () => void; at: number } | undefined;
    return {
      clock: {
        now: () => now,
        random: () => random,
        setTimeout: (fn: () => void, ms: number) => {
          pending = { fn, at: now + ms };
          return pending;
        },
        clearTimeout: () => {
          pending = undefined;
        },
      },
      /** Runs the armed timer at the time it was set for. */
      fire: () => {
        const p = pending;
        if (!p) return false;
        pending = undefined;
        now = p.at;
        p.fn();
        return true;
      },
      at: () => pending?.at,
    };
  }

  it('measures the time left in the UTC day', () => {
    expect(msUntilNextUtcDay(NOON)).toBe(DAY / 2);
    expect(msUntilNextUtcDay(Date.UTC(2026, 11, 11, 23, 59, 59))).toBe(1000);
    expect(msUntilNextUtcDay(Date.UTC(2026, 11, 12))).toBe(DAY);
  });

  it('pings just after each UTC midnight while the app is in the foreground', () => {
    const { clock, fire, at } = fakeClock(NOON);
    const onNewDay = vi.fn();
    scheduleDayRollover(onNewDay, () => true, clock);
    expect(at()).toBe(Date.UTC(2026, 11, 12) + ROLLOVER_MIN_DELAY_MS);
    fire();
    expect(onNewDay).toHaveBeenCalledTimes(1);
    // Armed again for the following midnight.
    expect(at()).toBe(Date.UTC(2026, 11, 13) + ROLLOVER_MIN_DELAY_MS);
    fire();
    expect(onNewDay).toHaveBeenCalledTimes(2);
  });

  it('spreads the ping over the minutes after midnight', () => {
    const { clock, at } = fakeClock(NOON, 0.5);
    scheduleDayRollover(vi.fn(), () => true, clock);
    expect(at()).toBe(Date.UTC(2026, 11, 12) + ROLLOVER_MIN_DELAY_MS + ROLLOVER_SPREAD_MS / 2);
  });

  it('stays quiet in the background but keeps watching', () => {
    const { clock, fire, at } = fakeClock(NOON);
    const onNewDay = vi.fn();
    let active = false;
    scheduleDayRollover(onNewDay, () => active, clock);
    fire();
    expect(onNewDay).not.toHaveBeenCalled();
    active = true;
    fire();
    expect(onNewDay).toHaveBeenCalledTimes(1);
    expect(at()).toBeDefined();
  });

  it('waits at least a minute and little more than a day, whatever the clock says', () => {
    const odd = [0, -1, Date.UTC(1969, 11, 31, 23, 59, 59, 999), NOON, Date.UTC(2099, 0, 1)];
    for (const now of odd) {
      const { clock, at } = fakeClock(now, 0.999);
      scheduleDayRollover(vi.fn(), () => true, clock);
      const delay = at()! - now;
      expect(delay).toBeGreaterThanOrEqual(ROLLOVER_MIN_DELAY_MS);
      expect(delay).toBeLessThanOrEqual(DAY + ROLLOVER_MIN_DELAY_MS + ROLLOVER_SPREAD_MS);
    }
  });

  it('stops, and survives a throwing callback', () => {
    const { clock, fire, at } = fakeClock(NOON);
    const stop = scheduleDayRollover(
      () => {
        throw new Error('boom');
      },
      () => true,
      clock
    );
    expect(() => fire()).not.toThrow();
    expect(at()).toBeDefined();
    stop();
    expect(fire()).toBe(false);
  });
});

