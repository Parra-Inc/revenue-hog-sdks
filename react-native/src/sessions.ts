/**
 * Sessions: how often and how long the app is used, kept as running totals per
 * user and UTC day (see "Sessions" in docs/automatic-events.md). When the app is
 * left comes from AppState, so it works in Expo Go too, and on Android from the
 * native module where there is one (see capture.ts). The same records hold the
 * screens people saw, the widgets in use and the time launches took.
 */
import {
  LAUNCH_TIME,
  SCREENS,
  SESSIONS,
  WIDGETS,
  type AutomaticEventGate,
  type AutomaticSwitch,
} from './automaticEvents';
import { utcDay } from './churnSurvey';
import type { Logger } from './logger';
import {
  addExit,
  addLaunch,
  addView,
  decode,
  dropParts,
  encode,
  encodeScreens,
  isAccepted,
  namesScreens,
  newRecord,
  numbersOf,
  totalsOf,
  widgetCount,
  type SessionRecord,
  type SessionTotals,
} from './sessionRecords';
import type { StorageAdapter } from './types';

export type { SessionTotals } from './sessionRecords';

const SESSIONS_KEY = 'rh_sessions';
const SCREENS_KEY = 'rh_screens';
/** Coming back this soon continues the session. */
const CONTINUES_MS = 30_000;
/** See `inFrontUntil`. */
const MAX_INACTIVE_MS = 10_000;
const DAY_MS = 86_400_000;
/** The server takes nothing older. */
const MAX_AGE_MS = 7 * DAY_MS;
const MAX_RECORDS = 14;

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
  session?: {
    day: string;
    cold: boolean;
    leftAt?: number;
    /** The screen that got an exit then, which coming back takes away again. */
    leftFrom?: string;
  };
  /** The visit under way began at `at` and is not counted yet, because storage did not answer. */
  uncounted?: { at: number; isNew: boolean };
  /** The screen that is showing, and whether this session has a view of it. */
  screen?: { name: string; counted: boolean };
  /** How many widgets there were at the last look. */
  widgets?: number;
  /** The time this launch took, until there is a session to count it with. */
  launchMs?: unknown;
}

export function newSessionProcess(): SessionProcess {
  return { chain: Promise.resolve(), seen: false };
}

const thisProcess = newSessionProcess();

export interface SessionDeps {
  storage: StorageAdapter;
  now: () => number;
  log: Logger;
  /** Says what may be counted and sent right now. */
  gate: Pick<AutomaticEventGate, 'load' | 'allows' | 'forbids'>;
  appUserId: () => Promise<string>;
  /** Whether JavaScript was loaded before in this process, as far as anybody knows. */
  isReload?: () => boolean | undefined;
  process?: SessionProcess;
}

export class SessionTracker {
  private readonly process: SessionProcess;
  private records: SessionRecord[] | undefined;
  /** What storage has under `SCREENS_KEY`, `''` for nothing. Undefined until that was read. */
  private storedScreens: string | undefined;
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

  /** The app shows this screen now. The same one again is no new view. */
  screen(name: string): Promise<void> {
    return this.run(async () => {
      const { process } = this;
      if (!(await this.allows(SCREENS)) || process.screen?.name === name) return;
      process.screen = { name, counted: false };
      this.countView();
    });
  }

  /** So many of the app's widgets are in use now. */
  widgets(count: unknown): Promise<void> {
    return this.run(async () => {
      if (!(await this.allows(WIDGETS))) return;
      this.process.widgets = widgetCount(count) ?? this.process.widgets;
      if (this.counting) this.counting.record.widgets = this.process.widgets;
    });
  }

  /** The app was started for somebody to see it, and that took so many milliseconds. */
  launched(ms: unknown): Promise<void> {
    return this.run(async () => {
      if (!(await this.allows(LAUNCH_TIME))) return;
      this.process.launchMs = ms;
      this.countLaunch();
    });
  }

  /** The records whose latest numbers, up to this moment, the server does not have yet. */
  async unsent(): Promise<SessionTotals[]> {
    const at = this.deps.now();
    let out: SessionTotals[] = [];
    await this.run(async () => {
      if (!(await this.mayCount())) return;
      if (this.foreground) await this.countVisit();
      this.addTime(this.inFrontUntil(at));
      out = this.keep()
        .filter((record) => !isAccepted(record))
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

  /** Nothing of this session is left for a tracker that comes later. */
  async end(): Promise<void> {
    await this.stop();
    await this.run(async () => {
      const { process } = this;
      this.records = this.counting = undefined;
      process.session = process.screen = process.uncounted = undefined;
      process.widgets = process.launchMs = undefined;
    });
  }

  private async enter(at: number): Promise<void> {
    this.inactiveAt = undefined;
    if (this.foreground) return this.countVisit(); // was only inactive
    this.foreground = true;
    const { process } = this;
    const last = process.session;
    const goesOn =
      last !== undefined &&
      (last.leftAt === undefined || Math.abs(at - last.leftAt) <= CONTINUES_MS);
    if (goesOn) {
      last.leftAt = undefined;
    } else {
      process.session = { day: utcDay(at), cold: !process.seen && !this.deps.isReload?.() };
      process.seen = true;
      if (process.screen) process.screen.counted = false;
    }
    process.uncounted = { at, isNew: !goesOn || process.uncounted?.isNew === true };
    await this.countVisit();
  }

  /** Counts the visit under way, unless that was done. Tried again later when storage does not answer. */
  private async countVisit(): Promise<void> {
    const { uncounted } = this.process;
    if (!uncounted) return;
    if (await this.mayCount()) await this.count(uncounted.at, uncounted.isNew);
    else if (this.deps.gate.forbids(SESSIONS)) this.process.uncounted = undefined;
  }

  /** The app was left. */
  private async leave(at: number): Promise<void> {
    if (!this.foreground) return;
    this.foreground = false;
    const leftAt = this.inFrontUntil(at);
    this.inactiveAt = undefined;
    const { session, screen } = this.process;
    if (session) session.leftAt = leftAt;
    await this.countVisit();
    if (!this.counting) return;
    this.addTime(leftAt);
    if (session && screen?.counted && addExit(this.counting.record, screen.name, 1)) {
      session.leftFrom = screen.name;
    }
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

  private async allows(name: AutomaticSwitch): Promise<boolean> {
    await this.deps.gate.load();
    return this.deps.gate.allows(name);
  }

  /**
   * Whether sessions may be counted. When not, what was counted before goes
   * too, and otherwise the parts of it that are switched off by themselves.
   */
  private async mayCount(): Promise<boolean> {
    const { gate } = this.deps;
    const mayCount = await this.allows(SESSIONS);
    const records = await this.load();
    if (mayCount) {
      if (!gate.allows(WIDGETS)) this.process.widgets = undefined;
      if (!gate.allows(LAUNCH_TIME)) this.process.launchMs = undefined;
      if (!gate.allows(SCREENS)) this.forgetScreen();
      records.forEach((record) => dropParts(record, (part) => gate.allows(part)));
    } else if (gate.forbids(SESSIONS) && (this.counting || records.length > 0)) {
      await this.forget();
    }
    return mayCount;
  }

  /** Counts foreground time from `at` on, and one session more when it is a new one. */
  private async count(at: number, isNew: boolean): Promise<void> {
    const { session } = this.process;
    if (!session) return;
    const records = await this.load();
    this.user ??= await this.deps.appUserId();
    this.process.uncounted = undefined;
    const record = records[records.length - 1];
    const { leftFrom } = session;
    session.leftFrom = undefined;
    if (record?.user === this.user && record.day === session.day) {
      this.counting = { record, since: at };
      record.widgets = this.process.widgets ?? record.widgets;
      if (isNew) {
        record.sessions += 1;
        if (session.cold) record.cold += 1;
      }
      // Back in the same session, the app was not left after all.
      const isBack = leftFrom !== undefined && addExit(record, leftFrom, -1);
      const isSeen = this.countView();
      if (!isNew && !isBack && !isSeen) return;
    } else {
      this.begin(at, this.user);
    }
    this.countLaunch();
    // Stored before anything else happens, so a crash still counts the session.
    await this.save();
  }

  /** A new record, with the running session as its first. The widgets and the screen are the same as before. */
  private begin(at: number, user: string): void {
    const { session, screen, widgets } = this.process;
    if (!session || !this.records) return;
    const record = newRecord(user, session.day, session.cold, widgets);
    this.records.push(record);
    this.counting = { record, since: at };
    if (screen) screen.counted = false;
    this.countView();
  }

  /** Counts a view of the screen that is showing, unless this session has it. Returns whether it did. */
  private countView(): boolean {
    const { counting, process } = this;
    if (!counting || !process.screen || process.screen.counted) return false;
    process.screen.counted = true;
    addView(counting.record, process.screen.name);
    return true;
  }

  private countLaunch(): void {
    if (!this.counting || this.process.launchMs === undefined) return;
    addLaunch(this.counting.record, this.process.launchMs);
    this.process.launchMs = undefined;
  }

  /** Adds the time since the last addition. A clock that was changed adds a day at most, and nothing below zero. */
  private addTime(until: number): void {
    if (!this.counting) return;
    this.counting.record.ms += Math.min(Math.max(until - this.counting.since, 0), DAY_MS);
    this.counting.since = until;
  }

  private async forget(): Promise<void> {
    const { storage } = this.deps;
    this.records = [];
    this.counting = undefined;
    this.process.widgets = this.process.launchMs = undefined;
    this.forgetScreen();
    // First, because only the other value says that there is this one, and not
    // even that after an older version of the SDK wrote it.
    await storage.removeItem(SCREENS_KEY);
    this.storedScreens = '';
    await storage.removeItem(SESSIONS_KEY);
  }

  private forgetScreen(): void {
    this.process.screen = undefined;
    if (this.process.session) this.process.session.leftFrom = undefined;
  }

  private async load(): Promise<SessionRecord[]> {
    if (this.records) return this.records;
    const raw = await this.deps.storage.getItem(SESSIONS_KEY);
    this.storedScreens = namesScreens(raw) ? await this.readScreens() : '';
    this.records = decode(raw, this.storedScreens);
    return this.records;
  }

  private async readScreens(): Promise<string> {
    try {
      return (await this.deps.storage.getItem(SCREENS_KEY)) ?? '';
    } catch {
      return '{}'; // they are there, and the sessions go on without them
    }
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
        (record, i) => record.day >= oldest && (i === records.length - 1 || !isAccepted(record))
      )
      .slice(-MAX_RECORDS);
    return this.records;
  }

  private async save(): Promise<void> {
    const { storage } = this.deps;
    const records = this.keep();
    await this.saveScreens(encodeScreens(records));
    if (records.length === 0) await storage.removeItem(SESSIONS_KEY);
    else await storage.setItem(SESSIONS_KEY, encode(records, this.storedScreens !== ''));
  }

  /**
   * Writes the screens when they changed. If that fails the sessions are stored
   * all the same, and the screens stay as they were stored before.
   */
  private async saveScreens(screens: string): Promise<void> {
    if (screens === this.storedScreens) return;
    const { log, storage } = this.deps;
    try {
      if (screens === '') await storage.removeItem(SCREENS_KEY);
      else await storage.setItem(SCREENS_KEY, screens);
      this.storedScreens = screens;
    } catch (e) {
      log.debug(`sessions: screens not stored, ${messageOf(e)}`);
    }
  }

  /** One thing after the other; never rejects. */
  private run(work: () => Promise<void>): Promise<void> {
    this.process.chain = this.process.chain
      .then(() => (this.stopped ? undefined : work()))
      .catch((e) => {
        this.deps.log.debug(`sessions: ${messageOf(e)}`);
      });
    return this.process.chain;
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
