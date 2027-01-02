/**
 * What the three SDKs do alike with messages between a person and the team. Their
 * tests run the same cases (`docs/messages.json`). Times are in ms.
 */
import type { MessageState } from './types';

/** The server takes no longer one. */
export const MOST_CHARACTERS = 5000;
/** More than these do not wait on the device. */
export const MOST_OUTGOING = 50;
/** As many keys as a request may show. */
export const MOST_KEYS = 5;
/** People who wrote on one device. The ones who did so the longest ago go. */
export const MOST_OWNERS = 20;
/** Between the tries of one round. */
export const PAUSES: readonly number[] = [2000, 10_000, 60_000];
const DAY = 86_400_000;
export const TRIES_FOR = 7 * DAY;
export const ASKS_FOR = 60 * DAY;

/** Opens what was written with it. */
export interface AccessKey {
  key: string;
  /** Names the key in storage without giving it away. */
  mark: string;
}

/**
 * The keys that open the messages of one person on this device. The server shows
 * a message to whoever has the key it was written with, and a user ID alone opens
 * nothing, because anybody can send one.
 */
export interface KeyOwner {
  /** The user ID, or the anonymous one of somebody who has not signed in. */
  id: string;
  /** The first one is for what is written next. */
  keys: AccessKey[];
  /** When the last message came or went, as far as this device knows. */
  newest?: number;
}

/** Gives keys to somebody, and keeps when they last wrote or got an answer. */
export function give(owners: KeyOwner[], keys: AccessKey[], newest: number | undefined, to: string): KeyOwner[] {
  const before = owners.find((one) => one.id === to) ?? { id: to, keys: [] };
  const all = [...before.keys, ...keys.filter(({ key }) => !before.keys.some((known) => known.key === key))];
  const times = [before.newest, newest].filter((time): time is number => time !== undefined);
  const owner: KeyOwner = {
    id: to,
    // The one that writes stays, and the oldest of the others go.
    keys: all.length > MOST_KEYS ? [...all.slice(0, 1), ...all.slice(1 - MOST_KEYS)] : all,
    ...(times.length > 0 ? { newest: Math.max(...times) } : {}),
  };
  return [...owners.filter((one) => one.id !== to), owner].slice(-MOST_OWNERS);
}

/**
 * Somebody has another ID from now on: a guest who signs in. What they wrote goes
 * with them, next to what the new ID has written here before. Nothing stays under
 * the old one, which may be the ID that the app gives to everybody who has not
 * signed in on this device. Except for the keys in `staying`, which are
 * somebody's who may be another person.
 */
export function hand(
  owners: KeyOwner[],
  from: string,
  to: string,
  staying: ReadonlySet<string> = new Set()
): KeyOwner[] {
  const owner = owners.find((one) => one.id === from);
  if (from === to || !owner) return owners;
  const left = owner.keys.filter(({ key }) => staying.has(key));
  const moving = owner.keys.filter(({ key }) => !staying.has(key));
  const rest = owners.flatMap((one) => (one !== owner ? [one] : left.length > 0 ? [{ ...owner, keys: left }] : []));
  return moving.length === 0 && staying.size > 0 ? rest : give(rest, moving, owner.newest, to);
}

/**
 * A message on its way. It is written down before it is sent, and it leaves
 * storage when the server has it.
 */
export interface OutgoingMessage {
  /** Made here. The server stores the same one once, however often it arrives. */
  clientId: string;
  body: string;
  /**
   * The thread it belongs to: `new:` and the `clientId` of the first message as
   * long as the server does not know the thread.
   */
  threadId: string;
  /**
   * Who wrote it: the mark of their key. The key goes with them when a guest signs
   * in, and so does the message.
   */
  person: string;
  kind?: string;
  metadata?: Record<string, string>;
  /** When it was written, by the clock of this device. */
  at: number;
  /** When the sending began, for the week after which it ends. */
  since: number;
  /** How often it failed in this round. */
  tries: number;
  /** The pause between two tries. */
  pausesUntil?: number;
  /** The round is over. The next start of the app begins another one. */
  rests?: boolean;
  /** What the server asked for. Nothing makes that shorter. */
  notBefore?: number;
  /** Only the person starts it again. */
  isStopped?: boolean;
}

export const newThread = (clientId: string): string => `new:${clientId}`;
export const isNewThread = (threadId: string): boolean => threadId.startsWith('new:');

/** What the server said about a message. */
export type MessageAnswer =
  | 'stored'
  /** Nobody gets to see it, and the writer is not told. */
  | 'accepted'
  /** The app takes no messages. */
  | 'off'
  /** There is no such thread for this device. */
  | 'gone'
  /** It will never be taken. */
  | 'refused'
  /** Nobody answered, or not now. `after` is what the server asked for. */
  | { after: number | undefined };

/** `status` is undefined when nobody answered. */
export function answerOf(status: number | undefined, hasMessage = false, retryAfter?: number): MessageAnswer {
  if (status === undefined) return { after: undefined };
  if (status >= 200 && status < 300) return hasMessage ? 'stored' : 'accepted';
  if (status === 403) return 'off';
  if (status === 410) return 'gone';
  if (status === 429 || (status >= 500 && status < 600)) return { after: retryAfter };
  return 'refused';
}

/** `Retry-After` in ms. A date, a fraction or anything else counts as if it were not there. */
export function retryAfterOf(header: string | null | undefined): number | undefined {
  const text = header?.trim() ?? '';
  return /^\d{1,9}$/.test(text) ? Number(text) * 1000 : undefined;
}

/** The message after that answer. Undefined when it is done. */
export function afterAnswer(answer: MessageAnswer, message: OutgoingMessage, now: number): OutgoingMessage | undefined {
  const { pausesUntil: _over, ...next }: OutgoingMessage = message;
  switch (answer) {
    case 'stored':
    case 'accepted':
      return undefined;
    case 'gone':
      return { ...next, threadId: newThread(message.clientId) };
    case 'off':
      return { ...next, rests: true };
    case 'refused':
      return { ...next, isStopped: true };
  }
  if (answer.after !== undefined) return { ...next, notBefore: now + answer.after };
  const pause = PAUSES[message.tries];
  return { ...next, tries: message.tries + 1, ...(pause === undefined ? { rests: true } : { pausesUntil: now + pause }) };
}

/** The app was opened, or the server can be reached again: another round. */
export function again(message: OutgoingMessage, now: number): OutgoingMessage {
  if (message.isStopped) return message;
  if (now - message.since > TRIES_FOR) return { ...message, isStopped: true };
  const { pausesUntil: _over, rests: _rested, ...next } = message;
  return { ...next, tries: 0 };
}

/** The person wants it sent after all. */
export function anew(message: OutgoingMessage, now: number): OutgoingMessage {
  return again({ ...message, since: now, isStopped: false }, now);
}

export function stateOf(message: OutgoingMessage, now: number): MessageState {
  if (message.isStopped) return 'notSent';
  return message.rests || (message.notBefore ?? now) > now ? 'waiting' : 'sending';
}

/** When it may go out. Undefined when nothing but another round brings it back. */
export function dueAt(message: OutgoingMessage): number | undefined {
  if (message.isStopped || message.rests) return undefined;
  return Math.max(message.pausesUntil ?? 0, message.notBefore ?? 0);
}

/**
 * The message of each thread that goes first. Within a thread they keep their
 * order, and one that was given up holds up nobody.
 */
export function firstOf(outbox: readonly OutgoingMessage[]): OutgoingMessage[] {
  const threads = new Set<string>();
  return outbox.filter((message) => {
    const thread = `${message.person}\n${message.threadId}`;
    if (message.isStopped || threads.has(thread)) return false;
    threads.add(thread);
    return true;
  });
}

/** The message that goes out now. */
export function nextOf(outbox: readonly OutgoingMessage[], now: number): OutgoingMessage | undefined {
  return firstOf(outbox).find((message) => (dueAt(message) ?? Infinity) <= now);
}

/** A message as the server tells it. */
export interface ToldMessage {
  id: string;
  /** Its number in the thread. */
  seq: number;
  author: 'customer' | 'team';
  body: string;
  at: number;
  /** The team took it back, and the text is gone. */
  deleted: boolean;
  /** The ID that the device gave it, for its own messages. */
  clientId?: string;
}

/** A thread as the server tells it. */
export interface ToldThread {
  id: string;
  /** Goes up with every change in the thread. */
  rev: number;
  seenSeq: number;
  unread: number;
  last: ToldMessage;
}

/**
 * What is there after an answer with news. A message that changed replaces the one
 * with its number, and the number is the order.
 */
export function merged(known: readonly ToldMessage[], news: readonly ToldMessage[]): ToldMessage[] {
  const bySeq = new Map([...known, ...news].map((message) => [message.seq, message]));
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The list of threads after an answer. `asked` are the ones that were known when
 * the question went out. What came since then is newer than the answer, and a
 * thread that began since then is not missing because it was deleted.
 */
export function listAfter(
  mine: readonly ToldThread[],
  told: readonly ToldThread[],
  asked: ReadonlySet<string>
): ToldThread[] {
  const isNewer = (one: ToldThread, other: ToldThread): boolean =>
    one.rev === other.rev ? one.last.seq > other.last.seq : one.rev > other.rev;
  const list = told.map((thread) => {
    const own = mine.find(({ id }) => id === thread.id);
    return own && isNewer(own, thread) ? own : thread;
  });
  return [...list, ...mine.filter(({ id }) => !asked.has(id) && !told.some((thread) => thread.id === id))];
}

/** How many messages of the team were never on the screen. */
export function unreadIn(messages: readonly ToldMessage[], seen: number): number {
  return messages.filter((message) => message.author === 'team' && !message.deleted && message.seq > seen).length;
}

/**
 * How long the open screen waits before it asks again. `quiet` is how long ago it
 * was opened, or the last message came or went.
 */
export function pauseAfter(quiet: number): number {
  if (quiet < 30_000) return 3000;
  return quiet < 120_000 ? 10_000 : 30_000;
}

/**
 * Whether the start of the app is worth a question: the app shows messages or
 * their number, and this person has written in the last 60 days, or got an answer.
 * Everybody else never asks.
 */
export function asksAtStart(usesMessages: boolean, newest: number | undefined, now: number): boolean {
  return usesMessages && newest !== undefined && now - newest < ASKS_FOR;
}
