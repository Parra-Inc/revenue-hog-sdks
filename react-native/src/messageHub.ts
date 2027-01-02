import type { MessagesStatus, MessageThread, ThreadMessage } from './types';

/** A message with its place in the thread, once the server has it. */
export interface ShownMessage extends ThreadMessage {
  number?: number;
}

/** What the app shows of the messages, and all it has to know. */
export interface MessageNews {
  /** The app takes new messages. */
  isOn: boolean;
  /** Somebody can answer in the thread. */
  replies: boolean;
  /** The server has answered since the app was started, or nobody has to ask it. */
  isKnown: boolean;
  /** This person has written from this device, or got an answer. */
  hasWritten: boolean;
  /** The one with the newest message first. */
  threads: MessageThread[];
  /** By thread, as far as they were asked for. */
  messages: Record<string, ShownMessage[]>;
  /** Threads that have another ID since their first message arrived. */
  renamed: Record<string, string>;
}

export const NO_NEWS: MessageNews = {
  isOn: true,
  replies: false,
  isKnown: false,
  hasWritten: false,
  threads: [],
  messages: {},
  renamed: {},
};

/** Nobody can write here: a build that keeps no keys, a test, or a launch without tracking. */
export const NO_MESSAGES: MessageNews = { ...NO_NEWS, isOn: false, isKnown: true };

export const unreadOf = (news: MessageNews): number =>
  news.threads.reduce((sum, thread) => sum + thread.unread, 0);

export const statusOf = (news: MessageNews): MessagesStatus => ({
  isOn: news.isKnown ? news.isOn : undefined,
  replies: news.replies,
  threads: news.threads,
  unread: unreadOf(news),
});

/** Follows a thread that got its ID, and then perhaps was gone and began anew. */
export function endOf(renamed: Record<string, string>, id: string): string {
  let end = id;
  for (let left = Object.keys(renamed).length; left >= 0; left--) end = renamed[end] ?? end;
  return end;
}

/**
 * Tells everybody who listens what is new. It outlives the client, because an app
 * may call `configure()` again while a screen is open.
 */
export class MessageHub {
  private latest = NO_NEWS;
  /** Goes up when somebody else may be here, so that a screen begins anew. */
  person = 0;
  private readonly listeners = new Set<(news: MessageNews) => void>();
  private readonly drafts = new Map<string, string>();
  private used = false;

  get news(): MessageNews {
    return this.latest;
  }

  /** Whether the app has shown messages, or their number, since it was started. */
  get isUsed(): boolean {
    return this.used;
  }

  use(): void {
    this.used = true;
  }

  /**
   * What somebody has typed and not sent, by thread, for when the screen is opened
   * again. Gone with the person and with the app.
   */
  draft(thread: string): string {
    return this.drafts.get(thread) ?? '';
  }

  setDraft(thread: string, text: string): void {
    if (text) this.drafts.set(thread, text);
    else this.drafts.delete(thread);
  }

  /** Somebody else may be here now. Nothing of the last person stays on the screen. */
  startOver(): void {
    this.drafts.clear();
    this.person++;
    this.tell(NO_NEWS, true);
  }

  tell(news: MessageNews, always = false): void {
    if (!always && JSON.stringify(news) === JSON.stringify(this.latest)) return;
    this.latest = news;
    for (const listener of [...this.listeners]) {
      try {
        listener(news);
      } catch {
        // never let the app's listener stop the others
      }
    }
  }

  /** Begins with the next change. Returns what ends it. */
  listen(listener: (news: MessageNews) => void): () => void {
    // Wrapped, so that the same function can listen twice.
    const one = (news: MessageNews): void => listener(news);
    this.listeners.add(one);
    return () => void this.listeners.delete(one);
  }

  /** The unread number, now and each time it changes. */
  listenToUnread(listener: (count: number) => void): () => void {
    let told = unreadOf(this.latest);
    const stop = this.listen((news) => {
      const count = unreadOf(news);
      if (count === told) return;
      told = count;
      listener(count);
    });
    try {
      listener(told);
    } catch {
      // as above
    }
    return stop;
  }
}

export const messageHub = new MessageHub();
