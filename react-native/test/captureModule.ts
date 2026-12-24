import type { AttestModule } from '../src/attestation';
import { APP_STATE_EVENT, SEEN_EVENT, STATUSES_EVENT } from '../src/capture';
import { fakeAttest } from './helpers';
import { deviceEvents } from './storeLibraries';

/** Stands in for the part of the native module that watches the system. */
export function captureModule(events = deviceEvents()) {
  const calls: unknown[][] = [];
  /** Whether it listens to the app, and what it finds when it begins to. */
  const app = { followed: false, state: 'active' };
  const moved = (state: string, at: number = Date.now()) => {
    if (app.followed) events.emit(APP_STATE_EVENT, { state, at });
  };
  const attest = fakeAttest();
  attest.simulator = true; // no enrollment, so no requests that have nothing to do with this
  const module: AttestModule = {
    ...attest,
    automaticEventsSupported: async () => true,
    startAutomaticEvents: (names, methodWrapping, statuses) => {
      calls.push(['start', names, methodWrapping, statuses]);
      const before = app.followed;
      app.followed = names.includes('rh_session');
      // From another thread, so never before this call returns.
      if (!before) queueMicrotask(() => moved(app.state));
    },
    stopAutomaticEvents: () => {
      calls.push(['stop']);
      app.followed = false;
    },
    reviewPromptRequested: () => void calls.push(['reviewPromptRequested']),
  };
  return {
    module,
    events,
    /** Every call to the module that has to do with watching, in order. */
    calls,
    /** The names it was told to watch for last. */
    names: () => (calls.filter(([call]) => call === 'start').at(-1)?.[1] ?? []) as string[],
    /** The module saw something. */
    see: (name: string, properties: object = {}, at: number = Date.now()) =>
      events.emit(SEEN_EVENT, { name, properties, at }),
    /** The module found permissions that differ from what it knew. */
    found: (statuses: unknown) => events.emit(STATUSES_EVENT, statuses),
    app,
    /** Android: the app was left (`background`) or came back (`active`). */
    moved,
    /** How many listeners hear the module. */
    listeners: () =>
      events.count(SEEN_EVENT) + events.count(STATUSES_EVENT) + events.count(APP_STATE_EVENT),
  };
}
