/**
 * Sessions: how often and how long the app is used, kept as running totals per
 * user and UTC day (see "Sessions" in docs/automatic-events.md). When the app is
 * left comes from AppState, so it works in Expo Go too, and on Android from the
 * native module where there is one (see capture.ts).
 */
import { utcDay } from './churnSurvey';
import { hexKey } from './ids';
import type { Logger } from './logger';
import type { StorageAdapter } from './types';

const SESSIONS_KEY = 'rh_sessions';
/** Coming back this soon continues the session. */
const CONTINUES_MS = 30_000;
/** See `inFrontUntil`. */
const MAX_INACTIVE_MS = 10_000;
const DAY_MS = 86_400_000;
/** The server takes nothing older. */
const MAX_AGE_MS = 7 * DAY_MS;
const MAX_RECORDS = 14;
/** The server refuses a record above these. */
const MAX_SESSIONS = 1000;
const MAX_SECONDS = 86_400;

/** One record as it is sent. */
export interface SessionTotals {
  appUserId: string;
  /** The UTC day the sessions started on, YYYY-MM-DD. */
  day: string;
  key: string;
  sessions: number;
  /** How many of them were the first of their process. */
  cold: number;
  /** Time in the foreground, all of them together. */
  seconds: number;
}

/** One record as it is kept: in milliseconds, so that many short visits add up. */
interface SessionRecord {
  user: string;
  day: string;
  key: string;
  sessions: number;
  cold: number;
  ms: number;
  /** The numbers the server accepted last, as `numbersOf` writes them. */
  accepted?: string;
}

/**
 * What belongs to the process and not to one `configure()`: calling that again
 * is neither a new session nor a new process.
 */
export interface SessionProcess {
  /** Everything runs on this one chain, in the order it happened. It waits for storage, never for the network. */
  chain: Promise<void>;
  /** A session was seen, so the next one is not the first of this process. */
  seen: boolean;
  /** The session that is running, or that was left at `leftAt` and may still go on. */
  session?: { day: string; cold: boolean; leftAt?: number };
}

export function newSessionProcess(): SessionProcess {
  return { chain: Promise.resolve(), seen: false };
}

const thisProcess = newSessionProcess();

export interface SessionDeps {
  storage: StorageAdapter;
  now: () => number;
  log: Logger;
  /** Whether sessions may be counted and sent right now. */
  allowed: () => Promise<boolean>;
  appUserId: () => Promise<string>;
  process?: SessionProcess;
}

export class SessionTracker {
  private readonly process: SessionProcess;
  private records: SessionRecord[] | undefined;
  private user: string | undefined;
  private foreground = false;
  /** Since when the app is only inactive, while it is. */
  private inactiveAt: number | undefined;
  /** The record that foreground time goes to, and since when it has not been added. */
  private counting: { record: SessionRecord; since: number } | undefined;
  private stopped = false;

  constructor(private readonly deps: SessionDeps) {
    this.process = deps.process ?? thisProcess;
  }

  /**
   * The app is `active`, `inactive` or in the `background`, or was `active`
   * already at launch. Never rejects.
   */
  appState(
    state: string,
    // Taken now: the chain may be waiting for storage.
    at: number = this.deps.now()
  ): Promise<void> {
    return this.run(async () => {
      if (state === 'active') await this.enter(at);
      else if (state === 'background') await this.leave(at);
      else if (state === 'inactive' && this.foreground) this.inactiveAt ??= at;
    });
  }

  /**
   * The app belongs to another user ID now. With `movedFrom` it is the same
   * person, who was anonymous until now, and the records move along with their
   * keys. Otherwise the record is closed and a new one begins, which counts the
   * session that is running as its first.
   */
  userChanged(to: string, movedFrom?: string | null): Promise<void> {
    const at = this.deps.now();
    return this.run(async () => {
      this.user = to;
      const records = await this.load();
      let changed = false;
      for (const record of records) {
        if (record.user !== movedFrom) continue;
        record.user = to;
        changed = true;
      }
      const { counting } = this;
      if (counting && counting.record.user !== to) {
        this.addTime(this.inFrontUntil(at));
        this.begin(at, to);
        changed = true;
      }
      if (changed) await this.save();
    });
  }

  /** The records whose latest numbers, up to this moment, the server does not have yet. */
  async unsent(): Promise<SessionTotals[]> {
    const at = this.deps.now();
    let out: SessionTotals[] = [];
    await this.run(async () => {
      if (!(await this.mayCount())) return;
      await this.load();
      this.addTime(this.inFrontUntil(at));
      out = this.keep()
        .filter((record) => record.accepted !== numbersOf(totalsOf(record)))
        .map(totalsOf);
    });
    return out;
  }

  /** The server has these numbers now. */
  accepted(sent: SessionTotals[]): Promise<void> {
    if (sent.length === 0) return Promise.resolve();
    return this.run(async () => {
      for (const record of await this.load()) {
        const totals = sent.find((s) => s.key === record.key);
        if (totals) record.accepted = numbersOf(totals);
      }
      // Also for the time of a session that goes on: after a crash the totals
      // have to continue from here, because lower numbers change nothing.
      await this.save();
    });
  }

  /** Throws away what was counted. Nothing is counted until `switched` finds it allowed again. */
  discard(): Promise<void> {
    return this.run(() => this.forget());
  }

  /** The switches changed: stops and forgets, or begins with the session that is running. */
  switched(): Promise<void> {
    const at = this.deps.now();
    return this.run(async () => {
      if ((await this.mayCount()) && this.foreground && !this.counting) await this.count(at, true);
    });
  }

  /**
   * `configure()` runs again. The next tracker carries on with this session,
   * and this one, whose copy of the records gets old, touches nothing any more.
   */
  stop(): Promise<void> {
    const at = this.deps.now();
    return this.run(async () => {
      this.stopped = true;
      if (!this.counting) return;
      this.addTime(this.inFrontUntil(at));
      await this.save();
    });
  }

  private async enter(at: number): Promise<void> {
    this.inactiveAt = undefined;
    if (this.foreground) return; // was only inactive
    this.foreground = true;
    const { process } = this;
    const last = process.session;
    const goesOn =
      last !== undefined &&
      (last.leftAt === undefined || Math.abs(at - last.leftAt) <= CONTINUES_MS);
    if (goesOn) {
      last.leftAt = undefined;
    } else {
      process.session = { day: utcDay(at), cold: !process.seen };
      process.seen = true;
    }
    if (await this.mayCount()) await this.count(at, !goesOn);
  }

  /** The app was left. */
  private async leave(at: number): Promise<void> {
    if (!this.foreground) return;
    this.foreground = false;
    const leftAt = this.inFrontUntil(at);
    this.inactiveAt = undefined;
    if (this.process.session) this.process.session.leftAt = leftAt;
    if (!this.counting) return;
    this.addTime(leftAt);
    this.counting = undefined;
    await this.save();
  }

  /**
   * Until when the app was surely in front. JavaScript can be frozen before it
   * hears that the app was left, and learns it when the app is opened again,
   * hours later. iOS reports `inactive` a moment earlier, so when that is long
   * ago the time since then does not count until the app is active again: too
   * few seconds are better than a night too many.
   */
  private inFrontUntil(at: number): number {
    return this.inactiveAt === undefined ? at : Math.min(at, this.inactiveAt + MAX_INACTIVE_MS);
  }

  /** Whether sessions may be counted. When not, what was counted before goes too. */
  private async mayCount(): Promise<boolean> {
    if (await this.deps.allowed()) return true;
    if (this.counting || (await this.load()).length > 0) await this.forget();
    return false;
  }

  /** Counts foreground time from `at` on, and one session more when it is a new one. */
  private async count(at: number, isNew: boolean): Promise<void> {
    const { session } = this.process;
    if (!session) return;
    const records = await this.load();
    this.user ??= await this.deps.appUserId();
    const record = records[records.length - 1];
    if (record?.user === this.user && record.day === session.day) {
      this.counting = { record, since: at };
      if (!isNew) return;
      record.sessions += 1;
      if (session.cold) record.cold += 1;
    } else {
      this.begin(at, this.user);
    }
    // Stored before anything else happens, so a crash still counts the session.
    await this.save();
  }

  /** A new record, with the running session as its first. */
  private begin(at: number, user: string): void {
    const { session } = this.process;
    if (!session || !this.records) return;
    const record: SessionRecord = {
      user,
      day: session.day,
      key: hexKey(),
      sessions: 1,
      cold: session.cold ? 1 : 0,
      ms: 0,
    };
    this.records.push(record);
    this.counting = { record, since: at };
  }

  /** Adds the time since the last addition. A clock that was changed adds a day at most, and nothing below zero. */
  private addTime(until: number): void {
    if (!this.counting) return;
    this.counting.record.ms += Math.min(Math.max(until - this.counting.since, 0), DAY_MS);
    this.counting.since = until;
  }

  private forget(): Promise<void> {
    this.records = [];
    this.counting = undefined;
    return this.deps.storage.removeItem(SESSIONS_KEY);
  }

  private async load(): Promise<SessionRecord[]> {
    this.records ??= decode(await this.deps.storage.getItem(SESSIONS_KEY));
    return this.records;
  }

  /**
   * Drops what no longer matters: records the server has, except the last one,
   * which can go on, those that are too old for it, and the oldest above the
   * limit.
   */
  private keep(): SessionRecord[] {
    const records = this.records ?? [];
    const oldest = utcDay(this.deps.now() - MAX_AGE_MS);
    this.records = records
      .filter(
        (record, i) =>
          record.day >= oldest &&
          (i === records.length - 1 || record.accepted !== numbersOf(totalsOf(record)))
      )
      .slice(-MAX_RECORDS);
    return this.records;
  }

  private async save(): Promise<void> {
    const records = this.keep();
    if (records.length === 0) await this.deps.storage.removeItem(SESSIONS_KEY);
    else await this.deps.storage.setItem(SESSIONS_KEY, encode(records));
  }

  /** One thing after the other; never rejects. */
  private run(work: () => Promise<void>): Promise<void> {
    this.process.chain = this.process.chain
      .then(() => (this.stopped ? undefined : work()))
      .catch((e) => {
        this.deps.log.debug(`sessions: ${e instanceof Error ? e.message : String(e)}`);
      });
    return this.process.chain;
  }
}

function totalsOf(record: SessionRecord): SessionTotals {
  const sessions = Math.min(record.sessions, MAX_SESSIONS);
  return {
    appUserId: record.user,
    day: record.day,
    key: record.key,
    sessions,
    cold: Math.min(record.cold, sessions),
    seconds: Math.min(Math.floor(record.ms / 1000), MAX_SECONDS),
  };
}

function numbersOf(totals: SessionTotals): string {
  return `${totals.sessions}/${totals.cold}/${totals.seconds}`;
}

/**
 * The stored form is short, because a secure store may take 2 KB per value and
 * is slow: each user ID once, then one row per record. 14 rows of one user are
 * about 700 characters.
 */
interface Stored {
  users: string[];
  rows: [user: number, day: string, key: string, sessions: number, cold: number, ms: number, sent: 0 | 1][];
}

function encode(records: SessionRecord[]): string {
  const users = [...new Set(records.map((record) => record.user))];
  const stored: Stored = {
    users,
    rows: records.map((r) => [
      users.indexOf(r.user),
      r.day,
      r.key,
      r.sessions,
      r.cold,
      Math.round(r.ms),
      r.accepted === numbersOf(totalsOf(r)) ? 1 : 0,
    ]),
  };
  return JSON.stringify(stored);
}

function decode(raw: string | null): SessionRecord[] {
  try {
    const { users, rows } = JSON.parse(raw ?? 'null') as Stored;
    return rows.flatMap(([index, day, key, sessions, cold, ms, sent]) => {
      const user = users[index];
      if (!user || !day || !key || !(sessions > 0) || !(cold >= 0) || !(ms >= 0)) return [];
      const record: SessionRecord = { user, day, key, sessions, cold, ms };
      if (sent) record.accepted = numbersOf(totalsOf(record));
      return [record];
    });
  } catch {
    // nothing stored yet, or nothing usable
    return [];
  }
}
