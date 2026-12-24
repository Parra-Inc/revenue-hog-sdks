import { afterEach, describe, expect, it } from 'vitest';
import {
  AutomaticEvent,
  AutomaticEventGate,
  isAutomatic,
  isSupportedPlatform,
  trySupportedPlatform,
  type AutomaticEventName,
  type GateDeps,
} from '../src/automaticEvents';
import { memoryStorage } from '../src/storage';
import type { StorageAdapter } from '../src/types';
import { installModules } from './modules';

const NOON = Date.UTC(2026, 11, 24, 12, 0, 0);
const KEY = 'rh_auto_events';

const NAMES: Record<AutomaticEvent, string[]> = {
  reviewPrompt: [
    'rh_review_prompt_shown',
    'rh_review_prompt_closed',
    'rh_review_prompt_not_shown',
    'rh_review_page_opened',
  ],
  sessions: ['rh_session'],
  permissions: ['rh_permission_answered'],
  purchases: [
    'rh_purchase_started',
    'rh_purchase_cancelled',
    'rh_purchase_failed',
    'rh_restore_finished',
  ],
  manageSubscription: ['rh_manage_subscription_opened'],
  sharing: ['rh_shared'],
  screenshots: ['rh_screenshot_taken'],
};
const ALL_NAMES = Object.values(NAMES).flat();

function setup(deps: Partial<GateDeps> = {}) {
  const clock = { now: NOON };
  const storage = deps.storage ?? memoryStorage();
  const gate = (more: Partial<GateDeps> = {}) =>
    new AutomaticEventGate({
      storage,
      now: () => clock.now,
      supported: async () => true,
      ...deps,
      ...more,
    });
  return { clock, storage, gate };
}

const allowed = (gate: AutomaticEventGate) => ALL_NAMES.filter((name) => gate.allows(name));

describe('AutomaticEvent', () => {
  it('records every group unless the app says otherwise', () => {
    expect(AutomaticEvent.standard).toEqual(Object.keys(NAMES));
  });

  it('cannot be changed by accident', () => {
    expect(() => (AutomaticEvent.standard as string[]).push('everything')).toThrow();
  });
});

describe('AutomaticEventGate: the options in configure()', () => {
  it('allows all events of the standard set by default', async () => {
    const gate = setup().gate();
    await gate.load();
    expect(allowed(gate)).toEqual(ALL_NAMES);
  });

  it.each(Object.keys(NAMES) as AutomaticEvent[])('allows only %s when that is asked for', async (group) => {
    const gate = setup().gate({ events: [group] });
    await gate.load();
    expect(allowed(gate)).toEqual(NAMES[group]);
    expect(gate.configures(group)).toBe(true);
    expect(gate.configures(group === 'sessions' ? 'sharing' : 'sessions')).toBe(false);
  });

  it('allows nothing with enableAutomaticEvents: false, an empty list or unknown groups', async () => {
    const none: Partial<GateDeps>[] = [
      { enabled: false },
      { enabled: false, events: ['sessions'] },
      { events: [] },
      { events: ['everything' as AutomaticEvent] },
    ];
    for (const deps of none) {
      const gate = setup().gate(deps);
      await gate.load();
      expect(allowed(gate)).toEqual([]);
    }
  });

  it('setEnabled(true) does not switch on what the options leave out', async () => {
    const gate = setup().gate({ enabled: false });
    await gate.setEnabled(true);
    expect(allowed(gate)).toEqual([]);
  });

  it('allows nothing on a device that is not a phone or tablet', async () => {
    const gate = setup().gate({ supported: async () => false });
    await gate.load();
    expect(allowed(gate)).toEqual([]);
    expect(await gate.admit('rh_shared', NOON)).toBe(false);
  });

  it('never allows a name that is not in the list', async () => {
    const gate = setup().gate();
    await gate.load();
    expect(gate.allows('rh_something_else')).toBe(false);
    expect(gate.allows('onboarding_step')).toBe(false);
    expect(isAutomatic('rh_something_else')).toBe(true);
    expect(isAutomatic('onboarding_step')).toBe(false);
    expect(isAutomatic(undefined)).toBe(false);
  });
});

describe('AutomaticEventGate: the switch at run time', () => {
  it('holds from the moment it is called, before it is stored', async () => {
    const { gate, storage } = setup();
    const only = gate();
    await only.load();
    expect(allowed(only)).toEqual(ALL_NAMES);
    const stored = only.setEnabled(false);
    expect(allowed(only)).toEqual([]);
    expect(await storage.getItem(KEY)).toBeNull();
    await stored;
    expect(await storage.getItem(KEY)).toBe('{"off":true}');
  });

  it('is remembered by the next launch, until it is switched on again', async () => {
    const { gate, storage } = setup();
    await gate().setEnabled(false);
    const second = gate();
    await second.load();
    expect(allowed(second)).toEqual([]);
    await second.setEnabled(true);
    expect(allowed(second)).toEqual(ALL_NAMES);
    const third = gate();
    await third.load();
    expect(allowed(third)).toEqual(ALL_NAMES);
    expect(JSON.parse((await storage.getItem(KEY))!)).toEqual({});
  });

  it('is seen by a second configure() that follows at once', async () => {
    // Slow, like a secure store, so the second gate asks before the write is through.
    const base = memoryStorage();
    const pause = () => new Promise((resolve) => setTimeout(resolve, 2));
    const { gate } = setup({
      storage: {
        getItem: async (k) => (await pause(), base.getItem(k)),
        setItem: async (k, v) => (await pause(), base.setItem(k, v)),
        removeItem: async (k) => (await pause(), base.removeItem(k)),
      },
    });
    const first = gate();
    void first.load();
    void first.setEnabled(false);
    first.stop();
    const second = gate();
    await second.load();
    expect(allowed(second)).toEqual([]);
  });

  it('holds for this launch when it cannot be stored', async () => {
    const base = memoryStorage();
    const { gate } = setup({
      storage: { ...base, setItem: async () => Promise.reject(new Error('disk full')) },
    });
    const only = gate();
    await expect(only.setEnabled(false)).resolves.toBeUndefined();
    expect(allowed(only)).toEqual([]);
  });
});

describe('AutomaticEventGate: the switches of the server', () => {
  it('leaves out single names, sessions and everything', async () => {
    const gate = setup().gate();
    expect(await gate.serverSaid(['rh_shared', 'rh_session'])).toBe(true);
    expect(allowed(gate)).toEqual(ALL_NAMES.filter((n) => n !== 'rh_shared' && n !== 'rh_session'));
    expect(await gate.serverSaid(['*'])).toBe(true);
    expect(allowed(gate)).toEqual([]);
  });

  it('remembers the list, and an empty one switches everything back on', async () => {
    const { gate } = setup();
    await gate().serverSaid(['rh_screenshot_taken']);
    const second = gate();
    await second.load();
    expect(second.allows('rh_screenshot_taken')).toBe(false);
    expect(second.allows('rh_shared')).toBe(true);
    expect(await second.serverSaid([])).toBe(true);
    const third = gate();
    await third.load();
    expect(allowed(third)).toEqual(ALL_NAMES);
  });

  it('an answer without the list, or with something else, changes nothing', async () => {
    const gate = setup().gate();
    await gate.serverSaid(['rh_shared']);
    for (const answer of [undefined, null, 'rh_session', { rh_session: true }, 0]) {
      expect(await gate.serverSaid(answer)).toBe(false);
    }
    expect(gate.allows('rh_shared')).toBe(false);
    expect(gate.allows('rh_session')).toBe(true);
  });

  it('writes only when the list changed, and nothing it does not know', async () => {
    const base = memoryStorage();
    let writes = 0;
    const { gate } = setup({
      storage: { ...base, setItem: async (k, v) => (writes++, base.setItem(k, v)) },
    });
    const only = gate();
    expect(await only.serverSaid([])).toBe(false);
    expect(await only.serverSaid(['rh_of_a_later_version', 7])).toBe(false);
    expect(writes).toBe(0);
    expect(await only.serverSaid(['rh_shared', 'rh_session'])).toBe(true);
    expect(await only.serverSaid(['rh_session', 'rh_shared', 'rh_of_a_later_version'])).toBe(false);
    expect(writes).toBe(1);
    expect(await base.getItem(KEY)).toBe('{"server":["rh_session","rh_shared"]}');
  });

  it('cannot switch on what the person switched off', async () => {
    const gate = setup().gate();
    await gate.setEnabled(false);
    await gate.serverSaid(['rh_shared']);
    await gate.serverSaid([]);
    expect(allowed(gate)).toEqual([]);
  });
});

describe('AutomaticEventGate: limits', () => {
  it('admits 50 of one name per UTC day, across launches', async () => {
    const { gate, clock } = setup();
    const admit = async (g: AutomaticEventGate, name: AutomaticEventName, times: number) => {
      let admitted = 0;
      for (let i = 0; i < times; i++) if (await g.admit(name, clock.now)) admitted++;
      return admitted;
    };
    expect(await admit(gate(), 'rh_screenshot_taken', 30)).toBe(30);
    const relaunched = gate();
    expect(await admit(relaunched, 'rh_screenshot_taken', 30)).toBe(20);
    expect(await admit(relaunched, 'rh_shared', 1)).toBe(1); // counted by itself
    clock.now = Date.UTC(2026, 11, 25, 0, 0, 0);
    expect(await admit(relaunched, 'rh_screenshot_taken', 60)).toBe(50);
  });

  it.each(['rh_manage_subscription_opened', 'rh_review_page_opened'] as const)(
    'counts %s once within 5 seconds',
    async (name) => {
      const gate = setup().gate();
      expect(await gate.admit(name, NOON)).toBe(true);
      expect(await gate.admit(name, NOON + 4999)).toBe(false);
      expect(await gate.admit(name, NOON + 5000)).toBe(true);
      // The clock was set back: that must not keep new ones out for an hour.
      expect(await gate.admit(name, NOON - 3_600_000)).toBe(true);
    }
  );

  it('counts other events as often as they happen', async () => {
    const gate = setup().gate();
    expect(await gate.admit('rh_shared', NOON)).toBe(true);
    expect(await gate.admit('rh_shared', NOON)).toBe(true);
    expect(await gate.admit('rh_manage_subscription_opened', NOON)).toBe(true);
    expect(await gate.admit('rh_review_page_opened', NOON)).toBe(true);
  });

  it('does not count what it refuses', async () => {
    const { gate, storage } = setup();
    const only = gate();
    await only.setEnabled(false);
    await only.admit('rh_shared', NOON);
    expect(JSON.parse((await storage.getItem(KEY))!)).toEqual({ off: true });
  });
});

describe('AutomaticEventGate: storage', () => {
  function locked(base: StorageAdapter) {
    const state = { locked: true };
    const storage: StorageAdapter = {
      ...base,
      getItem: async (k) => {
        if (state.locked) throw new Error('errSecInteractionNotAllowed');
        return base.getItem(k);
      },
    };
    return { state, storage };
  }

  it('allows nothing while storage cannot be read, and reads again later', async () => {
    const { state, storage } = locked(memoryStorage());
    const gate = setup().gate({ storage });
    await expect(gate.load()).resolves.toBeUndefined();
    expect(allowed(gate)).toEqual([]);
    expect(await gate.admit('rh_shared', NOON)).toBe(false);
    state.locked = false;
    expect(await gate.admit('rh_shared', NOON)).toBe(true);
  });

  it('a no from this launch is certain, also while storage cannot be read', async () => {
    const { storage } = locked(memoryStorage());
    const gate = setup().gate({ storage });
    await gate.load();
    expect(gate.forbids('rh_shared')).toBe(false); // nobody knows yet
    void gate.setEnabled(false);
    expect(gate.forbids('rh_shared')).toBe(true);
  });

  it('never writes over a no that it could not read', async () => {
    const base = memoryStorage();
    await base.setItem(KEY, '{"off":true}');
    const { state, storage } = locked(base);
    const gate = setup().gate({ storage });
    expect(await gate.serverSaid(['rh_shared'])).toBe(false);
    await gate.admit('rh_shared', NOON);
    expect(await base.getItem(KEY)).toBe('{"off":true}');
    state.locked = false;
    await gate.load();
    expect(allowed(gate)).toEqual([]);
  });

  it('reads once per launch, and survives a value it cannot use', async () => {
    for (const raw of ['', 'null', '[]', '7', '{"off":', '{"server":"*","counts":7}']) {
      const base = memoryStorage();
      await base.setItem(KEY, raw);
      let reads = 0;
      const gate = setup().gate({
        storage: { ...base, getItem: async (k) => (reads++, base.getItem(k)) },
      });
      expect(await gate.admit('rh_shared', NOON)).toBe(true);
      await gate.load();
      expect(reads).toBe(1);
    }
  });

  it('stays small with every counter and switch in use', async () => {
    const { gate, storage } = setup();
    const only = gate();
    await only.serverSaid(['rh_session']);
    for (const name of ALL_NAMES) {
      if (name !== 'rh_session') await only.admit(name as AutomaticEventName, NOON);
    }
    await only.serverSaid(ALL_NAMES);
    await only.setEnabled(false);
    expect((await storage.getItem(KEY))!.length).toBeLessThan(1000);
  });

  it('writes nothing once another client has taken over', async () => {
    const { gate, storage } = setup();
    const old = gate();
    await old.load();
    old.stop();
    expect(await old.admit('rh_shared', NOON)).toBe(false);
    await old.setEnabled(false);
    expect(await storage.getItem(KEY)).toBeNull();
    // What it was asked before may still be on its way out.
    const other = gate();
    await other.load();
    other.stop();
    expect(other.allows('rh_shared')).toBe(true);
  });
});

describe('isSupportedPlatform', () => {
  it('is true on iPhone, iPad and Android only', () => {
    expect(isSupportedPlatform({ Platform: { OS: 'ios' } })).toBe(true);
    expect(isSupportedPlatform({ Platform: { OS: 'android' } })).toBe(true);
    expect(isSupportedPlatform({ Platform: { OS: 'web' } })).toBe(false);
    expect(isSupportedPlatform({ Platform: { OS: 'macos' } })).toBe(false);
    expect(isSupportedPlatform({ Platform: { OS: 'windows' } })).toBe(false);
    expect(isSupportedPlatform({ Platform: { OS: 'ios', isTV: true } })).toBe(false);
    expect(isSupportedPlatform({ Platform: { OS: 'ios', isVision: true } })).toBe(false);
    expect(isSupportedPlatform({ Platform: { OS: 'ios', isMacCatalyst: true } })).toBe(false);
    expect(isSupportedPlatform(undefined)).toBe(false);
  });

  it('is false in an app extension', () => {
    const rn = { Platform: { OS: 'ios' }, AppState: { currentState: 'extension' } };
    expect(isSupportedPlatform(rn)).toBe(false);
  });

  let uninstall = () => {};
  afterEach(() => uninstall());

  it('reads react-native, and is true outside it', () => {
    expect(trySupportedPlatform()).toBe(true);
    uninstall = installModules({ 'react-native': { Platform: { OS: 'web' } } });
    expect(trySupportedPlatform()).toBe(false);
  });
});
