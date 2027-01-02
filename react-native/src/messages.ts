import type { DeviceContext } from './device';
import { uuid } from './ids';
import type { Logger } from './logger';
import {
  afterAnswer,
  again,
  anew,
  answerOf,
  asksAtStart,
  dueAt,
  firstOf,
  give,
  hand,
  isNewThread,
  listAfter,
  merged,
  MOST_CHARACTERS,
  MOST_OUTGOING,
  newThread,
  nextOf,
  retryAfterOf,
  stateOf,
  unreadIn,
  type KeyOwner,
  type MessageAnswer,
  type OutgoingMessage,
  type ToldMessage,
  type ToldThread,
} from './messageRules';
import { endOf, NO_MESSAGES, type MessageHub, type MessageNews, type ShownMessage } from './messageHub';
import type { KeyRing, Outbox } from './messageStore';
import { byteLength } from './storage';
import type { HttpResponse, MessageState, SendMessageOptions, SendMessageResult, ThreadMessage } from './types';

export const ACCESS_KEY_HEADER = 'X-RevenueHog-Access-Key';
export const WRITE_PATH = '/api/sdk/v1/messages';
export const THREADS_PATH = '/api/sdk/v1/threads';
export const NEWS_PATH = '/api/sdk/v1/threads/messages';
export const SEEN_PATH = '/api/sdk/v1/threads/seen';

const MAX_METADATA_JSON = 8192;
/** The launch and the first `active` arrive together. */
const SAME_START = 10_000;
/** `fetch` on Android waits forever for a connection that hangs. */
const LONGEST_REQUEST = 30_000;
const SHORTEST_TIMER = 500;
const LONGEST_TIMER = 3_600_000;

/**
 * - `notRunning`: the SDK is not configured, or off for this launch.
 * - `noAnswer`: the server did not answer.
 * - `notFound`: this person has no such thread.
 */
export type MessagesErrorCode = 'notRunning' | 'noAnswer' | 'notFound';

/** What `messageThreads()` and `messages()` reject with. */
export class MessagesError extends Error {
  constructor(readonly code: MessagesErrorCode) {
    super(
      {
        notRunning: 'The SDK is not running.',
        noAnswer: 'The server did not answer.',
        notFound: 'This person has no such thread.',
      }[code]
    );
    this.name = 'MessagesError';
  }
}

/**
 * Counts how often somebody else may have become the current user, and lets others
 * wait while that is under way.
 */
export class Changes {
  count = 0;
  private underway = 0;
  private last: Promise<void> = Promise.resolve();

  get isUnderway(): boolean {
    return this.underway > 0;
  }

  /** Returns what ends it. */
  begin(): () => void {
    this.count++;
    this.underway++;
    let isOver = false;
    let resolve = (): void => {};
    const one = new Promise<void>((done) => {
      resolve = done;
    });
    this.last = this.last.then(() => one);
    return () => {
      if (isOver) return;
      isOver = true;
      this.underway--;
      resolve();
    };
  }

  /** Resolves when none is under way, with the count. */
  async settled(): Promise<number> {
    for (let last; last !== this.last; ) {
      last = this.last;
      await last;
    }
    return this.count;
  }
}

/** Who uses the app. */
export interface Me {
  id: string;
  /** Proves that the user and the anonymous one are the same person. Undefined as long as nobody logged in. */
  anonymousId?: string;
  userHash?: string;
}

/** What the messages need from the client. */
export interface MessagesHost {
  device: DeviceContext;
  log: Logger;
  now: () => number;
  me: () => Promise<Me>;
  /** One try. Null when nobody answered. */
  post: (path: string, body: string, keys: string[]) => Promise<HttpResponse | null>;
  isForeground: () => boolean;
  /** The user ID is being replaced. Takes as long as storage does. */
  handover: Changes;
  /** `identify()` or `reset()` was called and waits for its turn, perhaps behind a slow request. */
  logins: Changes;
}

/**
 * What is known of the messages of the person who uses the app. Only in memory:
 * what the team wrote is nowhere on the device but on the screen. Somebody else
 * gets a new one.
 */
class Box {
  isOn = true;
  replies = false;
  isKnown = false;
  threads: ToldThread[] = [];
  readonly told = new Map<string, ToldMessage[]>();
  readonly revs = new Map<string, number>();
  /** The last message of each thread that was on the screen. */
  readonly seen = new Map<string, number>();
  renamed: Record<string, string> = {};
  /** Accepted and not kept. Whoever wrote them is not told. */
  readonly unkept: OutgoingMessage[] = [];
  asked: number | undefined;
  hadNoAnswer = false;

  /** The ID that the thread has by now. */
  current(threadId: string): string {
    return endOf(this.renamed, threadId);
  }

  forget(threadId: string): void {
    this.threads = this.threads.filter(({ id }) => id !== threadId);
    this.told.delete(threadId);
    this.revs.delete(threadId);
  }
}

interface Asking extends Me {
  owner: KeyOwner | undefined;
  box: Box;
}

/** What somebody writes to the team, and what the team answers. */
export class Messages {
  private box = new Box();
  private passing: Promise<void> | undefined;
  private passesOnceMore = false;
  private nextTry: ReturnType<typeof setTimeout> | undefined;
  private telling: Promise<void> = Promise.resolve();
  private tellsNext: Promise<void> | undefined;
  private isStopped = false;
  private hasLeft = false;
  private saidOff = false;
  private readonly flying = new Set<Promise<unknown>>();

  constructor(
    private readonly host: MessagesHost,
    private readonly hub: MessageHub,
    /** Undefined where nothing can be kept. Nobody could read the answer there. */
    private readonly ring: KeyRing | undefined,
    private readonly outbox: Outbox
  ) {}

  /** Another client takes over. */
  stop(): void {
    this.isStopped = true;
    this.clearTimer();
  }

  /** Nothing may be tracked any more, and nothing is taken from here on. */
  leave(): void {
    this.hasLeft = true;
    this.stop();
    if (this.hub.isUsed) this.hub.tell(NO_MESSAGES);
  }

  // ── keys ─────────────────────────────────────────────────────────────────

  /** The keys of the person who uses the app. */
  async myKeys(): Promise<string[]> {
    return (await this.asking()).owner?.keys.map(({ key }) => key) ?? [];
  }

  /** The keys a request shows, for the one who has the key with this mark. That need not be the one who uses the app now. */
  async keysFor(mark: string): Promise<string[]> {
    return ownerOf(await this.ring?.owners(), mark)?.keys.map(({ key }) => key) ?? [];
  }

  /**
   * The mark of the key that this person writes with, and a new one if there is none
   * yet. Undefined when the device keeps none. Nobody could read the answer then.
   */
  async markForWriting(id: string): Promise<string | undefined> {
    const now = this.host.now();
    let mark: string | undefined;
    const isKept = await this.ring?.change(async (owners) => {
      const has = owners.find((owner) => owner.id === id)?.keys[0];
      const key = has ?? { key: await this.ring!.newKey(), mark: uuid() };
      mark = key.mark;
      return give(owners, [key], now, id);
    });
    return isKept ? mark : undefined;
  }

  /** For the question whether an answer may still come. */
  private async noteNewest(id: string, at: number): Promise<void> {
    await this.ring?.change((owners) => give(owners, [], at, id));
  }

  /** The same person has another ID from now on. `staying` are keys that the old one does not hand over. */
  async hand(from: string, to: string, staying: ReadonlySet<string>): Promise<void> {
    await this.ring?.change((owners) => hand(owners, from, to, staying));
  }

  /** The keys somebody has here right now, whoever uses the app. */
  async keysOf(id: string): Promise<Set<string>> {
    const owner = (await this.ring?.owners())?.find((one) => one.id === id);
    return new Set(owner?.keys.map(({ key }) => key));
  }

  // ── who and what ─────────────────────────────────────────────────────────

  /** Somebody else may be here from this moment on. Called in the same breath as the change. */
  startOver(): void {
    this.box = new Box();
    if (this.hub.isUsed && !this.isStopped) this.hub.startOver();
  }

  /** After a login or `reset()`: the screen and the number are about somebody else, or the same person can see more. */
  async changedHands(): Promise<void> {
    if (!this.hub.isUsed || this.isStopped) return;
    this.box.asked = undefined;
    await this.opened();
  }

  /**
   * Who asks, and their keys. Never a mixture of two people: when somebody else
   * comes in between, it looks again.
   */
  private async asking(): Promise<Asking> {
    for (;;) {
      const count = await this.host.handover.settled();
      const box = this.box;
      const me = await this.host.me();
      const owner = (await this.ring?.owners())?.find(({ id }) => id === me.id);
      if (count === this.host.handover.count && box === this.box) return { ...me, owner, box };
    }
  }

  /** Tells the screen what there is. Whoever comes while that is under way gets what is there after it. */
  tell(): Promise<void> {
    if (!this.hub.isUsed || this.isStopped) return Promise.resolve();
    this.tellsNext ??= this.telling.then(async () => {
      this.tellsNext = undefined;
      try {
        const [news, box] = await this.newsOf();
        if (box === this.box && !this.isStopped) this.hub.tell(news);
      } catch {
        // storage does not say who is here
      }
    });
    this.telling = this.tellsNext;
    return this.telling;
  }

  async news(): Promise<MessageNews> {
    return (await this.newsOf())[0];
  }

  private async newsOf(): Promise<[MessageNews, Box]> {
    const { owner, box } = await this.asking();
    if (!this.ring) return [NO_MESSAGES, box];
    const outgoing = await this.outbox.load();
    const now = this.host.now();
    const marks = new Set(owner?.keys.map(({ mark }) => mark));
    const sentIds = new Set([...box.told.values()].flat().map(({ clientId }) => clientId));
    const waiting = new Map<string, ShownMessage[]>();
    const wait = (message: OutgoingMessage, state: MessageState): void => {
      if (sentIds.has(message.clientId)) return;
      sentIds.add(message.clientId);
      const id = box.current(message.threadId);
      const { clientId, body: text, at } = message;
      waiting.set(id, [...(waiting.get(id) ?? []), { id: clientId, author: 'customer', text, date: new Date(at), state }]);
    };
    for (const message of box.unkept) wait(message, 'sent');
    for (const message of outgoing) if (marks.has(message.person)) wait(message, stateOf(message, now));

    const messages: Record<string, ShownMessage[]> = {};
    const threads = box.threads.map(({ id, rev, seenSeq, unread, last }) => {
      const own = waiting.get(id) ?? [];
      waiting.delete(id);
      const seen = Math.max(seenSeq, box.seen.get(id) ?? 0);
      const told = box.told.get(id);
      if (told) messages[id] = [...told.filter((one) => !one.deleted).map(shown), ...own];
      // The list can know of more than was fetched.
      const isComplete = told !== undefined && (box.revs.get(id) ?? 0) >= rev;
      return {
        id,
        unread: isComplete ? unreadIn(told, seen) : seen >= last.seq ? 0 : unread,
        last: plain(own[own.length - 1] ?? shown(last)),
      };
    });
    for (const [id, own] of waiting) {
      const last = own[own.length - 1];
      if (!last) continue;
      threads.push({ id, unread: 0, last: plain(last) });
      messages[id] = own;
    }
    threads.sort((a, b) => b.last.date.getTime() - a.last.date.getTime() || (a.id < b.id ? 1 : -1));
    const { isOn, replies, isKnown, renamed } = box;
    const hasWritten = owner?.newest !== undefined;
    return [{ isOn, replies, isKnown, hasWritten, threads, messages, renamed: { ...renamed } }, box];
  }

  // ── asking ───────────────────────────────────────────────────────────────

  /** The app shows messages, or how many are unread. An app that does neither never asks for news. */
  startUsing(): Promise<void> {
    this.hub.use();
    return this.opened();
  }

  /**
   * The app was opened. What waits goes out, and if there is a chance of an answer,
   * the SDK asks once. Nobody else causes a request. Never rejects.
   */
  async opened(): Promise<void> {
    try {
      await this.tell();
      await this.sendAgain();
      const { owner, box } = await this.asking();
      const now = this.host.now();
      if (box.asked !== undefined && Math.abs(now - box.asked) < SAME_START) return;
      if (!asksAtStart(this.hub.isUsed, owner?.newest, now) || this.isStopped || !this.host.isForeground()) return;
      await this.askForThreads();
    } catch {
      // The next time the app is opened.
    }
  }

  /** One question, and what to do with what every answer says. */
  private async question(path: string, { box, owner, ...me }: Asking, more: object = {}): Promise<Json> {
    box.asked = this.host.now();
    const response = await this.request(path, owner, {
      ...this.whoAsks(me),
      ...(me.userHash ? { userHash: me.userHash } : {}),
      ...more,
    });
    // Somebody else may be here by now, and may not see it.
    if (box !== this.box) throw new MessagesError('noAnswer');
    const { hadNoAnswer } = box;
    box.hadNoAnswer = response === null;
    if (response && response.status >= 200 && response.status < 300 && response.json) {
      // There is a connection again.
      if (hadNoAnswer) void this.sendAgain();
      return response.json;
    }
    if (response?.status === 403) {
      box.isOn = false;
      box.isKnown = true;
      this.noteOff(response.json?.reason);
      await this.tell();
    }
    if (response?.status === 403 || response?.status === 410) throw new MessagesError('notFound');
    if (response) this.host.log.warn(`${response.status} from ${path}`);
    throw new MessagesError('noAnswer');
  }

  /** Once is enough: an open screen asks again and again. */
  private noteOff(reason: unknown): void {
    if (this.saidOff) return;
    this.saidOff = true;
    this.host.log.warn(
      `messages are off for this app: ${typeof reason === 'string' ? reason : 'no reason given'}. They are switched on in the dashboard`
    );
  }

  private canKeep(): void {
    if (!this.ring || this.hasLeft) throw new MessagesError('notRunning');
  }

  /** The threads of the person who uses the app. */
  async askForThreads(): Promise<void> {
    this.canKeep();
    const asking = await this.asking();
    const { box, id } = asking;
    const asked = new Set(box.threads.map((thread) => thread.id));
    let answer: Json;
    try {
      answer = await this.question(THREADS_PATH, asking);
    } catch (e) {
      // Off, and nothing to read.
      if (isNotFound(e)) return;
      throw e;
    }
    const told = listOf(answer.threads, threadOf);
    box.isOn = answer.on === true;
    box.replies = answer.replies === true;
    box.isKnown = true;
    box.threads = listAfter(box.threads, told, asked);
    if (told.length > 0) await this.noteNewest(id, Math.max(...told.map(({ last }) => last.at)));
    await this.tell();
    for (const thread of told) await this.repeatSeen(thread.id, thread.seenSeq);
  }

  /** What is new in a thread. Everything, the first time. */
  async askForMessages(threadId: string): Promise<void> {
    this.canKeep();
    const asking = await this.asking();
    const { box } = asking;
    const id = box.current(threadId);
    if (isNewThread(id)) return;
    let answer: Json;
    try {
      answer = await this.question(NEWS_PATH, asking, { threadId: id, after: box.revs.get(id) ?? 0 });
    } catch (e) {
      // Deleted, or never theirs.
      if (isNotFound(e) && box === this.box && box.isOn) {
        box.forget(id);
        await this.tell();
      }
      throw e;
    }
    const news = listOf(answer.messages, messageOf);
    const rev = numberOf(answer.rev);
    const seenSeq = numberOf(answer.seenSeq);
    box.isOn = answer.on === true;
    box.replies = answer.replies === true;
    box.isKnown = true;
    learn(box, news, id, rev, seenSeq);
    box.revs.set(id, Math.max(box.revs.get(id) ?? 0, rev));
    const last = news[news.length - 1];
    if (last) await this.noteNewest(asking.id, last.at);
    await this.tell();
    await this.repeatSeen(id, seenSeq);
  }

  /** The messages of a thread, after asking for what is new. */
  async messagesOf(threadId: string): Promise<ThreadMessage[]> {
    await this.askForMessages(threadId);
    const { messages, renamed } = await this.news();
    const found = messages[endOf(renamed, threadId)];
    if (!found) throw new MessagesError('notFound');
    return found.map(plain);
  }

  /** The person saw the thread up to the message with this number, or up to the newest one that is known. */
  async markSeen(threadId: string, upTo?: number): Promise<void> {
    const { box } = this;
    const id = box.current(threadId);
    const told = box.told.get(id);
    const thread = box.threads.find((one) => one.id === id);
    const seq = upTo ?? told?.[told.length - 1]?.seq ?? thread?.last.seq;
    if (seq === undefined || seq <= (box.seen.get(id) ?? 0)) return;
    box.seen.set(id, seq);
    await this.tell();
    await this.repeatSeen(id, thread?.seenSeq ?? 0);
  }

  /** Tells the server how far the person has read, unless it knows. What does not get there goes along with the next question. */
  private async repeatSeen(id: string, server: number): Promise<void> {
    const asking = await this.asking();
    const { box, owner, ...me } = asking;
    const seq = box.seen.get(id);
    if (seq === undefined || seq <= server) return;
    const response = await this.request(SEEN_PATH, owner, {
      ...this.whoAsks(me),
      ...(me.userHash ? { userHash: me.userHash } : {}),
      threadId: id,
      seq,
    });
    if (!response || response.status < 200 || response.status >= 300) return;
    box.threads = box.threads.map((one) => (one.id === id ? { ...one, seenSeq: Math.max(one.seenSeq, seq) } : one));
  }

  private whoAsks({ id }: Pick<Me, 'id'>): object {
    const { bundleId = 'unknown', platform } = this.host.device;
    return { bundleId, platform, appUserId: id };
  }

  /** One try, for no longer than a person would wait. Null when nobody answered. */
  private async request(
    path: string,
    owner: KeyOwner | undefined,
    body: object
  ): Promise<{ status: number; json?: Json; retryAfter?: number } | null> {
    const keys = owner?.keys.map(({ key }) => key) ?? [];
    const answer = (async () => {
      const response = await this.host.post(path, JSON.stringify(body), keys);
      if (!response) return null;
      const { status } = response;
      let json: Json | undefined;
      try {
        const parsed = typeof response.text === 'function' ? (JSON.parse(await response.text()) as unknown) : undefined;
        if (parsed && typeof parsed === 'object') json = parsed as Json;
      } catch {
        // without a body that makes sense
      }
      return { status, json, retryAfter: retryAfterOf(response.headers?.get?.('retry-after')) };
    })().catch(() => null);
    this.flying.add(answer);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        answer,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), LONGEST_REQUEST);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.flying.delete(answer);
    }
  }

  /** Resolves when no request is under way any more that carries the ID from before a login. */
  async landed(): Promise<void> {
    while (this.flying.size > 0) await Promise.all(this.flying);
  }

  // ── writing ──────────────────────────────────────────────────────────────

  /** Writes a message down and tries to send it. Without a thread it begins a new one. */
  async sendMessage(text: string, options?: SendMessageOptions): Promise<SendMessageResult> {
    const written = await this.writeMessage(text, options);
    if ('refused' in written) return { status: 'rejected', reason: written.refused };
    await this.sendOutbox();
    const left = (await this.outbox.load()).find(({ clientId }) => clientId === written.clientId);
    if (!left) return { status: 'sent', threadId: this.box.current(written.threadId) };
    return left.isStopped
      ? { status: 'rejected', reason: 'the server does not take it' }
      : { status: 'queued', threadId: left.threadId };
  }

  /** The first half of `sendMessage`. It waits for no server, and from here on the message is on the screen. */
  async writeMessage(
    text: string,
    { threadId, kind, metadata }: SendMessageOptions = {}
  ): Promise<OutgoingMessage | { refused: string }> {
    const refuse = (refused: string): { refused: string } => {
      this.host.log.warn(`sendMessage: ${refused}`);
      return { refused };
    };
    const body = typeof text === 'string' ? text.trim() : '';
    if (!body) return refuse('the message is empty');
    // The server counts like this, and an emoji is more than one.
    if (body.length > MOST_CHARACTERS) return refuse(`the message is too long (max ${MOST_CHARACTERS})`);
    if (this.hasLeft) return refuse('the SDK is not running');
    if (!this.ring) return refuse('this build of the app keeps no key for the answer');
    try {
      // The app may have said a moment ago that somebody else is here.
      await this.host.logins.settled();
      const { id, box } = await this.asking();
      const person = await this.markForWriting(id);
      if (!person) return refuse('the device keeps no key for the answer');
      const clientId = uuid();
      const at = this.host.now();
      const message: OutgoingMessage = {
        clientId,
        body,
        threadId: threadId ? box.current(threadId) : newThread(clientId),
        person,
        ...(kind ? { kind } : {}),
        metadata: this.metadataWith(metadata),
        at,
        since: at,
        tries: 0,
      };
      let hasRoom = true;
      const isKept = await this.outbox.change((messages) => {
        hasRoom = messages.filter((one) => one.person === person).length < MOST_OUTGOING;
        return hasRoom ? [...messages, message] : messages;
      });
      if (!isKept || this.hasLeft) return refuse('the message could not be written down');
      if (!hasRoom) return refuse('too many messages are waiting');
      await this.tell();
      return message;
    } catch {
      return refuse('storage does not say who is here');
    }
  }

  /** The same as with feedback, for the one who answers. */
  private metadataWith(more: Record<string, string> | undefined): Record<string, string> {
    const { osVersion, deviceModel, locale, appVersion } = this.host.device;
    const known = { osVersion, deviceModel, locale, appVersion };
    const all = Object.fromEntries(
      Object.entries({ ...known, ...more }).filter((one): one is [string, string] => typeof one[1] === 'string')
    );
    if (byteLength(all) <= MAX_METADATA_JSON) return all;
    // The server would refuse the message because of it.
    this.host.log.warn(`sendMessage: metadata is too large (max ${MAX_METADATA_JSON} bytes), sent without it`);
    return this.metadataWith(undefined);
  }

  /** The person tapped on a message that did not arrive. */
  async sendAnew(clientId: string): Promise<void> {
    const now = this.host.now();
    await this.outbox.change((all) => all.map((one) => (one.clientId === clientId ? anew(one, now) : one)));
    await this.tell();
    await this.sendOutbox();
  }

  /** The person gave up a message that did not arrive. */
  async drop(clientId: string): Promise<void> {
    await this.outbox.change((all) => all.filter((one) => one.clientId !== clientId));
    await this.tell();
  }

  /** Another round for everything that waits, whoever wrote it. */
  private async sendAgain(): Promise<void> {
    const now = this.host.now();
    if (this.isStopped || (await this.outbox.load()).length === 0) return;
    await this.outbox.change((all) => all.map((one) => again(one, now)));
    await this.tell();
    await this.sendOutbox();
  }

  /** Sends what is due. Whoever comes while that is under way waits for it, and for another pass that has what they wrote. */
  sendOutbox(): Promise<void> {
    if (this.passing) {
      this.passesOnceMore = true;
      return this.passing;
    }
    this.passing = (async () => {
      do {
        this.passesOnceMore = false;
        await this.pass();
      } while (this.passesOnceMore);
    })()
      .catch((e) => this.host.log.error(`swallowed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        this.passing = undefined;
      });
    return this.passing;
  }

  private async pass(): Promise<void> {
    this.clearTimer();
    const tries = new Map<string, number>();
    while (!this.isStopped) {
      const message = nextOf(await this.outbox.load(), this.host.now());
      if (!message) break;
      // A thread that is gone costs a second try. Anything beyond is an error, and
      // so is storage that does not change. The same message would go out forever,
      // so it waits for the next start of the app.
      const count = (tries.get(message.clientId) ?? 0) + 1;
      tries.set(message.clientId, count);
      if (count > 2 || !(await this.sendOut(message))) return this.tell();
      await this.tell();
    }
    await this.tell();
    await this.sendLater();
  }

  private async sendLater(): Promise<void> {
    const due = firstOf(await this.outbox.load()).flatMap((message) => dueAt(message) ?? []);
    if (this.isStopped || due.length === 0) return;
    const wait = Math.max(Math.min(...due) - this.host.now(), SHORTEST_TIMER);
    this.clearTimer();
    this.nextTry = setTimeout(() => void this.sendOutbox(), Math.min(wait, LONGEST_TIMER));
  }

  /** Whether another try is planned. For the tests. */
  get triesLater(): boolean {
    return this.nextTry !== undefined;
  }

  private clearTimer(): void {
    clearTimeout(this.nextTry);
    this.nextTry = undefined;
  }

  /** Returns false when the outbox could not be changed after that, and the same message would be next again. */
  private async sendOut(message: OutgoingMessage): Promise<boolean> {
    const { person, clientId } = message;
    const { box, ...me } = await this.asking();
    const owners = await this.ring?.owners();
    const owner = ownerOf(owners, person);
    if (!owner) {
      // The keys cannot be read now.
      if (!owners) return this.outbox.change((all) => all.map((one) => (one.person === person ? { ...one, rests: true } : one)));
      // The key is lost, as on a phone that was set up from a backup. So nobody
      // would see the message again, or the answer.
      this.host.log.warn('a message is dropped, because its key is not there any more');
      return this.outbox.change((all) => all.filter((one) => one.person !== person));
    }
    const isHere = owner.id === me.id;
    const isNew = isNewThread(message.threadId);
    const response = await this.request(WRITE_PATH, owner, {
      ...this.whoAsks(owner),
      ...(isHere && me.anonymousId ? { anonymousAppUserId: me.anonymousId } : {}),
      ...(isHere && me.userHash ? { userHash: me.userHash } : {}),
      clientId,
      message: message.body,
      ...(isNew ? { kind: message.kind, metadata: message.metadata } : { threadId: message.threadId }),
    });
    const stored = storedOf(response?.json);
    // A page of a company's proxy, or of a hotel, says 200 as well. The server has not answered.
    const isForeign = response !== null && response.status >= 200 && response.status < 300 && response.json?.ok !== true;
    const answer = isForeign
      ? answerOf(undefined)
      : answerOf(response?.status, stored.message !== undefined, response?.retryAfter);
    // First, so that the message is on the screen all the time.
    if (isHere && box === this.box) this.learnFrom(answer, stored, message);
    const now = this.host.now();
    const isWritten = await this.outbox.change((all) =>
      all.flatMap((one) => {
        const next = one.clientId === clientId ? afterAnswer(answer, one, now) : one;
        if (!next || next.person !== person) return next ?? [];
        if (answer === 'off') return { ...next, rests: true };
        if (next.threadId !== message.threadId) return next;
        // All of them go on together in the new one.
        if (answer === 'gone') return { ...next, threadId: newThread(clientId) };
        if (answer === 'stored') return { ...next, threadId: stored.threadId ?? next.threadId };
        return next;
      })
    );
    this.noteAnswer(answer, response);
    return isWritten;
  }

  private noteAnswer(answer: MessageAnswer, response: { status: number; json?: Json } | null): void {
    const { log } = this.host;
    if (answer === 'off') this.noteOff(response?.json?.reason);
    else if (answer === 'gone') log.info('the thread of a message is gone, so it begins a new one');
    else if (answer === 'refused') log.error(`${response?.status} from ${WRITE_PATH}, a message was not taken`);
    else if (typeof answer === 'object') log.debug(`a message waits: ${response?.status ?? 'no connection'}`);
    else log.debug('a message arrived');
  }

  private learnFrom(answer: MessageAnswer, { threadId: id, replies, message: told }: Stored, message: OutgoingMessage): void {
    const { box } = this;
    if (answer === 'stored' && id && told) {
      box.isOn = true;
      box.replies = replies ?? box.replies;
      if (id !== message.threadId) box.renamed = { ...box.renamed, [message.threadId]: id };
      // The rest of a thread that was not opened yet is still to be asked for, so
      // its `rev` stays behind.
      if (box.told.has(id) || isNewThread(message.threadId)) learn(box, [told], id, 0, 0);
      else box.threads = box.threads.map((one) => (one.id === id ? { ...one, last: told } : one));
    } else if (answer === 'accepted') {
      box.unkept.push(message);
    } else if (answer === 'off') {
      box.isOn = false;
      box.isKnown = true;
    } else if (answer === 'gone') {
      box.forget(message.threadId);
      box.renamed = { ...box.renamed, [message.threadId]: newThread(message.clientId) };
    }
  }
}

/** Puts messages where they belong, and the thread into the list. */
function learn(box: Box, messages: ToldMessage[], id: string, rev: number, seen: number): void {
  const told = merged(box.told.get(id) ?? [], messages);
  box.told.set(id, told);
  const last = told.filter((message) => !message.deleted).pop();
  if (!last) return;
  const old = box.threads.find((thread) => thread.id === id);
  const seenSeq = Math.max(old?.seenSeq ?? 0, seen);
  const thread = { id, rev: Math.max(old?.rev ?? 0, rev), seenSeq, unread: unreadIn(told, seenSeq), last };
  box.threads = [...box.threads.filter((one) => one.id !== id), thread];
}

const ownerOf = (owners: KeyOwner[] | undefined, mark: string): KeyOwner | undefined =>
  owners?.find(({ keys }) => keys.some((key) => key.mark === mark));

const isNotFound = (e: unknown): boolean => e instanceof MessagesError && e.code === 'notFound';

const shown = ({ id, seq, author, body: text, at, clientId }: ToldMessage): ShownMessage => ({
  id: clientId ?? id,
  author,
  text,
  date: new Date(at),
  state: 'sent',
  number: seq,
});

const plain = ({ number: _number, ...message }: ShownMessage): ThreadMessage => message;

// ── what the server says ─────────────────────────────────────────────────────

type Json = Record<string, unknown>;

interface Stored {
  threadId?: string;
  replies?: boolean;
  message?: ToldMessage;
}

const numberOf = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** Anything in it that makes no sense is left out. */
function listOf<T>(value: unknown, read: (one: Json) => T | undefined): T[] {
  if (!Array.isArray(value)) throw new MessagesError('noAnswer');
  return value.flatMap((one) => (one && typeof one === 'object' ? read(one as Json) ?? [] : []));
}

function messageOf({ id, seq, author, body, at, deleted, clientId }: Json): ToldMessage | undefined {
  const time = typeof at === 'string' ? Date.parse(at) : NaN;
  if (typeof id !== 'string' || typeof seq !== 'number' || Number.isNaN(time)) return undefined;
  if (author !== 'customer' && author !== 'team') return undefined;
  return {
    id,
    seq,
    author,
    body: typeof body === 'string' ? body : '',
    at: time,
    deleted: deleted === true,
    ...(typeof clientId === 'string' ? { clientId } : {}),
  };
}

function threadOf({ id, rev, seenSeq, unread, last }: Json): ToldThread | undefined {
  const newest = last && typeof last === 'object' ? messageOf(last as Json) : undefined;
  if (typeof id !== 'string' || !newest) return undefined;
  return { id, rev: numberOf(rev), seenSeq: numberOf(seenSeq), unread: numberOf(unread), last: newest };
}

function storedOf(json: Json | undefined): Stored {
  const { threadId, replies, message } = json ?? {};
  return {
    ...(typeof threadId === 'string' ? { threadId } : {}),
    ...(typeof replies === 'boolean' ? { replies } : {}),
    ...(message && typeof message === 'object' ? { message: messageOf(message as Json) } : {}),
  };
}
