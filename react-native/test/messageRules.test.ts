import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MESSAGE_LABELS, messageLabels, unreadLabel, type MessageLabels } from '../src/messageLabels';
import {
  afterAnswer,
  again,
  anew,
  answerOf,
  ASKS_FOR,
  asksAtStart,
  dueAt,
  give,
  hand,
  isNewThread,
  listAfter,
  merged,
  MOST_CHARACTERS,
  MOST_KEYS,
  MOST_OUTGOING,
  MOST_OWNERS,
  nextOf,
  PAUSES,
  pauseAfter,
  retryAfterOf,
  stateOf,
  TRIES_FOR,
  unreadIn,
  type KeyOwner,
  type OutgoingMessage,
  type ToldMessage,
  type ToldThread,
} from '../src/messageRules';
import { makeClient, mockFetch } from './helpers';
import { keyStore } from './messageHelpers';

interface KeyStep {
  do: 'write' | 'reset' | 'login';
  id?: string;
  isGuest?: boolean;
  after?: number;
  keys: string[];
}
interface SendingStep {
  at: number;
  status?: number | null;
  message?: boolean;
  retryAfter?: number;
  opened?: boolean;
  tapped?: boolean;
  opensNew?: boolean;
  state?: string | null;
  next?: number | null;
}
type Told = { seq: number; author: 'customer' | 'team'; body: string; deleted?: boolean };

/** The cases every SDK runs. */
const cases = JSON.parse(readFileSync(new URL('../../docs/messages.json', import.meta.url), 'utf8')) as {
  limits: { characters: number; outgoing: number; keys: number; pauses: number[]; triesFor: number; asksFor: number };
  keys: { case: string; steps: KeyStep[] }[];
  outbox: { case: string; steps: SendingStep[] }[];
  order: {
    case: string;
    outbox: { id: string; thread: string; person?: string; rests?: boolean; stopped?: boolean }[];
    next: string | null;
  }[];
  news: { case: string; known: Told[]; news: Told[]; shown: string[]; seen: number; unread: number }[];
  pauses: { quiet: number; pause: number }[];
  asksAtStart: { case: string; uses: boolean; newest: number | null; asks: boolean }[];
};

const START = Date.parse('2027-01-02T10:00:00Z');

const message = (more: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
  clientId: 'a',
  body: 'Hi',
  threadId: 't1',
  person: 'u1',
  at: START,
  since: START,
  tries: 0,
  ...more,
});

const told = ({ seq, author, body, deleted = false }: Told): ToldMessage => ({
  id: `m${seq}`,
  seq,
  author,
  body,
  at: START,
  deleted,
});

describe('the cases of all three SDKs', () => {
  it('has the same limits', () => {
    expect(MOST_CHARACTERS).toBe(cases.limits.characters);
    expect(MOST_OUTGOING).toBe(cases.limits.outgoing);
    expect(MOST_KEYS).toBe(cases.limits.keys);
    expect(PAUSES.map((ms) => ms / 1000)).toEqual(cases.limits.pauses);
    expect(TRIES_FOR / 1000).toBe(cases.limits.triesFor);
    expect(ASKS_FOR / 1000).toBe(cases.limits.asksFor);
  });

  // Through the real logins, which decide who somebody is.
  it.each(cases.keys)('shows the right keys: $case', async ({ steps }) => {
    const clock = { now: START };
    const store = keyStore();
    const { client } = makeClient(mockFetch(), {}, undefined, () => clock.now, { attestModule: store.module });
    const names = new Map<string, string>();
    for (const [index, step] of steps.entries()) {
      clock.now += (step.after ?? 0) * 1000;
      if (step.do === 'write') await client.messages.writeMessage('Hi');
      else if (step.do === 'reset') await client.reset();
      else await client.identify(step.id as string, undefined, { isGuest: step.isGuest });
      const keys = await client.messages.myKeys();
      for (const key of keys) if (!names.has(key)) names.set(key, `k${names.size + 1}`);
      expect(keys.map((key) => names.get(key)), `step ${index + 1}`).toEqual(step.keys);
    }
  });

  it.each(cases.outbox)('sends like the others: $case', ({ steps }) => {
    let current: OutgoingMessage | undefined = message();
    for (const [index, step] of steps.entries()) {
      const name = `step ${index + 1}`;
      const now = START + step.at * 1000;
      const before = current as OutgoingMessage;
      if (step.opened) current = again(before, now);
      else if (step.tapped) current = anew(before, now);
      else {
        expect(dueAt(before), name).toBeLessThanOrEqual(now);
        const retryAfter = step.retryAfter === undefined ? undefined : step.retryAfter * 1000;
        current = afterAnswer(answerOf(step.status ?? undefined, step.message, retryAfter), before, now);
      }
      expect(current ? stateOf(current, now) : null, name).toBe(step.state);
      if (!current) continue;
      const due = dueAt(current);
      // What was due before is due now.
      const next = due === undefined ? null : Math.max(due, now) / 1000 - START / 1000;
      expect(next, name).toBe(step.next);
      if (step.opensNew) expect(isNewThread(current.threadId), name).toBe(true);
    }
  });

  it.each(cases.order)('keeps the order: $case', ({ outbox, next }) => {
    const waiting = outbox.map(({ id, thread, person = 'u1', rests, stopped }) =>
      message({ clientId: id, threadId: thread, person, rests, isStopped: stopped })
    );
    expect(nextOf(waiting, START)?.clientId ?? null).toBe(next);
  });

  it.each(cases.news)('reads the news: $case', ({ known, news, shown, seen, unread }) => {
    const all = merged(known.map(told), news.map(told));
    expect(all.filter((one) => !one.deleted).map((one) => one.body)).toEqual(shown);
    expect(unreadIn(all, seen)).toBe(unread);
  });

  it('asks less and less often', () => {
    for (const { quiet, pause } of cases.pauses) expect(pauseAfter(quiet * 1000), String(quiet)).toBe(pause * 1000);
  });

  it.each(cases.asksAtStart)('knows when to ask at the start: $case', ({ uses, newest, asks }) => {
    expect(asksAtStart(uses, newest === null ? undefined : START + newest * 1000, START)).toBe(asks);
  });
});

describe('the keys of many people', () => {
  const key = (name: string) => ({ key: name, mark: `m-${name}` });

  it('forgets the ones who wrote the longest ago', () => {
    let owners: KeyOwner[] = [];
    for (let n = 0; n <= MOST_OWNERS; n++) owners = give(owners, [key(`k${n}`)], n, `u${n}`);
    expect(owners).toHaveLength(MOST_OWNERS);
    expect(owners.some(({ id }) => id === 'u0')).toBe(false);
    // Whoever writes again is the newest.
    owners = give(give(owners, [], 99, 'u1'), [key('x')], 100, 'u99');
    expect(owners.some(({ id }) => id === 'u1')).toBe(true);
    expect(owners.some(({ id }) => id === 'u2')).toBe(false);
  });

  it('leaves nothing behind, except for what stays', () => {
    const owners = [{ id: 'g', keys: [key('a'), key('b')], newest: 5 }];
    expect(hand(owners, 'g', 'u')).toEqual([{ id: 'u', keys: [key('a'), key('b')], newest: 5 }]);
    expect(hand(owners, 'g', 'u', new Set(['a']))).toEqual([
      { id: 'g', keys: [key('a')], newest: 5 },
      { id: 'u', keys: [key('b')], newest: 5 },
    ]);
    // Somebody else must not look like a person who has written.
    expect(hand(owners, 'g', 'u', new Set(['a', 'b']))).toEqual(owners);
    expect(hand(owners, 'g', 'g')).toBe(owners);
    expect(hand(owners, 'nobody', 'u')).toBe(owners);
  });
});

describe('a list that comes late', () => {
  const thread = (id: string, rev: number, seq: number): ToldThread => ({
    id,
    rev,
    seenSeq: 0,
    unread: 0,
    last: told({ seq, author: 'customer', body: `${id} ${rev} ${seq}` }),
  });

  it('does not take back what is newer', () => {
    const mine = [thread('t1', 3, 3)];
    expect(listAfter(mine, [thread('t1', 2, 2)], new Set(['t1']))).toEqual(mine);
    // A message that was just sent does not tell the new `rev`.
    expect(listAfter([thread('t1', 2, 3)], [thread('t1', 2, 2)], new Set(['t1']))[0]?.last.seq).toBe(3);
    expect(listAfter(mine, [thread('t1', 4, 2)], new Set(['t1']))[0]?.rev).toBe(4);
  });

  it('keeps a thread that began meanwhile, and no other', () => {
    const mine = [thread('t1', 1, 1), thread('t2', 1, 1)];
    expect(listAfter(mine, [], new Set(['t1'])).map(({ id }) => id)).toEqual(['t2']);
  });
});

describe('when the server asks to wait', () => {
  it('takes whole seconds only', () => {
    expect(retryAfterOf('3600')).toBe(3_600_000);
    expect(retryAfterOf(' 0 ')).toBe(0);
    for (const odd of ['', 'Wed, 21 Oct 2026 07:28:00 GMT', '-5', '1.5', 'Infinity', 'NaN', '9'.repeat(40), null, undefined]) {
      expect(retryAfterOf(odd), String(odd)).toBeUndefined();
    }
  });
});

describe('the words', () => {
  const folder = new URL('../../swift/Sources/RevenueHog/Resources/', import.meta.url);
  const swift = (language: string): Record<string, string> => {
    const text = readFileSync(new URL(`${language}.lproj/Localizable.strings`, folder), 'utf8');
    return Object.fromEntries(
      [...text.matchAll(/"messages\.([^"]+)"\s*=\s*"([^"]*)";/g)].map(([, key = '', value = '']) => [
        key.replace(/[._]([a-z])/g, (_, letter: string) => letter.toUpperCase()),
        value,
      ])
    );
  };

  it('are the ones of the Swift SDK in every language', () => {
    const languages = readdirSync(folder).flatMap((name) => /^(.+)\.lproj$/.exec(name)?.[1] ?? []);
    expect(languages).toHaveLength(17);
    expect(Object.keys(MESSAGE_LABELS)).toHaveLength(17);
    for (const language of languages) {
      const { today, yesterday, ...others } = messageLabels(language) as MessageLabels;
      expect(others, language).toEqual(swift(language));
      expect(today && yesterday, language).toBeTruthy();
    }
  });

  it('never say what the customer must not read', () => {
    for (const text of Object.values(messageLabels('en'))) {
      expect(text).not.toMatch(/chat|ticket|conversation|thread|resolved/i);
    }
  });

  it('say how many are unread', () => {
    expect(unreadLabel(messageLabels('en'), 3)).toBe('Unread: 3');
    expect(unreadLabel(messageLabels('de_AT'), 3)).toBe('Ungelesen: 3');
    expect(messageLabels('xx').title).toBe('Messages');
  });
});
