/**
 * The messages between the person and the team, in React Native's own parts. Like
 * the survey sheet it needs `react` and `react-native` only when it renders, and no
 * other package. Without JSX, so the build needs no React types.
 *
 * What it knows and asks for is in messagesModel.ts, and what it makes of dates and
 * links in messageTexts.ts.
 */
import { messageLabels, unreadLabel, type MessageLabels } from './messageLabels';
import { messageHub, statusOf, type MessageNews, type ShownMessage } from './messageHub';
import { isNewThread, MOST_CHARACTERS } from './messageRules';
import { MessagesModel, startUsingMessages } from './messagesModel';
import {
  beginsDay,
  covered,
  dayOf,
  linkParts,
  readableOn,
  shortDate,
  spoken,
  stateLabel,
  timeOf,
  unreadNumber,
} from './messageTexts';
import type { FeedbackKind, MessagesOptions, MessagesStatus, MessageThread } from './types';

/** A React element, declared here so that JSX takes `<MessagesView />` without `@types/react` in this package. */
export interface MessagesElement {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  props: any;
  key: string | null;
}
type Element = MessagesElement;
type Child = Element | string | null | undefined | false;

/** For an app with a look of its own. What is left out follows light and dark. */
export interface MessagesColors {
  background?: string | object;
  text?: string | object;
  /** Times, hints and the note. */
  secondaryText?: string | object;
  /** Behind what the team wrote. */
  bubble?: string | object;
  /** Around the text field, and between threads. */
  line?: string | object;
  /** The arrow and the unread number, which stand on the tint. */
  onTint?: string | object;
  /** A button that is only words, such as "Try again". The tint if left out. */
  action?: string | object;
}

export interface MessagesViewProps extends MessagesOptions {
  /** Opens this thread, or with null a new one. Left out, the person sees their list, or their only thread. */
  threadId?: string | null;
  /**
   * Shows a thread in the navigation of your app: push a screen with
   * `<MessagesView threadId={threadId} />`. Null is a new one. Left out, the view
   * shows threads by itself, with a button that leads back.
   */
  onOpenThread?: (threadId: string | null) => void;
  /** Your header has a button for a new message, so the view shows none. */
  hidesNewMessageButton?: boolean;
  colors?: MessagesColors;
  /**
   * Points under the text field for what covers the lower edge of the view, such as
   * the home indicator. An app with `react-native-safe-area-context` can leave it out.
   */
  bottomInset?: number;
  /** Points between the top of the screen and the top of a sheet of your own, if the text field stays under the keyboard. */
  keyboardVerticalOffset?: number;
}

// Minimal shapes of the React and React Native APIs used here.
interface ReactLike {
  createElement(type: unknown, props?: object | null, ...children: unknown[]): Element;
  useState<S>(initial: S | (() => S)): [S, (next: S | ((before: S) => S)) => void];
  useEffect(effect: () => void | (() => void), deps?: unknown[]): void;
  useRef<T>(initial: T): { current: T };
  useContext<T>(context: unknown): T;
  createContext<T>(value: T): unknown;
}
interface Layout {
  nativeEvent: { layout: { y: number; height: number } };
}
interface Measurable {
  measureInWindow?(done: (x: number, y: number, width: number, height: number) => void): void;
}
interface Scrollable {
  scrollToEnd?(options: { animated: boolean }): void;
}
interface Subscription {
  remove(): void;
}
interface ReactNativeLike {
  Modal: unknown;
  View: unknown;
  Text: unknown;
  TextInput: unknown;
  Pressable: unknown;
  ScrollView: unknown;
  ActivityIndicator: unknown;
  SafeAreaView?: unknown;
  I18nManager: { isRTL: boolean };
  Platform: { OS: string; isPad?: boolean };
  Linking: { openURL(url: string): Promise<unknown> };
  BackHandler: { addEventListener(type: string, listener: () => boolean): Subscription };
  Keyboard: {
    addListener(type: string, listener: (event?: { endCoordinates?: { screenY: number } }) => void): Subscription;
  };
  AccessibilityInfo: {
    isReduceMotionEnabled(): Promise<boolean>;
    announceForAccessibility(text: string): void;
  };
  useColorScheme(): string | null | undefined;
  useWindowDimensions(): { width: number; height: number; fontScale: number };
}

const react = (): ReactLike => require('react') as ReactLike;
const reactNative = (): ReactNativeLike => require('react-native') as ReactNativeLike;

interface Insets {
  top: number;
  bottom: number;
}
interface SafeAreaLike {
  SafeAreaProvider: unknown;
  SafeAreaInsetsContext: unknown;
}
let safeAreas: SafeAreaLike | null | undefined;
let noInsets: unknown;

/** Most apps have it, because their navigation needs it. */
function safeArea(): SafeAreaLike | null {
  if (safeAreas === undefined) {
    try {
      const found = require('react-native-safe-area-context') as Partial<SafeAreaLike> | undefined;
      safeAreas = found?.SafeAreaProvider && found.SafeAreaInsetsContext ? (found as SafeAreaLike) : null;
    } catch {
      safeAreas = null;
    }
  }
  return safeAreas;
}

/** Null when nobody knows. */
function useInsets(): Insets | null {
  const React = react();
  noInsets ??= React.createContext<Insets | null>(null);
  return React.useContext<Insets | null>(safeArea()?.SafeAreaInsetsContext ?? noInsets);
}

/** From here on iOS calls its text sizes the ones for accessibility. */
const LARGE_TYPE = 1.5;
/** Lines longer than that are hard to read, as on an iPad. */
const WIDEST = 720;
const KINDS: readonly FeedbackKind[] = ['question', 'bug', 'idea', 'praise'];

// ── for the app ──────────────────────────────────────────────────────────────

/**
 * What is known of the messages: whether your app takes new ones, the threads and
 * the unread number. Changes by itself. For a button of your own, for example.
 */
export function useMessages(): MessagesStatus {
  const React = react();
  const [news, setNews] = React.useState<MessageNews>(messageHub.news);
  React.useEffect(() => {
    const stop = messageHub.listen((next) => setNews(next));
    startUsingMessages();
    setNews(messageHub.news);
    return stop;
  }, []);
  return statusOf(news);
}

/** How many messages of the team were never on the screen. Changes by itself. */
export function useUnreadMessages(): number {
  return useMessages().unread;
}

// ── a look ───────────────────────────────────────────────────────────────────

interface Look extends Required<MessagesColors> {
  tint: string | object;
  labels: MessageLabels;
  locale: string | undefined;
  isLargeType: boolean;
}

function useLook({ tint, colors, locale }: MessagesViewProps): Look {
  const RN = reactNative();
  const isDark = RN.useColorScheme() === 'dark';
  const { fontScale } = RN.useWindowDimensions();
  const color = tint ?? (isDark ? '#0a84ff' : '#007aff');
  return {
    background: isDark ? '#000000' : '#ffffff',
    text: isDark ? '#ffffff' : '#000000',
    secondaryText: isDark ? '#a1a1a6' : '#6c6c70',
    bubble: isDark ? '#2c2c2e' : '#ececee',
    line: isDark ? '#48484a' : '#c6c6c8',
    onTint: readableOn(color),
    action: color,
    ...colors,
    tint: color,
    labels: messageLabels(locale),
    locale,
    isLargeType: fontScale >= LARGE_TYPE,
  };
}

interface StrokeProps {
  color: string | object;
  length: number;
  top: number;
  /** From the middle. */
  x?: number;
  y?: number;
  turn: number;
}

/**
 * A part of an arrow. Arrows are drawn, because a font may have another one or none,
 * and not as the corner of a box: right to left, Android swaps a left border and a
 * right one, and iOS does not always.
 */
function Stroke({ color, length, top, x = 0, y = 0, turn }: StrokeProps): Element {
  return react().createElement(reactNative().View, {
    style: {
      position: 'absolute',
      top,
      width: length,
      height: 2.2,
      borderRadius: 0.5,
      backgroundColor: color,
      transform: [{ translateX: x }, { translateY: y }, { rotate: `${turn}deg` }],
    },
  });
}

interface TextButtonProps {
  title: string;
  color: string | object;
  onPress: () => void;
  small?: boolean;
  leadsBack?: boolean;
}

function TextButton({ title, color, onPress, small, leadsBack }: TextButtonProps): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  return h(
    RN.Pressable,
    {
      onPress,
      accessibilityRole: 'button',
      style: ({ pressed }: { pressed: boolean }) => ({
        minHeight: 44,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flexShrink: 1,
        opacity: pressed ? 0.5 : 1,
      }),
    },
    leadsBack
      ? h(
          RN.View,
          { style: { width: 12, height: 18, alignItems: 'center' } },
          h(Stroke, { color, length: 11, top: 7.9, y: -3.1, turn: RN.I18nManager.isRTL ? 45 : -45 }),
          h(Stroke, { color, length: 11, top: 7.9, y: 3.1, turn: RN.I18nManager.isRTL ? -45 : 45 })
        )
      : null,
    h(RN.Text, { style: { flexShrink: 1, fontSize: small ? 14 : 17, fontWeight: small ? '600' : '400', color } }, title)
  );
}

// ── the screen ───────────────────────────────────────────────────────────────

/** What the screen shows now: the list, a thread, or with a null ID a new one. */
type Place = 'list' | { threadId: string | null };

/**
 * The messages between the person and the team, for your own navigation:
 *
 * ```tsx
 * <Stack.Screen name="Help" component={MessagesView} />
 * ```
 *
 * Somebody with several threads gets a list, and everybody else the thread itself
 * with a text field. `RevenueHog.presentMessages()` shows the same as a sheet.
 */
export function MessagesView(props: MessagesViewProps = {}): Element {
  return Messages(props);
}

function Messages({ onClose, ...props }: MessagesViewProps & { onClose?: () => void }): Element {
  const React = react();
  const RN = reactNative();
  const h = React.createElement;
  const look = useLook(props);
  const [, setCount] = React.useState(0);
  const [model] = React.useState(() => new MessagesModel(() => setCount((count) => count + 1)));
  const given: Place | undefined = props.threadId === undefined ? undefined : { threadId: props.threadId };
  const [start, setStart] = React.useState<Place | undefined>(given);
  /** Above the start, where the app's navigation shows no threads. */
  const [opened, setOpened] = React.useState<Place | undefined>(undefined);
  const hasLeft = React.useRef(false);
  const { news, failed, isActive, person } = model;
  const { onOpenThread } = props;
  const place = opened ?? start;

  React.useEffect(() => model.listen(), [model]);

  // Somebody else is here. Nothing of the last person stays, and no text either.
  const lastPerson = React.useRef(person);
  React.useEffect(() => {
    if (lastPerson.current === person) return;
    lastPerson.current = person;
    setOpened(undefined);
    setStart(given && given.threadId === null ? given : undefined);
  }, [person]);

  // Without an answer there is what this device knows. Nobody needs a connection
  // for a first message, which waits.
  const isReady = news.isKnown || (failed && (news.threads.length > 0 || !news.hasWritten));
  const first = news.threads[0]?.id ?? null;
  const hasSeveral = news.threads.length > 1;
  React.useEffect(() => {
    if (start === undefined && isReady) setStart(hasSeveral ? 'list' : { threadId: first });
    // They come back from a second thread that they have just begun.
    else if (!given && (hasLeft.current || model.wasLeft) && !opened && start !== undefined && start !== 'list' && hasSeveral) setStart('list');
    // Every thread was deleted while the list was open.
    else if (start === 'list' && first === null) setStart({ threadId: null });
  }, [start, isReady, first, hasSeveral, opened]);

  const asksForAll = place === undefined || place === 'list';
  React.useEffect(() => {
    if (!isActive) return undefined;
    if (asksForAll) return model.keepAsking(null);
    if (!model.news.isKnown) void model.ask(null);
    return undefined;
  }, [asksForAll, isActive, person]);

  const goBack = (): void => setOpened(undefined);
  const isInside = opened !== undefined;
  React.useEffect(() => {
    if (!isInside) return undefined;
    const back = RN.BackHandler.addEventListener('hardwareBackPress', () => {
      goBack();
      return true;
    });
    return () => back.remove();
  }, [isInside]);

  const open = (threadId: string | null): void => {
    hasLeft.current = true;
    if (onOpenThread) onOpenThread(threadId);
    else setOpened({ threadId });
  };

  const beginsAnother = news.isOn && !props.hidesNewMessageButton && !given && !isInside;
  const showsNew = beginsAnother && (place === 'list' || (place !== undefined && news.threads.length > 0));
  const title = props.title ?? look.labels.title;
  const isNew = isInside && opened !== 'list' && opened.threadId === null;
  const bar =
    onClose || isInside || showsNew
      ? h(Bar, {
          look,
          title: isNew ? look.labels.new : onClose && !isInside ? title : undefined,
          back: isInside ? { title, onPress: goBack } : undefined,
          onClose,
          onNew: showsNew ? () => open(null) : undefined,
        })
      : null;

  let content: Element;
  if (place === undefined) {
    content = failed
      ? h(NotLoaded, { look, onTryAgain: () => void model.ask(null) })
      : h(RN.View, { style: { flex: 1, justifyContent: 'center' } }, h(RN.ActivityIndicator, { color: look.secondaryText }));
  } else if (place === 'list') {
    content = h(List, { look, threads: news.threads, onOpen: open });
  } else {
    content = h(Thread, {
      key: `${person} ${isInside ? 'inside' : 'start'} ${place.threadId ?? ''}`,
      look,
      model,
      options: props,
      threadId: place.threadId,
    });
  }
  return h(RN.View, { style: { flex: 1, backgroundColor: look.background } }, bar, content);
}

interface BarProps {
  look: Look;
  title?: string;
  /** With the name of the screen that it leads back to. */
  back?: { title: string; onPress: () => void };
  onClose?: () => void;
  onNew?: () => void;
}

/** Only where there is no navigation bar: in the sheet, and for an app that shows threads inside the view. */
function Bar({ look, title, back, onClose, onNew }: BarProps): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  const { labels, action } = look;
  return h(
    RN.View,
    {
      style: {
        flexDirection: look.isLargeType ? 'column' : 'row',
        alignItems: look.isLargeType ? 'flex-start' : 'center',
        justifyContent: 'space-between',
        gap: look.isLargeType ? 0 : 12,
        paddingHorizontal: 16,
        paddingVertical: 4,
        borderBottomWidth: 1,
        borderBottomColor: look.line,
      },
    },
    h(
      RN.View,
      { style: { flex: look.isLargeType ? undefined : 1, alignItems: 'flex-start' } },
      back
        ? h(TextButton, { title: back.title, color: action, onPress: back.onPress, leadsBack: true })
        : onClose && h(TextButton, { title: labels.close, color: action, onPress: onClose })
    ),
    title
      ? h(
          RN.Text,
          { accessibilityRole: 'header', style: { flexShrink: 1, fontSize: 17, fontWeight: '600', color: look.text } },
          title
        )
      : null,
    h(
      RN.View,
      { style: { flex: look.isLargeType ? undefined : 1, alignItems: 'flex-end' } },
      onNew ? h(TextButton, { title: labels.new, color: action, onPress: onNew }) : null
    )
  );
}

function NotLoaded({ look, onTryAgain }: { look: Look; onTryAgain: () => void }): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  return h(
    RN.View,
    { style: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 4 } },
    h(RN.Text, { style: { fontSize: 17, textAlign: 'center', color: look.secondaryText } }, look.labels.notLoaded),
    h(TextButton, { title: look.labels.tryAgain, color: look.action, onPress: onTryAgain })
  );
}

// ── the list ─────────────────────────────────────────────────────────────────

interface ListProps {
  look: Look;
  threads: MessageThread[];
  onOpen: (threadId: string) => void;
}

function List({ look, threads, onOpen }: ListProps): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  return h(
    RN.ScrollView,
    { style: { flex: 1 }, contentInsetAdjustmentBehavior: 'automatic', contentContainerStyle: wide },
    ...threads.map((thread) => h(ThreadRow, { key: thread.id, look, thread, onPress: () => onOpen(thread.id) }))
  );
}

function ThreadRow({ look, thread, onPress }: { look: Look; thread: MessageThread; onPress: () => void }): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  const { labels, locale } = look;
  const { last, unread } = thread;
  const state = stateLabel(last.state, labels);
  const small = { fontSize: 14, color: look.secondaryText };
  return h(
    RN.Pressable,
    {
      onPress,
      accessibilityRole: 'button',
      accessibilityLabel: [spoken(last, labels, locale), state].filter(Boolean).join(', '),
      accessibilityValue: unread > 0 ? { text: unreadLabel(labels, unread) } : undefined,
      style: ({ pressed }: { pressed: boolean }) => ({
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 4,
        borderBottomWidth: 1,
        borderBottomColor: look.line,
        opacity: pressed ? 0.5 : 1,
      }),
    },
    h(
      RN.View,
      { style: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 12 } },
      h(
        RN.Text,
        { style: { fontSize: 15, fontWeight: '600', color: look.text } },
        last.author === 'customer' ? labels.you : labels.team
      ),
      h(
        RN.View,
        { style: { flexDirection: 'row', alignItems: 'center', gap: 8 } },
        h(RN.Text, { style: small }, shortDate(last.date, labels, locale)),
        unread > 0 ? h(UnreadNumber, { look, count: unread }) : null
      )
    ),
    h(
      RN.Text,
      { numberOfLines: 2, style: { fontSize: 17, color: unread > 0 ? look.text : look.secondaryText } },
      last.text
    ),
    state ? h(RN.Text, { style: small }, state) : null
  );
}

function UnreadNumber({ look, count }: { look: Look; count: number }): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  return h(
    RN.View,
    { style: { minWidth: 22, paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, alignItems: 'center', backgroundColor: look.tint } },
    h(RN.Text, { style: { fontSize: 13, fontWeight: '600', color: look.onTint } }, unreadNumber(count))
  );
}

// ── a thread ─────────────────────────────────────────────────────────────────

interface ThreadProps {
  look: Look;
  model: MessagesModel;
  options: MessagesViewProps;
  threadId: string | null;
}

function Thread({ look, model, options, threadId: given }: ThreadProps): Element {
  const React = react();
  const RN = reactNative();
  const h = React.createElement;
  const { labels, locale } = look;
  /** Null until the first message of a new one. */
  const [threadId, setThreadId] = React.useState<string | null>(given);
  const current = threadId === null ? null : model.current(threadId);
  const [draft, setDraft] = React.useState(() => model.draft(current));
  const [kind, setKind] = React.useState<FeedbackKind>('question');
  const messages = model.messagesIn(threadId);
  const { news, isActive } = model;

  // It was deleted. What is written next begins a new one.
  const wasThere = React.useRef(false);
  const isThere = threadId !== null && model.has(threadId);
  React.useEffect(() => {
    if (isThere) wasThere.current = true;
    else if (wasThere.current) {
      wasThere.current = false;
      setThreadId(null);
    }
  }, [isThere]);

  React.useEffect(() => {
    if (current === null || isNewThread(current) || !isActive) return undefined;
    return model.keepAsking(current, () => setThreadId(null));
  }, [current, isActive]);

  React.useEffect(() => model.setDraft(current, draft), [current, draft]);

  // Tells somebody who cannot see it that the team has written.
  const known = React.useRef<Set<string> | undefined>(undefined);
  React.useEffect(() => {
    const before = known.current;
    if (messages.length > 0) known.current = new Set(messages.map(({ id }) => id));
    if (!before || !isActive) return;
    for (const { id, author, text } of messages) {
      if (author === 'team' && !before.has(id)) RN.AccessibilityInfo.announceForAccessibility(`${labels.team}, ${text}`);
    }
  }, [messages.map(({ id }) => id).join()]);

  const seen = useSeen(messages, isActive, (number) => {
    if (current !== null) model.markSeen(current, number);
  });
  const end = useEnd(messages[messages.length - 1]?.id);
  const keyboard = useKeyboard(options.keyboardVerticalOffset);
  const { bottomInset = keyboard.inset } = options;

  const send = (): void => {
    const text = draft;
    setDraft('');
    const more = options.asksForKind ? { kind } : {};
    void model.send(text, { threadId: current ?? undefined, metadata: options.metadata, ...more }).then((thread) => {
      if (thread === undefined) setDraft((typed) => typed || text);
      else setThreadId((before) => before ?? thread);
    });
  };

  const rows = messages.flatMap((message, index): Child[] => [
    beginsDay(message.date, messages[index - 1]?.date) &&
      h(
        RN.Text,
        {
          key: `day ${message.id}`,
          accessibilityRole: 'header',
          style: { fontSize: 14, textAlign: 'center', color: look.secondaryText, paddingVertical: 12 },
        },
        dayOf(message.date, labels, locale)
      ),
    h(MessageRow, { key: message.id, look, model, message, onLayout: (event: Layout) => seen.place(message, event) }),
  ]);
  const notes = h(Notes, { look, note: news.replies ? options.note : undefined });

  let top: Child = null;
  if (messages.length === 0) {
    if (threadId === null) top = h(Greeting, { look, options, news, kind, onKind: setKind });
    else if (model.failed) top = h(NotLoaded, { look, onTryAgain: () => void model.ask(current) });
    else top = h(RN.ActivityIndicator, { color: look.secondaryText, style: { paddingTop: 40 } });
  }

  return h(
    RN.View,
    { ref: keyboard.view, onLayout: keyboard.measure, collapsable: false, style: { flex: 1, paddingBottom: Math.max(keyboard.covered, bottomInset) } },
    h(
      RN.ScrollView,
      {
        ref: end.scrollView,
        style: { flex: 1 },
        contentContainerStyle: { ...wide, paddingHorizontal: 16, paddingVertical: 8 },
        contentInsetAdjustmentBehavior: 'automatic',
        keyboardDismissMode: RN.Platform.OS === 'ios' ? 'interactive' : 'on-drag',
        keyboardShouldPersistTaps: 'handled',
        scrollEventThrottle: 100,
        onScroll: (event: ScrollEvent) => {
          seen.scroll(event);
          end.scroll(event);
        },
        onLayout: (event: Layout) => {
          seen.resize(event);
          end.resize(event);
        },
        onContentSizeChange: end.grow,
      },
      top,
      ...rows,
      look.isLargeType ? notes : null
    ),
    h(
      RN.View,
      { style: { ...wide, paddingHorizontal: 16, paddingVertical: 8, gap: 6 } },
      news.isOn
        ? h(Field, { look, draft, onDraft: setDraft, onSend: send })
        : h(
            RN.Text,
            { style: { fontSize: 17, textAlign: 'center', paddingVertical: 11, color: look.secondaryText } },
            labels.off
          ),
      news.isOn && !look.isLargeType ? notes : null
    )
  );
}

const wide = { width: '100%', maxWidth: WIDEST, alignSelf: 'center' };

interface GreetingProps {
  look: Look;
  options: MessagesOptions;
  news: MessageNews;
  kind: FeedbackKind;
  onKind: (kind: FeedbackKind) => void;
}

function Greeting({ look, options, news, kind, onKind }: GreetingProps): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  const { labels } = look;
  const center = { fontSize: 17, textAlign: 'center', color: look.text };
  const hint = { ...center, color: look.secondaryText };
  const kinds = { question: labels.aboutQuestion, bug: labels.aboutBug, idea: labels.aboutIdea, praise: labels.aboutPraise };
  return h(
    RN.View,
    { style: { paddingVertical: 24, gap: 16 } },
    h(RN.Text, { style: center }, options.greeting ?? labels.greeting),
    news.replies ? null : h(RN.Text, { style: hint }, labels.onlyRead),
    options.asksForKind && news.isOn
      ? h(
          RN.View,
          { accessibilityRole: 'radiogroup', accessibilityLabel: labels.about, style: { gap: 8 } },
          h(RN.Text, { style: hint }, labels.about),
          h(
            RN.View,
            { style: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8 } },
            ...KINDS.map((one) =>
              h(
                RN.Pressable,
                {
                  key: one,
                  onPress: () => onKind(one),
                  accessibilityRole: 'radio',
                  accessibilityState: { checked: one === kind, selected: one === kind },
                  style: {
                    minHeight: 44,
                    justifyContent: 'center',
                    paddingHorizontal: 16,
                    borderRadius: 22,
                    borderWidth: one === kind ? 2 : 1,
                    // As much room with the thin line as with the thick one.
                    margin: one === kind ? 0 : 1,
                    borderColor: one === kind ? look.tint : look.line,
                  },
                },
                h(RN.Text, { style: { fontSize: 15, fontWeight: one === kind ? '600' : '400', color: look.text } }, kinds[one])
              )
            )
          )
        )
      : null
  );
}

function Notes({ look, note }: { look: Look; note: string | undefined }): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  const style = { fontSize: 13, textAlign: 'center', color: look.secondaryText };
  return h(
    RN.View,
    { style: { gap: 2 } },
    note ? h(RN.Text, { style }, note) : null,
    h(RN.Text, { style }, look.labels.noSecrets)
  );
}

interface FieldProps {
  look: Look;
  draft: string;
  onDraft: (text: string) => void;
  onSend: () => void;
}

function Field({ look, draft, onDraft, onSend }: FieldProps): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  const { labels, tint } = look;
  // The server counts like this, and an emoji is more than one.
  const isTooLong = draft.length > MOST_CHARACTERS;
  const canSend = !isTooLong && draft.trim().length > 0;
  // iOS measures a field again when somebody types, but not when the text is taken out of it.
  // On a phone in Arabic, Android's lines are taller than React Native measures them.
  const lineHeight = RN.Platform.OS === 'android' && RN.I18nManager.isRTL ? 30 : undefined;
  const oneLine = Math.max(44, Math.ceil((lineHeight ?? 17 * 1.25) * RN.useWindowDimensions().fontScale) + 24);
  return h(
    RN.View,
    { style: { gap: 6 } },
    h(
      RN.View,
      { style: { flexDirection: 'row', alignItems: 'flex-end', gap: 4 } },
      h(RN.TextInput, {
        value: draft,
        onChangeText: onDraft,
        multiline: true,
        placeholder: labels.placeholder,
        accessibilityLabel: labels.placeholder,
        placeholderTextColor: look.secondaryText,
        selectionColor: tint,
        cursorColor: tint,
        style: {
          flex: 1,
          minHeight: 44,
          maxHeight: look.isLargeType ? 220 : 148,
          height: draft === '' ? oneLine : undefined,
          paddingHorizontal: 14,
          paddingTop: 11,
          paddingBottom: 11,
          fontSize: 17,
          lineHeight,
          color: look.text,
          borderWidth: 1,
          borderColor: look.line,
          borderRadius: 22,
          textAlignVertical: 'center',
          // The field does not follow the app's direction, as texts do.
          textAlign: RN.I18nManager.isRTL ? 'right' : undefined,
        },
      }),
      h(
        RN.Pressable,
        {
          onPress: onSend,
          disabled: !canSend,
          accessibilityRole: 'button',
          accessibilityLabel: labels.send,
          accessibilityState: { disabled: !canSend },
          style: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
        },
        h(
          RN.View,
          {
            style: {
              width: 32,
              height: 32,
              borderRadius: 16,
              alignItems: 'center',
              backgroundColor: canSend ? tint : look.secondaryText,
              opacity: canSend ? 1 : 0.4,
            },
          },
          h(Arrow, { color: canSend ? look.onTint : look.background })
        )
      )
    ),
    isTooLong ? h(RN.Text, { accessibilityLiveRegion: 'polite', style: { fontSize: 14, color: look.text } }, labels.tooLong) : null
  );
}

function Arrow({ color }: { color: string | object }): Element {
  const { createElement: h } = react();
  return h(
    reactNative().View,
    { style: { width: 16, height: 16, marginTop: 8, alignItems: 'center' } },
    h(Stroke, { color, length: 9, top: 3.6, x: -2.4, turn: -45 }),
    h(Stroke, { color, length: 9, top: 3.6, x: 2.4, turn: 45 }),
    h(Stroke, { color, length: 13.5, top: 7.4, turn: 90 })
  );
}

// ── a message ────────────────────────────────────────────────────────────────

interface MessageRowProps {
  look: Look;
  model: MessagesModel;
  message: ShownMessage;
  onLayout: (event: Layout) => void;
}

function MessageRow({ look, model, message, onLayout }: MessageRowProps): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  const { labels, locale, tint } = look;
  const isOwn = message.author === 'customer';
  const state = stateLabel(message.state, labels);
  const parts = isOwn ? [{ text: message.text }] : linkParts(message.text);
  const link = parts.find((part) => 'url' in part && part.url) as { url: string } | undefined;
  const open = (url: string): void => void RN.Linking.openURL(url).catch(() => undefined);
  const side = isOwn ? 'flex-end' : 'flex-start';
  const opens = link && {
    accessibilityRole: 'link',
    accessibilityActions: [{ name: 'activate' }],
    onAccessibilityAction: () => open(link.url),
    onAccessibilityTap: () => open(link.url),
  };
  return h(
    RN.View,
    { onLayout, style: { alignItems: side, paddingVertical: 4, [isOwn ? 'paddingStart' : 'paddingEnd']: 40 } },
    h(
      RN.View,
      {
        accessible: true,
        accessibilityLabel: spoken(message, labels, locale),
        accessibilityValue: state ? { text: state } : undefined,
        style: { alignItems: side, gap: 4, maxWidth: '100%' },
        ...opens,
      },
      h(
        RN.View,
        { style: { maxWidth: '100%', borderRadius: 18, overflow: 'hidden', backgroundColor: isOwn ? undefined : look.bubble } },
        // Behind the text in its usual color, so that it can be read with any tint.
        isOwn
          ? h(RN.View, { style: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, backgroundColor: tint, opacity: 0.2 } })
          : null,
        h(
          RN.Text,
          { selectable: true, style: { fontSize: 17, lineHeight: 22, color: look.text, paddingHorizontal: 12, paddingVertical: 8 } },
          ...parts.map((part, index) => {
            const url = 'url' in part ? part.url : undefined;
            if (!url) return part.text;
            return h(RN.Text, { key: index, onPress: () => open(url), style: { textDecorationLine: 'underline' } }, part.text);
          })
        )
      ),
      h(
        RN.Text,
        { style: { fontSize: 12, color: look.secondaryText } },
        [timeOf(message.date, locale), state].filter(Boolean).join(' · ')
      )
    ),
    message.state === 'notSent'
      ? h(
          RN.View,
          { style: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 20 } },
          h(TextButton, { title: labels.tryAgain, color: look.action, small: true, onPress: () => model.sendAnew(message.id) }),
          h(TextButton, { title: labels.delete, color: '#e5484d', small: true, onPress: () => model.drop(message.id) })
        )
      : null
  );
}

// ── what a thread keeps an eye on ────────────────────────────────────────────

interface ScrollEvent {
  nativeEvent: {
    contentOffset: { y: number };
    layoutMeasurement: { height: number };
    contentSize: { height: number };
  };
}

interface Seen {
  place(message: ShownMessage, event: Layout): void;
  scroll(event: ScrollEvent): void;
  resize(event: Layout): void;
}

/** Seen is what the team wrote and was on the screen for a second, with the app in front. */
function useSeen(messages: ShownMessage[], isActive: boolean, onSeen: (number: number) => void): Seen {
  const React = react();
  const [places] = React.useState(() => new Map<string, { y: number; height: number }>());
  const window = React.useRef({ top: 0, height: 0 });
  const [last, setLast] = React.useState<number | undefined>(undefined);
  const look = (): void => {
    const { top, height } = window.current;
    const numbers = messages.flatMap(({ id, author, number }) => {
      const place = author === 'team' ? places.get(id) : undefined;
      // Any part of it, except for a line that nobody can read.
      const isVisible = place && place.y + place.height > top + 8 && place.y < top + height - 8;
      return isVisible && number !== undefined ? [number] : [];
    });
    setLast(numbers.length > 0 ? Math.max(...numbers) : undefined);
  };
  React.useEffect(look, [messages.map(({ id }) => id).join()]);
  React.useEffect(() => {
    if (last === undefined || !isActive) return undefined;
    const timer = setTimeout(() => onSeen(last), 1000);
    return () => clearTimeout(timer);
  }, [last, isActive]);
  return {
    place: (message, { nativeEvent }) => {
      places.set(message.id, nativeEvent.layout);
      look();
    },
    scroll: ({ nativeEvent }) => {
      window.current = { top: nativeEvent.contentOffset.y, height: nativeEvent.layoutMeasurement.height };
      look();
    },
    resize: ({ nativeEvent }) => {
      window.current.height = nativeEvent.layout.height;
      look();
    },
  };
}

interface End {
  scrollView: { current: Scrollable | null };
  scroll(event: ScrollEvent): void;
  grow(width: number, height: number): void;
  resize(event: Layout): void;
}

/** Begins at the newest message, and goes there again with each new one and with the keyboard. */
function useEnd(newest: string | undefined): End {
  const React = react();
  const RN = reactNative();
  const scrollView = React.useRef<Scrollable | null>(null);
  const reducesMotion = React.useRef(false);
  const shown = React.useRef<string | undefined>(undefined);
  const isAtEnd = React.useRef(true);
  const size = React.useRef({ content: 0, window: 0 });
  const go = (animated: boolean): void => {
    // What is shorter than the screen stays where it is.
    if (size.current.content > size.current.window) scrollView.current?.scrollToEnd?.({ animated });
  };
  React.useEffect(() => {
    void RN.AccessibilityInfo.isReduceMotionEnabled()
      .then((reduces) => (reducesMotion.current = reduces))
      .catch(() => undefined);
  }, []);
  return {
    scrollView,
    scroll: ({ nativeEvent: { contentOffset, layoutMeasurement, contentSize } }) => {
      isAtEnd.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 40;
    },
    // After the new message has its place.
    grow: (_width, height) => {
      size.current.content = height;
      if (newest === undefined) return;
      const isFirst = shown.current === undefined;
      if (shown.current === newest && !isAtEnd.current) return;
      shown.current = newest;
      go(!isFirst && !reducesMotion.current);
    },
    resize: ({ nativeEvent }) => {
      size.current.window = nativeEvent.layout.height;
      if (newest !== undefined && isAtEnd.current) go(false);
    },
  };
}

interface KeyboardRoom {
  view: { current: Measurable | null };
  /** What the keyboard covers of the view. */
  covered: number;
  /** What the edge of the screen covers. Nothing where the app has a bar below the view. */
  inset: number;
  measure(): void;
}

/**
 * Keeps the text field above the keyboard, wherever the app puts the view, and
 * also where Android makes the window smaller by itself: there nothing is covered.
 */
function useKeyboard(offset: number | undefined): KeyboardRoom {
  const React = react();
  const RN = reactNative();
  const view = React.useRef<Measurable | null>(null);
  const top = React.useRef<number | undefined>(undefined);
  const [room, setRoom] = React.useState(0);
  const screen = RN.useWindowDimensions().height;
  const bottom = useInsets()?.bottom ?? 0;
  const [inset, setInset] = React.useState(bottom);
  const measure = (): void => {
    const keyboardTop = top.current;
    if (keyboardTop === undefined) setRoom(0);
    view.current?.measureInWindow?.((_x, y, _width, height) => {
      if (height === 0) return;
      setInset(covered({ y, height }, screen - bottom, offset));
      if (keyboardTop !== undefined && top.current === keyboardTop) setRoom(covered({ y, height }, keyboardTop, offset));
    });
  };
  React.useEffect(measure, [screen, bottom, offset]);
  React.useEffect(() => {
    const isIos = RN.Platform.OS === 'ios';
    const shows = RN.Keyboard.addListener(isIos ? 'keyboardWillShow' : 'keyboardDidShow', (event) => {
      top.current = event?.endCoordinates?.screenY;
      measure();
    });
    const hides = RN.Keyboard.addListener(isIos ? 'keyboardWillHide' : 'keyboardDidHide', () => {
      top.current = undefined;
      measure();
    });
    return () => {
      shows.remove();
      hides.remove();
    };
  }, [offset]);
  return { view, covered: room, inset: Math.min(inset, bottom), measure };
}

// ── the sheet ────────────────────────────────────────────────────────────────

let showInHost: ((options: MessagesOptions) => void) | undefined;

/** Returns false when no `<MessagesHost />` is mounted. */
export function presentInHost(options: MessagesOptions): boolean {
  showInHost?.(options);
  return showInHost !== undefined;
}

/** Mount it once near the root of the app, for `RevenueHog.presentMessages()`. */
export function MessagesHost(props: Pick<MessagesViewProps, 'colors'> = {}): Element {
  const React = react();
  const RN = reactNative();
  const h = React.createElement;
  const [options, setOptions] = React.useState<MessagesOptions | undefined>(undefined);
  const [height, setHeight] = React.useState(0);
  const screen = RN.useWindowDimensions();
  React.useEffect(() => {
    const show = (next: MessagesOptions): void => setOptions((shown) => shown ?? next);
    showInHost = show;
    return () => {
      if (showInHost === show) showInHost = undefined;
    };
  }, []);
  const look = useLook({ ...options, ...props });
  const close = (): void => setOptions(undefined);
  const isIos = RN.Platform.OS === 'ios';
  // On a wide screen a sheet floats, and then nobody knows how much of it the keyboard covers.
  const isWide = RN.Platform.isPad === true || Math.min(screen.width, screen.height) >= 600;
  return h(
    RN.Modal,
    {
      visible: options !== undefined,
      animationType: 'slide',
      presentationStyle: isIos && !isWide ? 'pageSheet' : 'fullScreen',
      onRequestClose: close,
    },
    options
      ? h(
          RN.View,
          {
            onLayout: ({ nativeEvent }: Layout) => setHeight(nativeEvent.layout.height),
            style: { flex: 1, backgroundColor: look.background },
          },
          h(
            SafeArea,
            null,
            h(Messages, {
              ...options,
              ...props,
              onClose: close,
              keyboardVerticalOffset: isIos && height > 0 ? Math.max(0, screen.height - height) : 0,
            })
          )
        )
      : null
  );
}

/** Below the status bar. What is at the lower edge, the view sees to. */
function SafeArea({ children }: { children?: unknown }): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  const provider = safeArea()?.SafeAreaProvider;
  // The sheet has other insets than the app around it.
  if (provider) return h(provider, null, h(BelowStatusBar, null, children));
  return h(RN.SafeAreaView ?? RN.View, { style: { flex: 1 } }, children);
}

function BelowStatusBar({ children }: { children?: unknown }): Element {
  const { createElement: h } = react();
  const RN = reactNative();
  return h(RN.View, { style: { flex: 1, paddingTop: useInsets()?.top ?? 0 } }, children);
}
