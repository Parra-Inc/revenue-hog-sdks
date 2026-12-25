import { afterEach, describe, expect, it } from 'vitest';
import {
  AutomaticEvent,
  AutomaticEventGate,
  isAutomatic,
  isSupportedPlatform,
  markOf,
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
  notifications: ['rh_notification_opened'],
  links: ['rh_opened_from_link'],
  signIn: ['rh_sign_in_finished'],
  leaving: ['rh_settings_opened', 'rh_app_store_page_opened', 'rh_outside_link_opened'],
  reinstalls: ['rh_app_reinstalled'],
  widgets: ['rh_widgets'],
  screens: ['rh_screens'],
  launchTime: ['rh_launch_time'],
  stability: ['rh_app_crashed', 'rh_app_hung', 'rh_app_out_of_memory'],
  copies: ['rh_content_copied'],
};
const GROUPS = Object.keys(NAMES) as AutomaticEvent[];
const ALL_NAMES = Object.values(NAMES).flat();
/** An app has to ask for these. */
const OFF: AutomaticEvent[] = ['screens', 'launchTime', 'stability', 'copies'];
const STANDARD = GROUPS.filter((group) => !OFF.includes(group));
const STANDARD_NAMES = STANDARD.flatMap((group) => NAMES[group]);
/** Parts of the daily totals, which are nothing without the sessions. */
const PARTS: AutomaticEvent[] = ['widgets', 'screens', 'launchTime'];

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
  it('records every group but four unless the app says otherwise', () => {
    expect(AutomaticEvent.standard).toEqual(STANDARD);
    expect(AutomaticEvent.standard).toHaveLength(13);
  });

  it('cannot be changed by accident', () => {
    expect(() => (AutomaticEvent.standard as string[]).push('everything')).toThrow();
  });
});

describe('AutomaticEventGate: the options in configure()', () => {
  it('allows all events of the standard set by default', async () => {
    const gate = setup().gate();
    await gate.load();
    expect(allowed(gate)).toEqual(STANDARD_NAMES);
  });

  it.each(GROUPS.filter((group) => !PARTS.includes(group)))(
    'allows only %s when that is asked for',
    async (group) => {
      const gate = setup().gate({ events: [group] });
      await gate.load();
      expect(allowed(gate)).toEqual(NAMES[group]);
      expect(gate.configures(group)).toBe(true);
      expect(gate.configures(group === 'sessions' ? 'sharing' : 'sessions')).toBe(false);
    }
  );

  it.each(PARTS)('allows %s together with the sessions only', async (group) => {
    const alone = setup().gate({ events: [group] });
    await alone.load();
    expect(allowed(alone)).toEqual([]);
    const both = setup().gate({ events: [group, 'sessions'] });
    await both.load();
    expect(allowed(both)).toEqual(['rh_session', ...NAMES[group]]);
    await both.serverSaid(['rh_session']);
    expect(allowed(both)).toEqual([]);
    await both.serverSaid(NAMES[group]);
    expect(allowed(both)).toEqual(['rh_session']);
  });

  it('adds one that is off by default to the standard set', async () => {
    const gate = setup().gate({ events: [...AutomaticEvent.standard, 'screens'] });
    await gate.load();
    expect(allowed(gate).sort()).toEqual([...STANDARD_NAMES, 'rh_screens'].sort());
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
    expect(allowed(only)).toEqual(STANDARD_NAMES);
    const stored = only.setEnabled(false);
    expect(allowed(only)).toEqual([]);
    expect(await storage.getItem(KEY)).toBeNull();
    await stored;
    expect(await storage.getItem(KEY)).toBe('{"off":true,"kept":[]}');
  });

  it('is remembered by the next launch, until it is switched on again', async () => {
    const { gate, storage } = setup();
    await gate().setEnabled(false);
    const second = gate();
    await second.load();
    expect(allowed(second)).toEqual([]);
    await second.setEnabled(true);
    expect(allowed(second)).toEqual(STANDARD_NAMES);
    const third = gate();
    await third.load();
    expect(allowed(third)).toEqual(STANDARD_NAMES);
    expect(JSON.parse((await storage.getItem(KEY))!)).not.toHaveProperty('off');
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
    // The widgets travel with the sessions, so they go too.
    const off = ['rh_shared', 'rh_session', 'rh_widgets'];
    expect(allowed(gate)).toEqual(STANDARD_NAMES.filter((name) => !off.includes(name)));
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
    expect(allowed(third)).toEqual(STANDARD_NAMES);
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
    expect(JSON.parse((await base.getItem(KEY))!)).toMatchObject({ server: ['rh_session', 'rh_shared'] });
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

  it.each([
    'rh_manage_subscription_opened',
    'rh_review_page_opened',
    'rh_settings_opened',
    'rh_app_store_page_opened',
    'rh_notification_opened',
    'rh_opened_from_link',
  ] as const)(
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
    expect(JSON.parse((await storage.getItem(KEY))!)).toEqual({ off: true, kept: [] });
  });
});

describe('AutomaticEventGate: what opened the app before', () => {
  const TAP = markOf('notification', 'push-1');
  const LINK = markOf('link', 'https://example.com/a');
  const opened = 'rh_notification_opened';
  const BOTH = [opened, 'rh_opened_from_link'] as const;
  const lacking = (gate: AutomaticEventGate) => BOTH.filter((name) => gate.mayLack(name));
  /** Seen in a way that does not tell when it happened, as after a reload. */
  const maybeOld = (mark: string) => ({ mark, mayBeOld: true });

  it('counts one open once, also in the next launch', async () => {
    const { gate } = setup();
    const only = gate();
    expect(await only.admit(opened, NOON, maybeOld(TAP))).toBe(true);
    expect(await only.admit(opened, NOON + 60_000, maybeOld(TAP))).toBe(false);
    expect(await only.admit(opened, NOON + 60_000, maybeOld(markOf('notification', 'push-2')))).toBe(true);
    const relaunched = gate();
    expect(await relaunched.admit(opened, NOON + 120_000, maybeOld(TAP))).toBe(false);
    expect(relaunched.knows(TAP)).toBe(true);
    expect(relaunched.knows(markOf('notification', 'push-3'))).toBe(false);
  });

  it('counts a known one again when it surely happened just now', async () => {
    const { gate } = setup();
    const only = gate();
    const sure = { mark: LINK, mayBeOld: false };
    for (const minutes of [0, 1, 2]) {
      expect(await only.admit('rh_opened_from_link', NOON + minutes * 60_000, sure)).toBe(true);
    }
    expect(await gate().admit('rh_opened_from_link', NOON + 180_000, maybeOld(LINK))).toBe(false);
  });

  it('keeps one that is seen again as the latest', async () => {
    const { gate } = setup();
    const only = gate();
    await only.admit(opened, NOON, maybeOld(TAP));
    for (let i = 0; i < 19; i++) await only.note(markOf('link', `a${i}`));
    await only.admit(opened, NOON + 60_000, { mark: TAP, mayBeOld: false });
    for (let i = 0; i < 19; i++) await only.note(markOf('link', `b${i}`));
    expect(await gate().admit(opened, NOON + 120_000, maybeOld(TAP))).toBe(false);
  });

  it('remembers one that the limits left out', async () => {
    const { gate, clock } = setup();
    const only = gate();
    await only.admit(opened, NOON);
    expect(await only.admit(opened, NOON + 1000, maybeOld(TAP))).toBe(false);
    clock.now = NOON + 86_400_000;
    expect(await gate().admit(opened, clock.now, maybeOld(TAP))).toBe(false);
  });

  it('remembers one without counting it', async () => {
    const { gate, storage } = setup();
    const only = gate();
    await only.load();
    await only.note(TAP);
    expect(JSON.parse((await storage.getItem(KEY))!)).toEqual({ seen: [TAP], kept: BOTH });
    expect(await gate().admit(opened, NOON, maybeOld(TAP))).toBe(false);
  });

  it('keeps the last 20', async () => {
    const { gate } = setup();
    const only = gate();
    await only.load();
    for (let i = 0; i <= 20; i++) await only.note(markOf('notification', `push-${i}`));
    const next = gate();
    await next.load();
    expect(next.knows(markOf('notification', 'push-0'))).toBe(false);
    expect(next.knows(markOf('notification', 'push-1'))).toBe(true);
  });

  it('forgets the links from before a start with another one or with none', async () => {
    const { gate } = setup();
    const first = gate();
    await first.startedWith(LINK);
    expect(await first.admit('rh_opened_from_link', NOON, maybeOld(LINK))).toBe(true);
    await first.note(TAP);
    const again = gate();
    await again.load();
    await again.startedWith(LINK);
    expect(again.knows(LINK)).toBe(true);
    const without = gate();
    await without.load();
    await without.startedWith();
    expect(without.knows(LINK)).toBe(false);
    expect(without.knows(TAP)).toBe(true); // a notification is not a link
    const third = gate();
    expect(await third.admit('rh_opened_from_link', NOON + 60_000, maybeOld(LINK))).toBe(true);
  });

  it('counts none that it cannot remember, but everything else', async () => {
    const base = memoryStorage();
    const { gate } = setup({
      storage: { ...base, setItem: async () => Promise.reject(new Error('disk full')) },
    });
    const only = gate();
    expect(await only.admit(opened, NOON, maybeOld(TAP))).toBe(false);
    expect(await only.admit(opened, NOON + 60_000)).toBe(true);
  });

  it('remembers nothing once another client has taken over, which then counts it', async () => {
    const { gate } = setup();
    const old = gate();
    await old.load();
    old.stop();
    expect(await old.admit(opened, NOON, maybeOld(TAP))).toBe(false);
    await old.note(TAP);
    expect(await gate().admit(opened, NOON, maybeOld(TAP))).toBe(true);
  });

  it('writes only when there is something new', async () => {
    const base = memoryStorage();
    let writes = 0;
    const { gate } = setup({
      storage: { ...base, setItem: async (k, v) => (writes++, base.setItem(k, v)) },
    });
    const only = gate();
    await only.load();
    await only.startedWith();
    await only.startedWith(LINK);
    expect(writes).toBe(0);
    await only.note(LINK);
    await only.note(LINK);
    await only.startedWith(LINK);
    expect(writes).toBe(1);
  });

  describe('after an update from a version that kept no opens', () => {
    const DAY = 'rh_last_open_day';
    const counts = '{"day":"2026-12-23","counts":{"rh_shared":1}}';

    it.each<[string, Record<string, string>, boolean]>([
      ['a new install', {}, false],
      ['an update from 0.10.0, which wrote only the day', { [DAY]: '2026-12-23' }, true],
      ['an update from 0.11.0', { [DAY]: '2026-12-23', [KEY]: counts }, true],
      ['an update while the open of the day never got through', { [KEY]: counts }, true],
      ['what 0.12.0 stored', { [DAY]: '2026-12-24', [KEY]: JSON.stringify({ seen: [TAP], kept: BOTH }) }, false],
      ['damaged', { [KEY]: '{"off":' }, true],
    ])('knows that some may be missing: %s', async (_what, stored, isMissing) => {
      const { gate, storage } = setup();
      for (const [key, value] of Object.entries(stored)) await storage.setItem(key, value);
      const only = gate();
      await only.load();
      expect(lacking(only)).toEqual(isMissing ? BOTH : []);
      // Once it has looked, the next launch lacks none.
      await only.keepOpens();
      expect(lacking(only)).toEqual(isMissing ? BOTH : []);
      await storage.setItem(DAY, '2026-12-25');
      const next = gate();
      await next.load();
      expect(lacking(next)).toEqual([]);
    });

    it('a launch that never looked leaves that to the next one', async () => {
      const { gate, storage } = setup();
      await storage.setItem(KEY, counts);
      const background = gate();
      await background.admit('rh_shared', NOON);
      expect(await storage.getItem(KEY)).toBe('{"day":"2026-12-24","counts":{"rh_shared":1},"kept":[]}');
      const next = gate();
      await next.load();
      expect(lacking(next)).toEqual(BOTH);
    });

    it('a new install stays one, whatever is stored before anybody looks', async () => {
      const { gate } = setup();
      await gate().admit('rh_shared', NOON);
      const next = gate();
      await next.load();
      expect(lacking(next)).toEqual([]);
    });

    it('0.11.0 drops the list when it runs again, and then some may be missing once more', async () => {
      const { gate, storage } = setup();
      await gate().admit(opened, NOON, maybeOld(TAP));
      const { seen: _, kept: __, ...rest } = JSON.parse((await storage.getItem(KEY))!) as Record<string, unknown>;
      await storage.setItem(KEY, JSON.stringify(rest));
      const again = gate();
      await again.load();
      expect(lacking(again)).toEqual(BOTH);
      expect(again.knows(TAP)).toBe(false);
    });

    it('looks for the day only when there is no list, and somebody wants one', async () => {
      const base = memoryStorage();
      const read: string[] = [];
      const { gate } = setup({
        storage: { ...base, getItem: async (key) => (read.push(key), base.getItem(key)) },
      });
      await gate({ events: ['sessions', 'purchases'] }).load();
      expect(read.splice(0)).toEqual([KEY]);
      const only = gate({ events: ['links'] });
      await only.load();
      await only.keepOpens();
      expect(read.splice(0)).toEqual([KEY, DAY]);
      await gate().load();
      expect(read).toEqual([KEY]);
    });

    it('stores that it has looked once, and tries again when that failed', async () => {
      const base = memoryStorage();
      let writes = 0;
      let isFull = true;
      const { gate } = setup({
        storage: {
          ...base,
          setItem: async (key, value) => {
            writes++;
            if (isFull) throw new Error('disk full');
            await base.setItem(key, value);
          },
        },
      });
      const only = gate();
      await only.keepOpens(); // nobody has read yet
      expect(writes).toBe(0);
      await only.load();
      await only.keepOpens();
      isFull = false;
      for (let i = 0; i < 3; i++) await only.keepOpens();
      expect(writes).toBe(2);
      expect(JSON.parse((await base.getItem(KEY))!)).toEqual({ kept: BOTH });
    });
  });

  describe('of what was off', () => {
    /** Everything is known, and then something changes. */
    async function known(deps: Partial<GateDeps> = {}) {
      const { gate, storage } = setup(deps);
      const first = gate();
      await first.load();
      await first.keepOpens();
      const next = async (more: Partial<GateDeps> = {}) => {
        const one = gate(more);
        await one.load();
        return one;
      };
      return { first, next, storage };
    }

    it.each<[string, (gate: AutomaticEventGate) => Promise<unknown>, (gate: AutomaticEventGate) => Promise<unknown>, readonly string[]]>([
      ['for the person', (gate) => gate.setEnabled(false), (gate) => gate.setEnabled(true), BOTH],
      ['says the server', (gate) => gate.serverSaid(['*']), (gate) => gate.serverSaid([]), BOTH],
      ['but only the links', (gate) => gate.serverSaid([BOTH[1]]), (gate) => gate.serverSaid([]), [BOTH[1]]],
    ])('nobody noted what came, until somebody has looked: %s', async (_what, off, on, missing) => {
      const { first, next } = await known();
      await off(first);
      expect(lacking(first)).toEqual([]); // it was known when this launch began
      expect(lacking(await next())).toEqual(missing);
      const again = await next();
      await on(again);
      expect(lacking(await next())).toEqual(missing);
      await again.keepOpens();
      expect(lacking(again)).toEqual(missing);
      expect(lacking(await next())).toEqual([]);
    });

    it('the same for a version of the app that leaves a group out', async () => {
      const { next } = await known();
      const without = await next({ events: ['sessions', 'notifications'] });
      await without.keepOpens();
      expect(lacking(await next())).toEqual([BOTH[1]]);
    });

    it('stays unknown when the process ends right after the no', async () => {
      const { first, next } = await known();
      void first.setEnabled(false);
      expect(lacking(await next())).toEqual(BOTH);
    });

    it('has nothing to do with the other groups', async () => {
      const { first, next } = await known();
      await first.serverSaid(['rh_session', 'rh_shared']);
      expect(lacking(await next({ events: ['links', 'notifications', 'widgets'] }))).toEqual([]);
    });
  });

  it('keeps neither the link nor the ID, and 0.11.0 can still read the rest', async () => {
    const { gate, storage } = setup();
    const only = gate();
    await only.admit(opened, NOON, maybeOld(markOf('notification', 'order-4711')));
    const raw = (await storage.getItem(KEY))!;
    expect(raw).not.toContain('4711');
    expect(TAP).toMatch(/^n[a-z0-9]{1,7}$/);
    expect(LINK).toMatch(/^l[a-z0-9]{1,7}$/);
    // What 0.11.0 takes from it.
    expect(JSON.parse(raw)).toMatchObject({ day: '2026-12-24', counts: { [opened]: 1 } });
  });

  it('reads what 0.11.0 stored', async () => {
    const { gate, storage } = setup();
    await storage.setItem(
      KEY,
      '{"off":true,"server":["rh_session"],"day":"2026-12-24","counts":{"rh_shared":50}}'
    );
    const only = gate();
    await only.load();
    expect(allowed(only)).toEqual([]);
    await only.setEnabled(true);
    expect(only.allows('rh_session')).toBe(false);
    expect(only.allows('rh_widgets')).toBe(false); // needs the sessions
    expect(await only.admit('rh_shared', NOON)).toBe(false);
    expect(await only.admit(opened, NOON, maybeOld(TAP))).toBe(true);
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

  it('stays below the 2 KB of a secure store with everything in use', async () => {
    const { gate, storage } = setup();
    const only = gate({ events: GROUPS });
    for (const name of ALL_NAMES) {
      for (let i = 0; i < 50; i++) {
        await only.admit(name as AutomaticEventName, NOON + i * 5000, {
          mark: markOf('link', `${name}${i}`),
          mayBeOld: false,
        });
      }
    }
    await only.serverSaid(ALL_NAMES);
    await only.setEnabled(false);
    expect((await storage.getItem(KEY))!.length).toBeLessThan(1700);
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
