import { appIsActive, tryHookAppState } from './foreground';
import { messageHub, endOf, type MessageHub, type MessageNews, type ShownMessage } from './messageHub';
import { MessagesError, type Messages } from './messages';
import { isNewThread, pauseAfter } from './messageRules';
import type { SendMessageOptions } from './types';

let current: () => Messages | undefined = () => undefined;

/** Called by index.ts: the messages of whatever client `configure()` made last. */
export function provideMessages(messages: () => Messages | undefined): void {
  current = messages;
}

export const startUsingMessages = (): void => {
  messageHub.use();
  void current()?.startUsing();
};

/**
 * Screens that want to know what is new. Only the one that was opened last asks: a
 * list stays mounted behind the thread that the app's navigation shows above it,
 * and together they would ask more often than the server answers.
 */
const asking = new Set<{ order: number; look: () => void }>();
let screens = 0;

const onTop = (): { look: () => void } | undefined => [...asking].sort((a, b) => b.order - a.order)[0];

/** What a screen knows, and what it asks for. Free of React, which only draws it. */
export class MessagesModel {
  /** The app is in front of somebody. */
  isActive = true;
  /** The last question had no answer. */
  failed = false;
  news: MessageNews;
  /** When the last message came or went, or the screen was opened. */
  private lastChange = Date.now();
  private readonly endings: (() => void)[] = [];
  private order = 0;

  constructor(
    /** Something is different. */
    private readonly changed: () => void,
    private readonly hub: MessageHub = messageHub,
    private readonly messages: () => Messages | undefined = () => current()
  ) {
    this.news = hub.news;
  }

  /** Goes up when the screen has to begin anew, because somebody else may be here. */
  get person(): number {
    return this.hub.person;
  }

  /** Another screen with messages was opened since this one, by the app's own button perhaps. */
  get wasLeft(): boolean {
    return screens > this.order;
  }

  /** With whatever comes first, listening or asking: a thread asks before the screen around it listens. */
  private takePlace(): void {
    this.order ||= ++screens;
  }

  /** Returns what ends it. */
  listen(): () => void {
    this.takePlace();
    this.hub.use();
    this.endings.push(this.hub.listen((news) => this.learn(news)));
    this.learn(this.hub.news);
    this.isActive = appIsActive();
    const unhook = tryHookAppState((state) => {
      const isActive = state === 'active';
      if (isActive === this.isActive) return;
      this.isActive = isActive;
      if (isActive) this.lastChange = Date.now();
      this.changed();
    });
    if (unhook) this.endings.push(unhook);
    return () => this.endings.splice(0).forEach((end) => end());
  }

  private learn(news: MessageNews): void {
    const newest = ({ threads }: MessageNews): string => threads.map(({ last }) => last.id).join();
    if (newest(news) !== newest(this.news)) this.lastChange = Date.now();
    this.news = news;
    this.changed();
  }

  /** The ID that a thread has by now. */
  current(threadId: string): string {
    return endOf(this.news.renamed, threadId);
  }

  has(threadId: string): boolean {
    const id = this.current(threadId);
    return this.news.threads.some((thread) => thread.id === id);
  }

  messagesIn(threadId: string | null): ShownMessage[] {
    return (threadId !== null && this.news.messages[this.current(threadId)]) || [];
  }

  // ── asking ───────────────────────────────────────────────────────────────

  /**
   * Asks about a thread, or with null about the list, often at first and then less.
   * Returns what ends it.
   */
  keepAsking(threadId: string | null, gone?: () => void): () => void {
    this.takePlace();
    this.lastChange = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isUnderway = false;
    const isOnTop = (): boolean => onTop() === one;
    const look = async (): Promise<void> => {
      clearTimeout(timer);
      if (isUnderway || !isOnTop()) return;
      isUnderway = true;
      const isThere = await this.ask(threadId);
      isUnderway = false;
      if (!asking.has(one)) return;
      // A message that waited in it begins a new one, and the screen goes along.
      if (!isThere && !(threadId !== null && this.has(threadId))) gone?.();
      if (isOnTop()) timer = setTimeout(() => void look(), pauseAfter(Date.now() - this.lastChange));
    };
    const one = { order: this.order, look: () => void look() };
    asking.add(one);
    one.look();
    return () => {
      clearTimeout(timer);
      const wasOnTop = isOnTop();
      asking.delete(one);
      // Whoever is uncovered looks at once.
      if (wasOnTop) onTop()?.look();
    };
  }

  /** Resolves with false when there is no such thread. */
  async ask(threadId: string | null): Promise<boolean> {
    let isThere = true;
    let failed = false;
    try {
      const messages = this.messages();
      if (!messages) throw new MessagesError('notRunning');
      if (threadId === null) await messages.askForThreads();
      else await messages.askForMessages(threadId);
    } catch (e) {
      const code = e instanceof MessagesError ? e.code : 'noAnswer';
      failed = code !== 'notFound';
      // While messages are off there is nothing to read either.
      isThere = failed || !this.hub.news.isOn;
    }
    if (failed !== this.failed) {
      this.failed = failed;
      this.changed();
    }
    return isThere;
  }

  // ── doing ────────────────────────────────────────────────────────────────

  /**
   * Resolves with the thread as soon as the message is written down. Undefined when
   * it could not be, and then the text belongs back in the field.
   */
  async send(text: string, options: SendMessageOptions): Promise<string | undefined> {
    this.lastChange = Date.now();
    const messages = this.messages();
    const written = await messages?.writeMessage(text, options).catch(() => undefined);
    if (!messages || !written || 'refused' in written) return undefined;
    void messages.sendOutbox();
    // The view must not look for a thread that it has not heard of.
    this.learn(this.hub.news);
    return written.threadId;
  }

  sendAnew(id: string): void {
    void this.messages()?.sendAnew(id).catch(() => undefined);
  }

  drop(id: string): void {
    void this.messages()?.drop(id).catch(() => undefined);
  }

  markSeen(threadId: string, upTo: number): void {
    if (!isNewThread(threadId)) void this.messages()?.markSeen(threadId, upTo).catch(() => undefined);
  }

  draft(threadId: string | null): string {
    return this.hub.draft(threadId ?? '');
  }

  setDraft(threadId: string | null, text: string): void {
    this.hub.setDraft(threadId ?? '', text);
  }
}
