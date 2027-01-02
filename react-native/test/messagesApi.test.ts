import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttestModule } from '../src/attestation';
import { memoryStorage } from '../src/storage';
import type { RevenueHogConfig } from '../src/types';
import { keyStore, list, messageServer, news, thread, told, until, type KeyStore } from './messageHelpers';
import { installModules } from './modules';

let uninstall = (): void => {};
afterEach(() => {
  uninstall();
  vi.restoreAllMocks();
});

async function launch(keys: KeyStore | undefined = keyStore()) {
  const native = { ...keys.module } as Partial<AttestModule>;
  uninstall = installModules({
    'react-native': {
      Platform: { OS: 'ios', constants: {} },
      NativeModules: { RevenueHogAttest: native },
      AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
    },
  });
  vi.resetModules();
  const sdk = await import('../src/index');
  const server = messageServer();
  const config = {
    baseUrl: 'https://example.test',
    bundleId: 'com.example.app',
    logLevel: 'warn',
    enableInTests: true,
    storage: memoryStorage(),
    autoAttribution: false,
    churnSurveyAutoTrigger: false,
    fetch: server.fetch,
  } satisfies RevenueHogConfig;
  return { ...sdk, RevenueHog: sdk.default, server, config, native };
}

describe('the calls for a screen of your own', () => {
  it('write, read and say what was seen', async () => {
    const { RevenueHog, server, config } = await launch();
    RevenueHog.configure(config);
    const counts: number[] = [];
    const stop = RevenueHog.onUnreadMessages((count) => counts.push(count));
    expect(await RevenueHog.sendMessage('Hi', { kind: 'idea' })).toEqual({ status: 'sent', threadId: 't1' });
    const answer = told(20, 'team', 'Hello', { at: '2027-01-02T11:00:00.000Z' });
    server.list = list(thread('t1', 2, answer, { unread: 1 }));
    const [first] = await RevenueHog.messageThreads();
    expect(first).toEqual({
      id: 't1',
      unread: 1,
      last: { id: 'm20', author: 'team', text: 'Hello', date: new Date('2027-01-02T11:00:00Z'), state: 'sent' },
    });
    const inner = server.fetch;
    RevenueHog.configure({
      ...config,
      fetch: async (url, init) =>
        url.endsWith('/threads/messages')
          ? { status: 200, text: async () => news(2, [told(1, 'customer', 'Hi', { clientId: 'c1' }), answer]) }
          : inner(url, init),
    });
    const messages = await RevenueHog.messages('t1');
    expect(messages.map(({ id, text }) => [id, text])).toEqual([['c1', 'Hi'], ['m20', 'Hello']]);
    // The place in the thread is nothing for the app.
    expect(messages[0]).not.toHaveProperty('number');
    await RevenueHog.markSeen('t1');
    await until(() => counts.at(-1) === 0 && counts.includes(1));
    stop();
  });

  it('reject or do nothing while the SDK is not running', async () => {
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { RevenueHog, MessagesError, config } = await launch();
    await expect(RevenueHog.messageThreads()).rejects.toBeInstanceOf(MessagesError);
    await expect(RevenueHog.messages('t1')).rejects.toMatchObject({ code: 'notRunning' });
    expect(warn.mock.calls.flat().join()).toContain('messages called before configure');
    warn.mockClear();
    RevenueHog.startWithoutTracking(config);
    await expect(RevenueHog.messageThreads()).rejects.toMatchObject({ code: 'notRunning' });
    expect((await RevenueHog.sendMessage('Hi')).status).toBe('rejected');
    await RevenueHog.markSeen('t1');
    RevenueHog.presentMessages();
    expect(warn).not.toHaveBeenCalled();
  });

  it('asks for the host when there is none', async () => {
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { RevenueHog, config } = await launch();
    RevenueHog.configure(config);
    RevenueHog.presentMessages();
    expect(warn.mock.calls.flat().join()).toContain('<MessagesHost />');
  });
});

it('sends at the start of the app what waited', async () => {
  const keys = keyStore();
  const storage = memoryStorage();
  const first = await launch(keys);
  first.server.isOffline = true;
  first.RevenueHog.configure({ ...first.config, storage });
  expect((await first.RevenueHog.sendMessage('Hi')).status).toBe('queued');
  first.RevenueHog.configure({ ...first.config, storage: memoryStorage() });
  uninstall();
  const next = await launch(keys);
  next.RevenueHog.configure({ ...next.config, storage });
  await until(() => next.server.written().length === 1);
  expect(next.server.written()[0]!.body.message).toBe('Hi');
});
