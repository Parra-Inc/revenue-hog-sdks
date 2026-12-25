/**
 * The records behind the daily totals: what one holds, what of it is sent, and
 * how it is stored. See "Sessions" and "More in the same record" in
 * docs/automatic-events.md.
 */
import { LAUNCH_TIME, SCREENS, WIDGETS } from './automaticEvents';
import { hexKey } from './ids';
import { byteLength } from './storage';

/** The server refuses a record above these, or leaves the part out. */
const MAX_SESSIONS = 1000;
const MAX_SECONDS = 86_400;
const MAX_WIDGETS = 99;
const MAX_LAUNCHES = 1000;
const MAX_VIEWS = 10_000;
/** Names after these are not counted that day. */
const MAX_SCREENS = 30;
const MAX_SCREEN_NAME = 60;
/** iOS starts some processes ahead of time, and those look like very slow launches. */
const MAX_LAUNCH_MS = 20_000;
/** A secure store may take 2 KB per value. */
const MAX_STORED_SCREENS = 2000;

/** How often a screen was shown, and how often the app was left from it. */
export type Visits = [views: number, exits: number];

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
  /** How many of the app's widgets are in use. Left out when nobody knows, which is not zero. */
  widgets?: number;
  /** The launches that were measured, and the milliseconds they took together. */
  launches?: number;
  launchMs?: number;
  screens?: Record<string, Visits>;
}

/** One record as it is kept: in milliseconds, so that many short visits add up. */
export interface SessionRecord {
  user: string;
  day: string;
  key: string;
  sessions: number;
  cold: number;
  ms: number;
  widgets?: number;
  launches: number;
  launchMs: number;
  screens: Map<string, Visits>;
  /** The numbers the server accepted last, as `numbersOf` writes them. */
  accepted?: string;
}

/** A new record with its first session. */
export function newRecord(user: string, day: string, cold: boolean, widgets?: number): SessionRecord {
  return {
    user,
    day,
    key: hexKey(),
    sessions: 1,
    cold: cold ? 1 : 0,
    ms: 0,
    widgets,
    launches: 0,
    launchMs: 0,
    screens: new Map(),
  };
}

export function totalsOf(record: SessionRecord): SessionTotals {
  const sessions = Math.min(record.sessions, MAX_SESSIONS);
  const launches = Math.min(record.launches, MAX_LAUNCHES);
  const launchMs = Math.min(record.launchMs, launches * MAX_LAUNCH_MS);
  return {
    appUserId: record.user,
    day: record.day,
    key: record.key,
    sessions,
    cold: Math.min(record.cold, sessions),
    seconds: Math.min(Math.floor(record.ms / 1000), MAX_SECONDS),
    ...(record.widgets === undefined ? {} : { widgets: record.widgets }),
    ...(launches > 0 ? { launches, launchMs } : {}),
    ...(record.screens.size > 0 ? { screens: Object.fromEntries(record.screens) } : {}),
  };
}

/** What the server has to know. A record that changed in none of it is not sent again. */
export function numbersOf({ appUserId, day, key, ...numbers }: SessionTotals): string {
  return JSON.stringify(numbers);
}

/** Whether the server has this record as it is now. */
export function isAccepted(record: SessionRecord): boolean {
  return record.accepted === numbersOf(totalsOf(record));
}

/** Takes the parts out that may not be recorded any more. Without them nothing new is left to send. */
export function dropParts(record: SessionRecord, allows: (part: string) => boolean): void {
  const wasAccepted = isAccepted(record);
  if (!allows(WIDGETS)) record.widgets = undefined;
  if (!allows(LAUNCH_TIME)) record.launches = record.launchMs = 0;
  if (!allows(SCREENS)) record.screens.clear();
  if (wasAccepted) record.accepted = numbersOf(totalsOf(record));
}

/** A number of widgets as the server takes it, or undefined for anything else. */
export function widgetCount(count: unknown): number | undefined {
  return isWhole(count) ? Math.min(count, MAX_WIDGETS) : undefined;
}

export function addLaunch(record: SessionRecord, ms: unknown): void {
  if (!isWhole(ms) || ms > MAX_LAUNCH_MS) return;
  record.launches += 1;
  record.launchMs += ms;
}

/** A screen's name as the server takes it: one line, 60 characters at most. Undefined when nothing is left. */
export function screenName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  // Never ends in the middle of a character that takes two places.
  const end = /[\ud800-\udbff]/.test(name.charAt(MAX_SCREEN_NAME - 1)) ? MAX_SCREEN_NAME - 1 : MAX_SCREEN_NAME;
  return name.slice(0, end).trim() || undefined;
}

export function addView(record: SessionRecord, screen: string): void {
  const [views, exits] = record.screens.get(screen) ?? [0, 0];
  if (views === 0 && record.screens.size >= MAX_SCREENS) return;
  record.screens.set(screen, [Math.min(views + 1, MAX_VIEWS), exits]);
}

/** The app was left from this screen, or with -1 it was not after all. Returns whether that changed anything. */
export function addExit(record: SessionRecord, screen: string, by: 1 | -1): boolean {
  const [views, exits] = record.screens.get(screen) ?? [0, 0];
  const now = Math.min(Math.max(exits + by, 0), views);
  if (now === exits) return false;
  record.screens.set(screen, [views, now]);
  return true;
}

/**
 * The stored form is short, because a secure store may take 2 KB per value and
 * is slow: each user ID once, then one row per record. 14 rows of one user are
 * about 700 characters. What came with 0.12.0 stands at the end, where 0.11.0
 * does not look.
 */
interface Stored {
  users: string[];
  rows: [
    user: number,
    day: string,
    key: string,
    sessions: number,
    cold: number,
    ms: number,
    sent: 0 | 1,
    widgets?: number | null,
    launches?: number,
    launchMs?: number,
  ][];
  /** There are screens as well, in the value of their own. Without this nobody looks for it. */
  screens?: 1;
}

export function encode(records: SessionRecord[], hasScreens: boolean): string {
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
      isAccepted(r) ? 1 : 0,
      ...(r.widgets !== undefined || r.launches > 0
        ? ([r.widgets ?? null, r.launches, r.launchMs] as const)
        : ([] as const)),
    ]),
    ...(hasScreens ? { screens: 1 } : {}),
  };
  return JSON.stringify(stored);
}

/**
 * The screens of all records by their keys, or `''` when there are none. Thirty
 * names can be longer than the rows, so they have a value of their own. What
 * does not fit into it, the oldest record first, is only known until the app is
 * closed: another launch on the same day counts on without it.
 */
export function encodeScreens(records: SessionRecord[]): string {
  const stored: Record<string, Record<string, Visits>> = {};
  let text = '';
  for (const { key, screens } of [...records].reverse()) {
    for (const [name, visits] of screens) {
      (stored[key] ??= {})[name] = visits;
      if (byteLength(stored) > MAX_STORED_SCREENS) return text;
      text = JSON.stringify(stored);
    }
  }
  return text;
}

/** Whether `raw`, which `encode` or 0.11.0 has written, says that there are screens too. */
export function namesScreens(raw: string | null): boolean {
  return parse<Stored>(raw).screens === 1;
}

/** The records in `raw`, with the screens that `encodeScreens` has written. */
export function decode(raw: string | null, rawScreens: string): SessionRecord[] {
  const { users, rows } = parse<Stored>(raw);
  const allScreens = parse<Record<string, unknown>>(rawScreens);
  if (!Array.isArray(users) || !Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (!Array.isArray(row)) return [];
    const [index, day, key, sessions, cold, ms, sent, widgets, launches, launchMs] = row;
    const user = users[index];
    if (!user || !day || !key || !(sessions > 0) || !(cold >= 0) || !(ms >= 0)) return [];
    const wasMeasured = isWhole(launches) && isWhole(launchMs);
    const record: SessionRecord = {
      user,
      day,
      key,
      sessions,
      cold,
      ms,
      widgets: widgetCount(widgets),
      launches: wasMeasured ? launches : 0,
      launchMs: wasMeasured ? launchMs : 0,
      screens: decodeScreens(allScreens[key]),
    };
    if (sent) record.accepted = numbersOf(totalsOf(record));
    return [record];
  });
}

function decodeScreens(stored: unknown): SessionRecord['screens'] {
  const screens: SessionRecord['screens'] = new Map();
  if (!stored || typeof stored !== 'object') return screens;
  for (const [name, visits] of Object.entries(stored)) {
    const [views, exits] = Array.isArray(visits) ? (visits as unknown[]) : [];
    if (isWhole(views) && isWhole(exits) && views > 0 && exits <= views) screens.set(name, [views, exits]);
  }
  return screens;
}

/** Nothing stored yet and nothing usable are the same. */
function parse<T extends object>(raw: string | null): Partial<T> {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown;
    return parsed !== null && typeof parsed === 'object' ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

function isWhole(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}
