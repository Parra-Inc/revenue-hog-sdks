/** What the screen with the messages makes of dates, links and sizes. Free of React. */
import type { MessageLabels } from './messageLabels';
import type { MessageState, ThreadMessage } from './types';

type Locale = string | undefined;

function format(date: Date, locale: Locale, options: Record<string, string>): string {
  try {
    return new Intl.DateTimeFormat(locale, options).format(date);
  } catch {
    // no such locale, or an engine without Intl
    return options.hour ? date.toTimeString().slice(0, 5) : date.toDateString();
  }
}

const startOfDay = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

export const beginsDay = (date: Date, after: Date | undefined): boolean =>
  after === undefined || startOfDay(date) !== startOfDay(after);

export const timeOf = (date: Date, locale: Locale): string =>
  format(date, locale, { hour: 'numeric', minute: '2-digit' });

/** "Today", "Yesterday", or the date. */
export function dayOf(date: Date, labels: MessageLabels, locale: Locale, now = new Date()): string {
  const day = startOfDay(date);
  if (day === startOfDay(now)) return labels.today;
  if (day === startOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return labels.yesterday;
  return format(date, locale, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** The time today, and the day before that. */
export const shortDate = (date: Date, labels: MessageLabels, locale: Locale, now = new Date()): string =>
  beginsDay(date, now) ? dayOf(date, labels, locale, now) : timeOf(date, locale);

/** Undefined for what has arrived, which needs no word. */
export function stateLabel(state: MessageState, labels: MessageLabels): string | undefined {
  return state === 'sent' ? undefined : labels[state];
}

/** "You, 9:41, text", for VoiceOver and TalkBack. */
export function spoken({ author, date, text }: ThreadMessage, labels: MessageLabels, locale: Locale): string {
  return `${author === 'customer' ? labels.you : labels.team}, ${shortDate(date, labels, locale)}, ${text}`;
}

export interface TextPart {
  text: string;
  /** What it opens. */
  url?: string;
}

const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;

/** Addresses in what the team wrote can be opened: pages and e-mail, and nothing else. */
export function linkParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;
  for (const match of text.matchAll(LINK)) {
    // The dot after an address ends the sentence, and a bracket closes one before it.
    let found = match[0].replace(/[.,;:!?…]+$/, '');
    while (/[)\]]$/.test(found) && !/[([]/.test(found)) found = found.slice(0, -1).replace(/[.,;:!?…]+$/, '');
    const start = match.index ?? 0;
    const isPage = /^https?:\/\//i.test(found);
    const url = isPage ? found : /^www\./i.test(found) ? `https://${found}` : `mailto:${found}`;
    if (start > end) parts.push({ text: text.slice(end, start) });
    parts.push({ text: found, url });
    end = start + found.length;
  }
  if (end < text.length) parts.push({ text: text.slice(end) });
  return parts;
}

/** More than that is not worth a number. */
export const unreadNumber = (count: number): string => (count > 99 ? '99+' : String(count));

/**
 * How much of a view the keyboard covers. Both are in points from the top of the
 * window, and `offset` is how much further down the window itself begins: a sheet
 * measures from its own top, and the keyboard from the top of the screen.
 */
export function covered(view: { y: number; height: number }, keyboardTop: number, offset = 0): number {
  return Math.max(0, Math.round(view.y + view.height + offset - keyboardTop));
}

/** Black or white, for an arrow on `tint`. White unless the color is a light one. */
export function readableOn(tint: unknown): string {
  const hex = typeof tint === 'string' ? /^#([\da-f]{3}|[\da-f]{6})$/i.exec(tint)?.[1] : undefined;
  if (!hex) return '#ffffff';
  const wide = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex;
  const [red = 0, green = 0, blue = 0] = [0, 2, 4].map((at) => parseInt(wide.slice(at, at + 2), 16) / 255);
  return 0.299 * red + 0.587 * green + 0.114 * blue > 0.75 ? '#000000' : '#ffffff';
}
