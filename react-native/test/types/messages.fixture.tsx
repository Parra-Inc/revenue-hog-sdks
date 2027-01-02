// Compiled against the built package with real React types, as an app would use it.
import RevenueHog, {
  MessagesError,
  MessagesHost,
  MessagesView,
  useMessages,
  useUnreadMessages,
  type MessagesOptions,
  type MessageThread,
  type SendMessageResult,
  type ThreadMessage,
} from '../../dist/index';

const options: MessagesOptions = {
  title: 'Help',
  greeting: 'Hi!',
  note: 'We usually answer within a day.',
  asksForKind: true,
  tint: '#6750a4',
  locale: 'de',
  metadata: { source: 'menu' },
};

export function Screen({ push }: { push: (threadId: string | null) => void }) {
  const unread: number = useUnreadMessages();
  const { isOn, replies, threads } = useMessages();
  return (
    <>
      <MessagesHost />
      <MessagesHost colors={{ background: '#fff', onTint: '#fff', action: '#6750a4' }} />
      <MessagesView />
      <MessagesView {...options} />
      <MessagesView threadId={null} hidesNewMessageButton bottomInset={34} keyboardVerticalOffset={0} />
      <MessagesView threadId={threads[0]?.id} onOpenThread={push} colors={{ text: '#111', line: '#ddd' }} />
      {isOn === undefined || (replies && unread > 0)}
    </>
  );
}

export async function calls(): Promise<void> {
  RevenueHog.presentMessages();
  RevenueHog.presentMessages(options);
  const threads: MessageThread[] = await RevenueHog.messageThreads();
  const messages: ThreadMessage[] = await RevenueHog.messages('t1');
  const date: Date | undefined = messages[0]?.date ?? threads[0]?.last.date;
  const sent: SendMessageResult = await RevenueHog.sendMessage('Hi', { threadId: 't1', kind: 'bug' });
  const thread: string = sent.status === 'rejected' ? sent.reason : sent.threadId;
  await RevenueHog.markSeen(thread);
  const stop: () => void = RevenueHog.onUnreadMessages((count: number) => void (count + (date ? 1 : 0)));
  stop();
  const code: 'notRunning' | 'noAnswer' | 'notFound' = new MessagesError('noAnswer').code;
  void code;
  // @ts-expect-error there is no such kind
  void RevenueHog.sendMessage('Hi', { kind: 'rant' });
}
