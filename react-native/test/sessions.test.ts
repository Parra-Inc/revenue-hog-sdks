import { describe, expect, it } from 'vitest';
import { Logger } from '../src/logger';
import {
  addExit,
  addLaunch,
  addView,
  newRecord,
  screenName,
  totalsOf,
  widgetCount,
} from '../src/sessionRecords';
import {
  newSessionProcess,
  SessionTracker,
  type SessionProcess,
  type SessionTotals,
} from '../src/sessions';
import { byteLength, memoryStorage } from '../src/storage';
import type { StorageAdapter } from '../src/types';

const NOON = Date.UTC(2026, 11, 24, 12, 0, 0);
const DAY = 86_400_000;
const KEY = 'rh_sessions';
const SCREENS_KEY = 'rh_screens';

interface Options {
  storage?: StorageAdapter;
  now?: number;
  user?: string;
}

/** One phone. `launch()` starts a new process on it, `configure()` another client in the same one. */
function phone({ storage = memoryStorage(), now = NOON, user = '$anon_1' }: Options = {}) {
  const world = {
    now,
    user,
    allowed: true,
    /** What the switches say could not be read. */
    unknown: false,
    /** What the native module says about it. An older one says nothing. */
    isReload: undefined as boolean | undefined,
    /** Parts of the records that are switched off by themselves. */
    off: [] as string[],
    storage,
    process: newSessionProcess() as SessionProcess,
    tracker: undefined as unknown as SessionTracker,
    wait: (seconds: number) => {
      world.now += seconds * 1000;
    },
    configure: () => {
      void world.tracker.stop();
      return create();
    },
    /** Nothing of the old process gets to say goodbye. */
    launch: () => {
      world.process = newSessionProcess();
      return create();
    },
    /** What AppState reports when the person leaves the app, on iOS. */
    leave: async () => {
      void world.tracker.appState('inactive');
      await world.tracker.appState('background');
    },
    /** iOS says `background` again on the way back. */
    comeBack: async () => {
      void world.tracker.appState('background');
      await world.tracker.appState('active');
    },
    /** The app is killed and opened again. */
    relaunch: async () => {
      world.launch();
      await world.tracker.appState('active');
    },
    numbers: async () =>
      (await world.tracker.unsent()).map((r) => [r.day, r.sessions, r.cold, r.seconds]),
    screens: async () => (await world.tracker.unsent()).map((r) => r.screens),
  };
  const create = () =>
    (world.tracker = new SessionTracker({
      storage,
      now: () => world.now,
      log: new Logger('silent'),
      gate: {
        load: async () => {},
        allows: (name) => world.allowed && !world.unknown && !world.off.includes(name),
        forbids: (name) => !world.unknown && (!world.allowed || world.off.includes(name)),
      },
      appUserId: async () => world.user,
      isReload: () => world.isReload,
      process: world.process,
    }));
  create();
  return world;
}

describe('SessionTracker: what counts as a session', () => {
  it('starts one when the app is opened, and stores it at once', async () => {
    const app = phone();
    await app.tracker.appState('active');
    expect(await app.storage.getItem(KEY)).not.toBeNull();
    const [record, ...more] = await app.tracker.unsent();
    expect(more).toEqual([]);
    expect(record).toEqual({
      appUserId: '$anon_1',
      day: '2026-12-24',
      key: expect.stringMatching(/^[0-9a-f]{16}$/),
      sessions: 1,
      cold: 1,
      seconds: 0,
    });
  });

  it('goes on when the app is back within 30 seconds, and starts a new one after that', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(60);
    await app.leave();
    app.wait(30);
    await app.comeBack();
    app.wait(5);
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 65]]);
    app.wait(31);
    await app.comeBack();
    // The process is the same, so this one is not a cold start.
    expect(await app.numbers()).toEqual([['2026-12-24', 2, 1, 65]]);
  });

  it('never counts time in the background', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    app.wait(20);
    await app.comeBack();
    app.wait(10);
    await app.leave();
    app.wait(3600);
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 20]]);
  });

  it('adds up parts of a second', async () => {
    const app = phone();
    for (let i = 0; i < 10; i++) {
      await app.tracker.appState('active');
      app.wait(0.3);
      await app.leave();
      app.wait(40);
    }
    expect(await app.numbers()).toEqual([['2026-12-24', 10, 1, 3]]);
  });

  it('inactive is not leaving: a system dialog or the app switcher changes nothing', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(20);
    await app.tracker.appState('inactive');
    app.wait(120);
    await app.tracker.appState('active');
    app.wait(20);
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 160]]);
  });

  it('reads Android, which has no inactive', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(20);
    await app.tracker.appState('background');
    app.wait(4); // a permission dialog
    await app.tracker.appState('active');
    app.wait(20);
    await app.tracker.appState('background');
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 40]]);
  });

  it('ignores repeated and unknown states', async () => {
    const app = phone();
    await app.tracker.appState('background'); // started in the background
    expect(await app.numbers()).toEqual([]);
    await app.tracker.appState('active');
    await app.tracker.appState('active');
    await app.tracker.appState('unknown');
    app.wait(5);
    await app.leave();
    await app.tracker.appState('background');
    app.wait(100);
    await app.tracker.appState('background');
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 5]]);
  });

  it('counts launches of one day in the same record, each as a cold start', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    const [first] = await app.tracker.unsent();
    app.wait(5); // sooner than 30 seconds, but it is another process
    await app.relaunch();
    app.wait(10);
    await app.leave();
    const [second] = await app.tracker.unsent();
    expect(second).toEqual({ ...first, sessions: 2, cold: 2, seconds: 20 });
  });
});

describe('SessionTracker: a reload of JavaScript', () => {
  it('begins a session that is not cold, when somebody can tell', async () => {
    const app = phone();
    app.isReload = false;
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    app.isReload = true;
    await app.relaunch();
    app.wait(60);
    await app.leave();
    app.isReload = false;
    await app.relaunch();
    expect(await app.numbers()).toEqual([['2026-12-24', 3, 2, 70]]);
  });
});

describe('SessionTracker: days', () => {
  it('a session belongs to the UTC day it started on, also past midnight', async () => {
    const app = phone({ now: Date.UTC(2026, 11, 24, 23, 59, 0) });
    await app.tracker.appState('active');
    app.wait(120);
    await app.leave();
    app.wait(20);
    await app.comeBack();
    app.wait(60);
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 180]]);
    app.wait(600);
    await app.comeBack();
    app.wait(7);
    await app.leave();
    expect(await app.numbers()).toEqual([
      ['2026-12-24', 1, 1, 180],
      ['2026-12-25', 1, 0, 7],
    ]);
    const [one, two] = await app.tracker.unsent();
    expect(one!.key).not.toBe(two!.key);
  });

  it('drops records older than 7 days', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    app.now = NOON + 7 * DAY;
    await app.comeBack();
    expect((await app.numbers()).map(([day]) => day)).toEqual(['2026-12-24', '2026-12-31']);
    app.now = NOON + 8 * DAY;
    expect((await app.numbers()).map(([day]) => day)).toEqual(['2026-12-31']);
  });

  it('keeps 14 records at most, the latest ones', async () => {
    const app = phone();
    await app.tracker.appState('active');
    for (let i = 2; i <= 20; i++) {
      app.wait(1);
      await app.tracker.userChanged(`user_${i}`);
    }
    const users = (await app.tracker.unsent()).map((r) => r.appUserId);
    expect(users).toEqual(Array.from({ length: 14 }, (_, i) => `user_${i + 7}`));
  });

  it('keeps what it stores under 1.5 KB with 14 records of 14 anonymous users', async () => {
    const app = phone();
    await app.tracker.appState('active');
    for (let i = 0; i < 20; i++) {
      app.wait(1000);
      await app.tracker.userChanged(`$anon_7e0f9c1a-1c2d-4b3e-9f4a-0123456789${10 + i}`);
    }
    await app.leave();
    expect((await app.tracker.unsent()).length).toBe(14);
    expect((await app.storage.getItem(KEY))!.length).toBeLessThan(1500);
  });
});

describe('SessionTracker: JavaScript that is frozen', () => {
  it('does not count the night when it hears of leaving only on the way back', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(60);
    await app.tracker.appState('inactive');
    // Frozen here, before `background` arrived. Eight hours later:
    app.wait(8 * 3600);
    await app.comeBack();
    app.wait(5);
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 2, 1, 75]]);
  });

  it('counts at most 10 seconds of a pause that has not ended', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(60);
    await app.tracker.appState('inactive');
    app.wait(500);
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 70]]);
    // It was a long dialog after all.
    await app.tracker.appState('active');
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 560]]);
  });

  it('has everything in storage when it is killed in the background', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(42);
    await app.leave(); // killed right after, nothing was sent
    app.launch();
    app.wait(5000);
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 42]]);
  });

  it('takes the time when something happened, not when storage gets to it', async () => {
    const base = memoryStorage();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const app = phone({
      storage: { ...base, getItem: async (k) => (await held, base.getItem(k)) },
    });
    void app.tracker.appState('active');
    app.wait(10);
    void app.leave();
    app.wait(100);
    release();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 10]]);
  });

  it('a clock that jumps adds a day at most, and never takes time away', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(30);
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 30]]);
    app.now -= 3600_000;
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 30]]);
    app.now += 40;
    await app.comeBack();
    app.now += 3 * DAY;
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 86_400]]);
  });

  it('a clock that is set back while the person is away starts a new session', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    app.wait(-3600);
    await app.comeBack();
    expect(await app.numbers()).toEqual([['2026-12-24', 2, 1, 10]]);
  });
});

describe('SessionTracker: whose session it is', () => {
  it('moves the records of an anonymous person who logs in, with their keys', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    const [before] = await app.tracker.unsent();
    app.user = 'user_1';
    await app.tracker.userChanged('user_1', '$anon_1');
    app.wait(10);
    await app.leave();
    expect(await app.tracker.unsent()).toEqual([{ ...before, appUserId: 'user_1', seconds: 20 }]);
  });

  it('moves the records of earlier days too, and sends them again only when they change', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    await app.tracker.accepted(await app.tracker.unsent());
    app.now = NOON + DAY;
    await app.relaunch();
    await app.tracker.userChanged('user_1', '$anon_1');
    const records = await app.tracker.unsent();
    expect(records.map((r) => [r.appUserId, r.day])).toEqual([['user_1', '2026-12-25']]);
  });

  it('starts a new record for any other person, which counts the running session', async () => {
    const app = phone({ user: 'user_1' });
    await app.tracker.appState('active');
    app.wait(10);
    app.user = '$anon_2';
    await app.tracker.userChanged('$anon_2'); // reset()
    app.wait(7);
    await app.leave();
    const [old, fresh] = await app.tracker.unsent();
    expect(old).toMatchObject({ appUserId: 'user_1', sessions: 1, cold: 1, seconds: 10 });
    expect(fresh).toMatchObject({ appUserId: '$anon_2', sessions: 1, cold: 1, seconds: 7 });
    expect(fresh!.key).not.toBe(old!.key);
  });

  it('two accounts, one after the other, stay apart', async () => {
    const app = phone({ user: 'user_1' });
    await app.tracker.appState('active');
    app.wait(3);
    await app.tracker.userChanged('user_2', null);
    app.wait(4);
    await app.tracker.userChanged('user_1', null);
    app.wait(5);
    await app.leave();
    const records = await app.tracker.unsent();
    expect(records.map((r) => [r.appUserId, r.sessions, r.seconds])).toEqual([
      ['user_1', 1, 3],
      ['user_2', 1, 4],
      ['user_1', 1, 5],
    ]);
    expect(new Set(records.map((r) => r.key)).size).toBe(3);
  });

  it('while the app is in the background nothing is counted for the new person', async () => {
    const app = phone({ user: 'user_1' });
    await app.tracker.appState('active');
    app.wait(3);
    await app.leave();
    app.user = '$anon_2';
    await app.tracker.userChanged('$anon_2');
    expect((await app.tracker.unsent()).map((r) => r.appUserId)).toEqual(['user_1']);
    app.wait(60);
    await app.comeBack();
    expect((await app.tracker.unsent()).map((r) => r.appUserId)).toEqual(['user_1', '$anon_2']);
  });

  it('the same person again changes nothing', async () => {
    const app = phone({ user: 'user_1' });
    await app.tracker.appState('active');
    const [before] = await app.tracker.unsent();
    await app.tracker.userChanged('user_1', null);
    expect(await app.tracker.unsent()).toEqual([before]);
  });
});

describe('SessionTracker: sending', () => {
  it('offers the same numbers until the server has them', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    const first = await app.tracker.unsent();
    expect(await app.tracker.unsent()).toEqual(first);
    app.launch();
    expect(await app.tracker.unsent()).toEqual(first);
    await app.tracker.accepted(first);
    expect(await app.tracker.unsent()).toEqual([]);
    app.launch();
    expect(await app.tracker.unsent()).toEqual([]);
  });

  it('sends the whole totals again once they grew, with the same key', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    const [first] = await app.tracker.unsent();
    await app.tracker.accepted([first!]);
    app.wait(15);
    expect(await app.tracker.unsent()).toEqual([{ ...first, seconds: 25 }]);
  });

  it('an answer to older numbers does not count for newer ones', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    const sent = await app.tracker.unsent();
    app.wait(10);
    await app.leave();
    await app.tracker.accepted(sent);
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 20]]);
  });

  it('goes on from the accepted numbers after a crash', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(100);
    await app.tracker.accepted(await app.tracker.unsent());
    app.wait(50); // crashes here
    await app.relaunch();
    app.wait(1);
    // Fewer than 100 seconds would change nothing on the server.
    expect(await app.numbers()).toEqual([['2026-12-24', 2, 2, 101]]);
  });

  it('forgets finished days the server has, and keeps the latest record to go on with', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.leave();
    app.now = NOON + DAY;
    await app.comeBack();
    await app.leave();
    await app.tracker.accepted(await app.tracker.unsent());
    const stored = JSON.parse((await app.storage.getItem(KEY))!) as { rows: unknown[][] };
    expect(stored.rows.map((row) => row[1])).toEqual(['2026-12-25']);
  });

  it('never asks for more than the server takes', async () => {
    const storage = memoryStorage();
    await storage.setItem(
      KEY,
      JSON.stringify({ users: ['u'], rows: [[0, '2026-12-24', 'aaaaaaaaaaaaaaaa', 5000, 4000, 90_000_000, 0]] })
    );
    const app = phone({ storage });
    expect(await app.numbers()).toEqual([['2026-12-24', 1000, 1000, 86_400]]);
  });

  it('writes when something changed, not when it is asked', async () => {
    const base = memoryStorage();
    let writes = 0;
    const app = phone({
      storage: { ...base, setItem: async (k, v) => (writes++, base.setItem(k, v)) },
    });
    await app.tracker.appState('active');
    expect(writes).toBe(1);
    await app.tracker.appState('inactive');
    await app.tracker.appState('active');
    await app.tracker.unsent();
    await app.tracker.unsent();
    expect(writes).toBe(1);
    await app.leave();
    expect(writes).toBe(2);
    await app.tracker.accepted([]);
    expect(writes).toBe(2);
  });
});

describe('SessionTracker: switched off', () => {
  it('counts nothing while it is not allowed', async () => {
    const app = phone();
    app.allowed = false;
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    expect(await app.numbers()).toEqual([]);
    expect(await app.storage.getItem(KEY)).toBeNull();
  });

  it('throws away what was counted', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    app.allowed = false;
    await app.tracker.discard();
    expect(await app.storage.getItem(KEY)).toBeNull();
    await app.leave();
    expect(await app.storage.getItem(KEY)).toBeNull();
  });

  it('also what an earlier launch left behind, when the switch changed since', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.leave();
    app.launch();
    app.allowed = false;
    expect(await app.tracker.unsent()).toEqual([]);
    expect(await app.storage.getItem(KEY)).toBeNull();
  });

  it('while nobody can tell, counts nothing and keeps what an earlier launch left behind', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    app.unknown = true;
    await app.relaunch();
    expect(await app.numbers()).toEqual([]);
    app.unknown = false;
    await app.tracker.switched();
    expect(await app.numbers()).toEqual([['2026-12-24', 2, 2, 10]]);
  });

  it('switched on again, it counts the session that is running from then on', async () => {
    const app = phone();
    app.allowed = false;
    await app.tracker.appState('active');
    app.wait(100);
    app.allowed = true;
    await app.tracker.switched();
    app.wait(10);
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 10]]);
  });

  it('switched on in the background, it waits for the next session', async () => {
    const app = phone();
    app.allowed = false;
    await app.tracker.appState('active');
    await app.leave();
    app.allowed = true;
    await app.tracker.switched();
    expect(await app.numbers()).toEqual([]);
  });
});

describe('SessionTracker: screens', () => {
  it('counts how often each one was shown, and from which one the app was left', async () => {
    const app = phone();
    await app.tracker.appState('active');
    for (const name of ['Home', 'Paywall', 'Home', 'Settings']) await app.tracker.screen(name);
    expect(await app.screens()).toEqual([{ Home: [2, 0], Paywall: [1, 0], Settings: [1, 0] }]);
    await app.leave();
    expect(await app.screens()).toEqual([{ Home: [2, 0], Paywall: [1, 0], Settings: [1, 1] }]);
  });

  it('leaves them out while there are none', async () => {
    const app = phone();
    await app.tracker.appState('active');
    const [record] = await app.tracker.unsent();
    expect(Object.keys(record!)).toEqual(['appUserId', 'day', 'key', 'sessions', 'cold', 'seconds']);
  });

  it('the same name twice in a row is one view, also after a short break', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Home');
    await app.tracker.screen('Home');
    app.wait(5);
    await app.leave();
    app.wait(20);
    await app.comeBack();
    await app.tracker.screen('Home'); // a navigation library says it again
    expect(await app.screens()).toEqual([{ Home: [1, 0] }]);
  });

  it('takes the exit back when the app is back within 30 seconds', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Paywall');
    await app.leave();
    app.wait(30);
    await app.comeBack();
    expect(await app.screens()).toEqual([{ Paywall: [1, 0] }]);
    await app.leave();
    expect(await app.screens()).toEqual([{ Paywall: [1, 1] }]);
    // Also when the app crashes right after: it was stored.
    app.wait(10);
    await app.comeBack();
    app.launch();
    expect(await app.screens()).toEqual([{ Paywall: [1, 0] }]);
  });

  it('a new session begins with a view of the screen that is showing', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Paywall');
    await app.leave();
    app.wait(31);
    await app.comeBack();
    await app.tracker.screen('Paywall');
    expect(await app.screens()).toEqual([{ Paywall: [2, 1] }]);
    await app.leave();
    expect(await app.screens()).toEqual([{ Paywall: [2, 2] }]);
  });

  it('counts a screen that came up while the app was away when somebody sees it', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Paywall');
    await app.leave();
    await app.tracker.screen('Lock');
    expect(await app.screens()).toEqual([{ Paywall: [1, 1] }]);
    app.wait(10);
    await app.comeBack();
    expect(await app.screens()).toEqual([{ Paywall: [1, 0], Lock: [1, 0] }]);
  });

  it('counts a screen that was named before the app was in front', async () => {
    const app = phone();
    await app.tracker.screen('Home');
    expect(await app.tracker.unsent()).toEqual([]);
    await app.tracker.appState('active');
    expect(await app.screens()).toEqual([{ Home: [1, 0] }]);
  });

  it('an app that is only inactive was not left', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Paywall');
    await app.tracker.appState('inactive');
    app.wait(60);
    await app.tracker.appState('active');
    expect(await app.screens()).toEqual([{ Paywall: [1, 0] }]);
  });

  it('counts 30 names a day, and those that it has go on', async () => {
    const app = phone();
    await app.tracker.appState('active');
    for (let i = 1; i <= 31; i++) await app.tracker.screen(`Screen ${i}`);
    await app.leave(); // from the one that is too many
    app.wait(5);
    await app.comeBack();
    await app.tracker.screen('Screen 1');
    const [screens] = await app.screens();
    expect(Object.keys(screens!)).toHaveLength(30);
    expect(screens).toMatchObject({ 'Screen 1': [2, 0], 'Screen 30': [1, 0] });
  });

  it('starts over on another day', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Home');
    await app.leave();
    app.wait(DAY / 1000);
    await app.comeBack();
    expect(await app.screens()).toEqual([{ Home: [1, 1] }, { Home: [1, 0] }]);
  });

  it('a second configure() counts nothing twice', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Home');
    app.configure();
    await app.tracker.appState('active');
    await app.tracker.screen('Home');
    expect(await app.screens()).toEqual([{ Home: [1, 0] }]);
    await app.tracker.screen('Paywall');
    await app.leave();
    expect(await app.screens()).toEqual([{ Home: [1, 0], Paywall: [1, 1] }]);
  });

  it('takes any name an app can come up with', async () => {
    const app = phone();
    await app.tracker.appState('active');
    for (const name of ['constructor', 'toString', '7', '"', '']) await app.tracker.screen(name);
    expect((await app.screens())[0]).toMatchObject({ constructor: [1, 0], toString: [1, 0], '7': [1, 0] });
  });

  it('makes one line of at most 60 characters of a name', () => {
    expect(screenName('Paywall')).toBe('Paywall');
    expect(screenName('  user/[id] \n')).toBe('user/[id]');
    expect(screenName('Tab\t\r\nHome')).toBe('Tab Home');
    expect(screenName('Überblick 設定')).toBe('Überblick 設定');
    expect(screenName('x'.repeat(61))).toBe('x'.repeat(60));
    expect(screenName('x'.repeat(59) + '🦔')).toBe('x'.repeat(59));
    expect(screenName('x'.repeat(58) + '🦔 and more')).toBe('x'.repeat(58) + '🦔');
    expect(screenName('x'.repeat(59) + ' and more')).toBe('x'.repeat(59));
    for (const nothing of ['', '  ', '\u0000', undefined, null, 7, {}, ['Home']]) {
      expect(screenName(nothing)).toBeUndefined();
    }
  });
});

describe('SessionTracker: widgets and launch time', () => {
  it('has the newest number of widgets, also when it goes down', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.widgets(3);
    expect(await app.tracker.unsent()).toMatchObject([{ widgets: 3 }]);
    await app.tracker.widgets(0);
    expect(await app.tracker.unsent()).toMatchObject([{ widgets: 0 }]);
    await app.tracker.widgets(250);
    expect(await app.tracker.unsent()).toMatchObject([{ widgets: 99 }]);
    for (const wrong of [-1, 1.5, Number.NaN, '2', null, undefined]) await app.tracker.widgets(wrong);
    expect(await app.tracker.unsent()).toMatchObject([{ widgets: 99 }]);
  });

  it('has the number that arrives just before the next session of the day', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.widgets(1);
    await app.leave();
    app.wait(3600);
    await app.tracker.widgets(2);
    await app.comeBack();
    expect(await app.tracker.unsent()).toMatchObject([{ sessions: 2, widgets: 2 }]);
    // Until somebody looks again, the last number of the day stands.
    await app.leave();
    await app.relaunch();
    expect(await app.tracker.unsent()).toMatchObject([{ sessions: 3, widgets: 2 }]);
  });

  it('knows the widgets of an earlier look when a new record begins', async () => {
    const app = phone();
    await app.tracker.widgets(2); // before the app is in front
    await app.tracker.appState('active');
    await app.leave();
    app.wait(DAY / 1000);
    await app.comeBack();
    expect((await app.tracker.unsent()).map((r) => [r.day, r.widgets])).toEqual([
      ['2026-12-24', 2],
      ['2026-12-25', 2],
    ]);
  });

  it('a launch time that is told after the app was left brings no session back', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(1);
    await app.leave();
    await app.tracker.launched(700);
    expect(await app.tracker.unsent()).toMatchObject([{ sessions: 1, seconds: 1 }]);
    app.wait(3599);
    await app.comeBack();
    app.wait(60);
    await app.leave();
    expect(await app.tracker.unsent()).toMatchObject([
      { sessions: 2, cold: 1, seconds: 61, launches: 1, launchMs: 700 },
    ]);
  });

  it('adds up the launches of a day, and leaves out what is no launch time', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.launched(840);
    await app.leave();
    await app.relaunch();
    await app.tracker.launched(1160);
    for (const wrong of [20_001, -1, Number.NaN, '900', undefined]) await app.tracker.launched(wrong);
    expect(await app.tracker.unsent()).toMatchObject([{ launches: 2, launchMs: 2000 }]);
    await app.tracker.launched(20_000);
    expect(await app.tracker.unsent()).toMatchObject([{ launches: 3, launchMs: 22_000 }]);
  });

  it('a launch that was measured before the app was in front waits for the session', async () => {
    const app = phone();
    await app.tracker.launched(840);
    expect(await app.tracker.unsent()).toEqual([]);
    await app.tracker.appState('active');
    await app.leave();
    app.wait(60);
    await app.comeBack();
    expect(await app.tracker.unsent()).toMatchObject([{ sessions: 2, launches: 1, launchMs: 840 }]);
  });
});

describe('SessionTracker: everything in one record', () => {
  /** A record with all that it can hold. */
  async function full(options?: Options) {
    const app = phone(options);
    await app.tracker.appState('active');
    await app.tracker.widgets(2);
    await app.tracker.launched(840);
    await app.tracker.screen('Home');
    await app.tracker.screen('Paywall');
    app.wait(12);
    return app;
  }

  it('looks as in the contract', async () => {
    const app = await full({ user: 'user_42' });
    await app.leave();
    expect(await app.tracker.unsent()).toEqual([
      {
        appUserId: 'user_42',
        day: '2026-12-24',
        key: expect.stringMatching(/^[0-9a-f]{16}$/),
        sessions: 1,
        cold: 1,
        seconds: 12,
        widgets: 2,
        launches: 1,
        launchMs: 840,
        screens: { Home: [1, 0], Paywall: [1, 1] },
      },
    ]);
  });

  it('another person starts with the same widgets and the screen that is showing, without launches', async () => {
    const app = await full({ user: 'user_1' });
    app.user = 'user_2';
    await app.tracker.userChanged('user_2');
    const [old, fresh] = await app.tracker.unsent();
    // Nobody has left the app, so the old record has no exit.
    expect(old).toMatchObject({ launches: 1, screens: { Home: [1, 0], Paywall: [1, 0] } });
    expect(fresh).toMatchObject({ sessions: 1, widgets: 2, screens: { Paywall: [1, 0] } });
    expect(fresh).not.toHaveProperty('launches');
    expect(fresh).not.toHaveProperty('launchMs');
    await app.leave();
    expect((await app.screens())[1]).toEqual({ Paywall: [1, 1] });
  });

  it('an exit is not taken from the record of somebody else', async () => {
    const app = await full({ user: 'user_1' });
    await app.leave();
    app.user = 'user_2';
    await app.tracker.userChanged('user_2');
    app.wait(5);
    await app.comeBack();
    expect(await app.screens()).toEqual([{ Home: [1, 0], Paywall: [1, 1] }, { Paywall: [1, 0] }]);
  });

  it('moves along with an anonymous person who logs in', async () => {
    const app = await full();
    const [before] = await app.tracker.unsent();
    await app.tracker.userChanged('user_1', '$anon_1');
    expect(await app.tracker.unsent()).toEqual([{ ...before, appUserId: 'user_1' }]);
  });

  it.each([
    ['a screen', (app: SessionTracker) => app.screen('Home')],
    ['the widgets', (app: SessionTracker) => app.widgets(1)],
    ['a launch', (app: SessionTracker) => app.launched(10)],
  ])('goes out again when only %s changed', async (_what, change) => {
    const app = await full();
    await app.tracker.accepted(await app.tracker.unsent());
    expect(await app.tracker.unsent()).toEqual([]);
    await change(app.tracker);
    expect(await app.tracker.unsent()).toHaveLength(1);
  });

  it('an answer does not count for a view that came after the request', async () => {
    const app = await full();
    const sent = await app.tracker.unsent();
    await app.tracker.screen('Home');
    await app.tracker.accepted(sent);
    expect(await app.screens()).toEqual([{ Home: [2, 0], Paywall: [1, 0] }]);
  });

  it('is the same after the app was closed', async () => {
    const app = await full();
    await app.leave();
    const before = await app.tracker.unsent();
    app.launch();
    expect(await app.tracker.unsent()).toEqual(before);
    await app.tracker.accepted(before);
    app.launch();
    expect(await app.tracker.unsent()).toEqual([]);
  });

  it.each([
    ['rh_screens', ['screens']],
    ['rh_widgets', ['widgets']],
    ['rh_launch_time', ['launches', 'launchMs']],
  ])('throws away what was counted when %s is switched off', async (name, parts) => {
    const app = await full();
    await app.leave();
    const [before] = await app.tracker.unsent();
    app.off = [name];
    await app.tracker.switched();
    const expected = { ...before } as Record<string, unknown>;
    for (const part of parts) delete expected[part];
    expect(await app.tracker.unsent()).toEqual([expected]);
    // Nothing of it comes back when it is switched on again.
    app.off = [];
    await app.tracker.switched();
    expect(await app.tracker.unsent()).toEqual([expected]);
  });

  it('records none of the parts while they are switched off', async () => {
    const app = phone();
    app.off = ['rh_screens', 'rh_widgets', 'rh_launch_time'];
    await app.tracker.appState('active');
    await app.tracker.widgets(2);
    await app.tracker.launched(840);
    await app.tracker.screen('Home');
    app.off = [];
    await app.tracker.switched();
    app.wait(5);
    await app.leave();
    expect(Object.keys((await app.tracker.unsent())[0]!)).toEqual([
      'appUserId',
      'day',
      'key',
      'sessions',
      'cold',
      'seconds',
    ]);
  });

  it('does not send a record again only because a part is switched off', async () => {
    const app = await full();
    await app.leave();
    await app.tracker.accepted(await app.tracker.unsent());
    app.off = ['rh_screens'];
    await app.tracker.switched();
    expect(await app.tracker.unsent()).toEqual([]);
  });

  it('discard() forgets all of it, also the screen that is showing', async () => {
    const app = await full();
    await app.leave();
    await app.tracker.discard();
    expect(await app.storage.getItem(KEY)).toBeNull();
    expect(await app.storage.getItem(SCREENS_KEY)).toBeNull();
    app.wait(60);
    await app.comeBack();
    expect(Object.keys((await app.tracker.unsent())[0]!)).not.toContain('screens');
    expect(Object.keys((await app.tracker.unsent())[0]!)).not.toContain('widgets');
  });
});

it('a record never says more than the server takes, however often something happens', () => {
  const record = newRecord('user_1', '2026-12-24', true, widgetCount(100));
  record.sessions = record.cold = 1001;
  record.ms = DAY + 1000;
  for (let i = 0; i < 1001; i++) addLaunch(record, 20_000);
  for (let i = 0; i < 10_001; i++) addView(record, 'Home');
  addView(record, 'Paywall');
  addExit(record, 'Paywall', 1);
  addExit(record, 'Paywall', 1);
  expect(totalsOf(record)).toEqual({
    appUserId: 'user_1',
    day: '2026-12-24',
    key: record.key,
    sessions: 1000,
    cold: 1000,
    seconds: 86_400,
    widgets: 99,
    launches: 1000,
    launchMs: 20_000_000,
    screens: { Home: [10_000, 0], Paywall: [1, 1] },
  });
});

describe('SessionTracker: how the screens are stored', () => {
  const NAMES = Array.from({ length: 30 }, (_, i) => `Settings / notifications / ${'x'.repeat(30)}${10 + i}`);

  it('keeps them beside the rows, which stay as short as before', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Home');
    await app.leave();
    const [record] = await app.tracker.unsent();
    expect(await app.storage.getItem(KEY)).not.toContain('Home');
    expect(JSON.parse((await app.storage.getItem(SCREENS_KEY))!)).toEqual({
      [record!.key]: { Home: [1, 1] },
    });
  });

  it('an app without screens never asks storage for them', async () => {
    const base = memoryStorage();
    const asked: string[] = [];
    const app = phone({
      storage: {
        getItem: async (k) => (asked.push(k), base.getItem(k)),
        setItem: async (k, v) => (asked.push(k), base.setItem(k, v)),
        removeItem: async (k) => (asked.push(k), base.removeItem(k)),
      },
    });
    await app.tracker.appState('active');
    await app.tracker.widgets(2);
    await app.leave();
    await app.relaunch();
    await app.leave();
    expect(new Set(asked)).toEqual(new Set([KEY]));
  });

  it('writes them when a session starts and when the app is left, not at every view', async () => {
    const base = memoryStorage();
    let writes = 0;
    const app = phone({
      storage: {
        ...base,
        setItem: async (k, v) => (k === SCREENS_KEY ? writes++ : 0, base.setItem(k, v)),
      },
    });
    await app.tracker.appState('active');
    for (const name of ['Home', 'Paywall', 'Home']) await app.tracker.screen(name);
    expect(writes).toBe(0);
    await app.leave();
    expect(writes).toBe(1);
    app.wait(60);
    await app.comeBack();
    expect(writes).toBe(2);
  });

  it('both values stay below 2 KB with everything there can be', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.widgets(99);
    for (let i = 0; i < 14; i++) {
      app.wait(86_400);
      await app.tracker.userChanged(`$anon_7e0f9c1a-1c2d-4b3e-9f4a-0123456789${10 + i}`);
      for (let j = 0; j < 9; j++) await app.tracker.launched(20_000);
      for (const name of NAMES) await app.tracker.screen(name);
      app.now = NOON;
    }
    await app.leave();
    const records = await app.tracker.unsent();
    expect(records).toHaveLength(14);
    expect(records.every((r) => Object.keys(r.screens!).length === 30)).toBe(true);
    expect(byteLength(JSON.parse((await app.storage.getItem(KEY))!))).toBeLessThan(2000);
    const stored = (await app.storage.getItem(SCREENS_KEY))!;
    expect(byteLength(JSON.parse(stored))).toBeLessThanOrEqual(2000);
    // The newest record comes first.
    expect(Object.keys(JSON.parse(stored) as object)).toEqual([records[13]!.key]);
    // The rest is known until the app is closed. Then the sessions go on, and so do the names that fitted.
    app.launch();
    const after = await app.tracker.unsent();
    expect(after.map(({ screens: _, ...record }) => record)).toEqual(
      records.map(({ screens: _, ...record }) => record)
    );
    const kept = Object.keys(after[13]!.screens!);
    expect(kept.length).toBeGreaterThan(20);
    expect(kept).toEqual(Object.keys(records[13]!.screens!).slice(0, kept.length));
    expect(after[12]).not.toHaveProperty('screens');
  });

  it('counts characters of other scripts as what they take', async () => {
    const app = phone();
    await app.tracker.appState('active');
    for (let i = 10; i < 40; i++) await app.tracker.screen(`${'設'.repeat(58)}${i}`);
    await app.leave();
    const stored = (await app.storage.getItem(SCREENS_KEY))!;
    expect(new TextEncoder().encode(stored).length).toBeLessThanOrEqual(2000);
    expect(stored).toContain('設');
  });

  it('counts sessions as ever when the screens cannot be stored', async () => {
    const base = memoryStorage();
    let full = false;
    const app = phone({
      storage: {
        ...base,
        setItem: async (k, v) => {
          if (full && k === SCREENS_KEY) throw new Error('value too large');
          await base.setItem(k, v);
        },
      },
    });
    await app.tracker.appState('active');
    await app.tracker.screen('Home');
    app.wait(5);
    await app.leave();
    full = true;
    app.wait(60);
    await app.comeBack();
    await app.tracker.screen('Paywall');
    app.wait(5);
    await app.leave();
    expect(await app.tracker.unsent()).toMatchObject([
      { sessions: 2, seconds: 10, screens: { Home: [2, 1], Paywall: [1, 1] } },
    ]);
    // Another launch goes on from what was stored last.
    app.launch();
    expect(await app.tracker.unsent()).toMatchObject([
      { sessions: 2, seconds: 10, screens: { Home: [1, 1] } },
    ]);
  });

  it('goes on without them when they cannot be read or used', async () => {
    const broken: (() => Promise<string | null>)[] = [
      async () => Promise.reject(new Error('storage is locked')),
      async () => null,
      async () => '{"',
      async () => 'null',
      async () => '7',
    ];
    for (const read of broken) {
      const base = memoryStorage();
      let isBroken = false;
      const app = phone({
        storage: {
          ...base,
          getItem: async (k) => (isBroken && k === SCREENS_KEY ? read() : base.getItem(k)),
        },
      });
      await app.tracker.appState('active');
      await app.tracker.screen('Home');
      await app.leave();
      isBroken = true;
      await app.relaunch();
      await app.tracker.screen('Paywall');
      expect(await app.tracker.unsent()).toMatchObject([
        { sessions: 2, cold: 2, screens: { Paywall: [1, 0] } },
      ]);
    }
  });

  it('takes only numbers that somebody can have counted', async () => {
    const storage = memoryStorage();
    const key = 'aaaaaaaaaaaaaaaa';
    await storage.setItem(
      KEY,
      JSON.stringify({ users: ['u'], rows: [[0, '2026-12-24', key, 1, 1, 0, 0, 'many', 2, -5]], screens: 1 })
    );
    await storage.setItem(
      SCREENS_KEY,
      JSON.stringify({ [key]: { A: [1, 2], B: ['1', 0], C: [0, 0], D: 7, E: [2, 1], F: [1.5, 0], G: null } })
    );
    const app = phone({ storage });
    const [record] = await app.tracker.unsent();
    expect(record).toEqual({
      appUserId: 'u',
      day: '2026-12-24',
      key,
      sessions: 1,
      cold: 1,
      seconds: 0,
      screens: { E: [2, 1] },
    });
  });

  it('forgets the screens of records that are gone', async () => {
    const app = phone();
    await app.tracker.appState('active');
    await app.tracker.screen('Home');
    await app.leave();
    await app.tracker.accepted(await app.tracker.unsent());
    app.off = ['rh_screens'];
    app.wait(DAY / 1000);
    await app.comeBack();
    expect(await app.storage.getItem(SCREENS_KEY)).toBeNull();
    expect(JSON.parse((await app.storage.getItem(KEY))!)).not.toHaveProperty('screens');
  });
});

describe('SessionTracker: beside 0.11.0', () => {
  /** How 0.11.0 reads what is stored, taken from its code. */
  function decode011(raw: string | null) {
    const { users, rows } = JSON.parse(raw ?? 'null') as {
      users: string[];
      rows: [number, string, string, number, number, number, 0 | 1][];
    };
    return rows.flatMap(([index, day, key, sessions, cold, ms, sent]) => {
      const user = users[index];
      if (!user || !day || !key || !(sessions > 0) || !(cold >= 0) || !(ms >= 0)) return [];
      return [{ user, day, key, sessions, cold, ms, sent }];
    });
  }

  it('reads its records, and sends nothing twice or never', async () => {
    const storage = memoryStorage();
    await storage.setItem(
      KEY,
      '{"users":["$anon_1","user_1"],"rows":[' +
        '[0,"2026-12-23","aaaaaaaaaaaaaaaa",2,1,61500,0],' +
        '[1,"2026-12-24","bbbbbbbbbbbbbbbb",3,1,812000,1]]}'
    );
    const app = phone({ storage, user: 'user_1' });
    const waiting = { appUserId: '$anon_1', day: '2026-12-23', key: 'aaaaaaaaaaaaaaaa', sessions: 2, cold: 1, seconds: 61 };
    expect(await app.tracker.unsent()).toEqual([waiting]);
    await app.tracker.appState('active');
    await app.tracker.screen('Home');
    app.wait(8);
    expect(await app.tracker.unsent()).toEqual([
      waiting,
      {
        appUserId: 'user_1',
        day: '2026-12-24',
        key: 'bbbbbbbbbbbbbbbb',
        sessions: 4,
        cold: 2,
        seconds: 820,
        screens: { Home: [1, 0] },
      },
    ]);
  });

  it('writes what 0.11.0 can read, if an app goes back to it', async () => {
    const app = phone({ user: 'user_1' });
    await app.tracker.appState('active');
    await app.tracker.widgets(2);
    await app.tracker.launched(840);
    await app.tracker.screen('Home');
    app.wait(9);
    await app.leave();
    const [record] = await app.tracker.unsent();
    const row = { user: 'user_1', day: '2026-12-24', key: record!.key, sessions: 1, cold: 1, ms: 9000 };
    expect(decode011(await app.storage.getItem(KEY))).toEqual([{ ...row, sent: 0 }]);
    await app.tracker.accepted([record!]);
    expect(decode011(await app.storage.getItem(KEY))).toEqual([{ ...row, sent: 1 }]);
  });

  it('writes the same rows as 0.11.0 where nothing new is known', async () => {
    const app = phone({ user: 'user_1' });
    await app.tracker.appState('active');
    app.wait(9);
    await app.leave();
    const [record] = (await app.tracker.unsent()) as [SessionTotals];
    expect(await app.storage.getItem(KEY)).toBe(
      `{"users":["user_1"],"rows":[[0,"2026-12-24","${record.key}",1,1,9000,0]]}`
    );
  });
});

describe('SessionTracker: configure() again, and broken storage', () => {
  it('a second configure() goes on with the same session', async () => {
    const app = phone();
    await app.tracker.appState('active');
    app.wait(10);
    app.configure();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 20]]);
  });

  it('the first client touches nothing after that', async () => {
    const app = phone();
    const old = app.tracker;
    await old.appState('active');
    app.configure();
    await app.tracker.appState('active');
    app.wait(10);
    await app.leave();
    const stored = await app.storage.getItem(KEY);
    void old.appState('background');
    void old.userChanged('someone');
    await old.discard();
    expect(await old.unsent()).toEqual([]);
    expect(await app.storage.getItem(KEY)).toBe(stored);
  });

  it('does not reject, and goes on, when storage fails', async () => {
    const base = memoryStorage();
    let broken = true;
    const guard = () => {
      if (broken) throw new Error('storage is locked');
    };
    const app = phone({
      storage: {
        getItem: async (k) => (guard(), base.getItem(k)),
        setItem: async (k, v) => (guard(), base.setItem(k, v)),
        removeItem: async (k) => (guard(), base.removeItem(k)),
      },
    });
    await expect(app.tracker.appState('active')).resolves.toBeUndefined();
    await expect(app.tracker.unsent()).resolves.toEqual([]);
    app.wait(5);
    await app.leave();
    broken = false;
    app.wait(60);
    await app.comeBack();
    app.wait(5);
    await app.leave();
    expect(await app.numbers()).toEqual([['2026-12-24', 1, 0, 5]]);
  });

  it('starts over with a stored value it cannot use', async () => {
    for (const raw of ['', 'null', '{"users":[]}', '{"users":["u"],"rows":[[1,"2026-12-24","k",1,1,1,0],[0,"","k",1,1,1,0],[0,"2026-12-24","k",0,1,1,0]]}']) {
      const storage = memoryStorage();
      await storage.setItem(KEY, raw);
      const app = phone({ storage });
      await app.tracker.appState('active');
      expect(await app.numbers()).toEqual([['2026-12-24', 1, 1, 0]]);
    }
  });
});
