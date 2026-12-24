import { describe, expect, it } from 'vitest';
import { Logger } from '../src/logger';
import { newSessionProcess, SessionTracker, type SessionProcess } from '../src/sessions';
import { memoryStorage } from '../src/storage';
import type { StorageAdapter } from '../src/types';

const NOON = Date.UTC(2026, 11, 24, 12, 0, 0);
const DAY = 86_400_000;
const KEY = 'rh_sessions';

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
  };
  const create = () =>
    (world.tracker = new SessionTracker({
      storage,
      now: () => world.now,
      log: new Logger('silent'),
      allowed: async () => world.allowed,
      appUserId: async () => world.user,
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
