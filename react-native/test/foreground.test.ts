import { describe, expect, it, vi } from 'vitest';
import {
  hookForeground,
  launchedInBackground,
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

describe('hookForeground', () => {
  it('fires on active only, and stops after unsubscribe', () => {
    const { appState, emit, listeners } = fakeAppState();
    const onActive = vi.fn();
    const unhook = hookForeground(appState, onActive);
    emit('background');
    emit('inactive');
    expect(onActive).not.toHaveBeenCalled();
    emit('active');
    emit('active');
    expect(onActive).toHaveBeenCalledTimes(2);
    unhook?.();
    expect(listeners.size).toBe(0);
  });

  it('never lets a throwing callback reach the host app', () => {
    const { appState, emit } = fakeAppState();
    hookForeground(appState, () => {
      throw new Error('boom');
    });
    expect(() => emit('active')).not.toThrow();
  });

  it('is inert without an AppState, and outside React Native', () => {
    expect(hookForeground(undefined, () => {})).toBeUndefined();
    expect(hookForeground({}, () => {})).toBeUndefined();
    expect(tryHookAppState(() => {})).toBeUndefined();
  });

  it('sends the open on the first foreground of a new UTC day, and only then', async () => {
    const transport = mockFetch();
    let now = Date.UTC(2026, 11, 14, 23, 50);
    const { client } = makeClient(transport, {}, memoryStorage(), () => now);
    const { appState, emit } = fakeAppState();
    const pending: Promise<void>[] = [];
    hookForeground(appState, () => pending.push(client.sendDailyOpen()));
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
