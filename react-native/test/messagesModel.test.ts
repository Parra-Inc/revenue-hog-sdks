import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HogClient } from '../src/client';
import { MessageHub } from '../src/messageHub';
import { MessagesModel } from '../src/messagesModel';
import { makeClient } from './helpers';
import { keyStore, list, messageServer, news, thread, told, until, type MessageServer } from './messageHelpers';
import { installModules } from './modules';

let hub: MessageHub;
let server: MessageServer;
let client: HogClient;
let changeState: (state: string) => void;
let uninstall = (): void => {};
const ends: (() => void)[] = [];

beforeEach(() => {
  const listeners = new Set<(state: string) => void>();
  changeState = (state) => listeners.forEach((listener) => listener(state));
  const AppState = {
    currentState: 'active',
    addEventListener: (_type: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return { remove: () => void listeners.delete(listener) };
    },
  };
  uninstall = installModules({ 'react-native': { AppState } });
  hub = new MessageHub();
  server = messageServer();
  ({ client } = makeClient(server, {}, undefined, undefined, {
    attestModule: keyStore().module,
    messageHub: hub,
    isForeground: () => true,
  }));
});
afterEach(() => {
  ends.splice(0).forEach((end) => end());
  client.stop();
  uninstall();
  vi.useRealTimers();
});

function open(): MessagesModel {
  const model = new MessagesModel(() => {}, hub, () => client.messages);
  ends.push(model.listen());
  return model;
}
const asked = (): string[] => server.requests.map(({ url, body }) => `${url.split('/v1/')[1]} ${body.threadId ?? ''}`.trim());

describe('the screen', () => {
  it('knows a message at once', async () => {
    server.isOffline = true;
    const model = open();
    const sent = await model.send('Hello', {});
    expect(model.messagesIn(sent!).map(({ text }) => text)).toEqual(['Hello']);
    expect(model.has(sent!)).toBe(true);
    expect(await model.send('  ', {})).toBeUndefined();
  });

  // React runs the effects of what is inside a screen first, and there is the thread.
  it('asks for its thread also before it listens', async () => {
    const list = open();
    ends.push(list.keepAsking(null));
    await until(() => asked().length === 1);
    const above = new MessagesModel(() => {}, hub, () => client.messages);
    ends.push(above.keepAsking('t1'));
    ends.push(above.listen());
    await until(() => asked().length === 2);
    expect(asked()).toEqual(['threads', 'threads/messages t1']);
    expect(list.wasLeft).toBe(true);
  });

  it('notices when another one is opened over it', () => {
    const below = open();
    expect(below.wasLeft).toBe(false);
    const above = open();
    expect(below.wasLeft).toBe(true);
    expect(above.wasLeft).toBe(false);
  });

  it('starts anew for the next person, without their draft', async () => {
    const model = open();
    await client.identify('u1');
    const sent = await model.send('Mine', {});
    model.setDraft(sent!, 'Not yet sent');
    // The person closes the screen and opens it again.
    expect(open().draft(sent!)).toBe('Not yet sent');
    const before = model.person;
    await client.reset();
    expect(model.person).toBeGreaterThan(before);
    expect(model.draft(sent!)).toBe('');
    await until(() => !model.has(sent!));
  });

  it('keeps everything for the guest who signs in', async () => {
    const model = open();
    const sent = await model.send('As a guest', {});
    const before = model.person;
    await client.identify('u1');
    await until(() => asked().includes('identify'));
    expect(model.person).toBe(before);
    expect(model.has(sent!)).toBe(true);
  });
});

describe('asking', () => {
  beforeEach(() => void vi.useFakeTimers());
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('asks often at first and then less, and ends', async () => {
    server.list = list(thread('t1', 1, told(1, 'team', 'Hi')));
    const end = open().keepAsking(null);
    await wait(29_000);
    expect(asked()).toHaveLength(10);
    await wait(91_000);
    expect(asked().length).toBeLessThan(22);
    end();
    const before = asked().length;
    await wait(60_000);
    expect(asked()).toHaveLength(before);
  });

  // The server answers 30 questions a minute. A list behind a thread must not ask as well.
  it('asks only for the screen that was opened last', async () => {
    server.list = list(thread('t1', 1, told(1, 'team', 'Hi')));
    const below = open();
    ends.push(below.keepAsking(null));
    await wait(100);
    const end = open().keepAsking('t1', () => {});
    await wait(9100);
    expect(asked()).toEqual(['threads', ...Array<string>(4).fill('threads/messages t1')]);
    // The list may begin anew while it is hidden. It still waits.
    ends.push(below.keepAsking(null));
    await wait(100);
    expect(asked()).toHaveLength(5);
    end();
    await wait(100);
    expect(asked().slice(5)).toEqual(['threads']);
  });

  it('rests while nobody can see the app', () => {
    const model = open();
    changeState('inactive');
    expect(model.isActive).toBe(false);
    changeState('active');
    expect(model.isActive).toBe(true);
  });

  it('says when there is no such thread, and when nobody answers', async () => {
    const model = open();
    const inner = server.fetch;
    let status = 410;
    server.fetch = async (url, init) => (url.endsWith('/threads/messages') ? { status } : inner(url, init));
    ({ client } = makeClient(server, {}, undefined, undefined, { attestModule: keyStore().module, messageHub: hub }));
    const gone = vi.fn();
    ends.push(model.keepAsking('t1', gone));
    await wait(100);
    expect(gone).toHaveBeenCalledOnce();
    expect(model.failed).toBe(false);
    status = 500;
    await wait(3000);
    expect(model.failed).toBe(true);
    // Messages were switched off. What is on the screen stays.
    status = 403;
    await wait(3000);
    expect(gone).toHaveBeenCalledOnce();
    expect(model.news.isOn).toBe(false);
  });
});

// Both learn at the same time that the thread was deleted: the message that waits, and the screen.
it('stays with a message that begins a new thread, because the old one was deleted', async () => {
  const inner = server.fetch;
  server.fetch = async (url, init) =>
    url.endsWith('/threads/messages') && init.body.includes('"old"') && !server.isOffline ? { status: 410 } : inner(url, init);
  ({ client } = makeClient(server, {}, undefined, undefined, { attestModule: keyStore().module, messageHub: hub, isForeground: () => true }));
  server.list = list(thread('old', 1, told(1, 'customer', 'Hi')));
  server.gone.add('old');
  const there: boolean[] = [];
  const model = new MessagesModel(() => there.push(model.has('old')), hub, () => client.messages);
  ends.push(model.listen());
  await model.ask(null);
  server.isOffline = true;
  await model.send('Still there?', { threadId: 'old' });
  await until(() => server.written().length === 1);
  there.length = 0;
  server.isOffline = false;
  const gone = vi.fn();
  ends.push(model.keepAsking('old', gone));
  client.messages.opened();
  await until(() => model.current('old') === 't1');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(gone).not.toHaveBeenCalled();
  expect(there).not.toContain(false);
  expect(model.messagesIn('old').map(({ text, state }) => [text, state])).toEqual([['Still there?', 'sent']]);
});

it('reads news that a thread has', async () => {
  const model = open();
  const inner = server.fetch;
  const answer = news(2, [told(1, 'customer', 'Hi'), told(2, 'team', 'Hello')]);
  server.fetch = async (url, init) =>
    url.endsWith('/threads/messages') ? { status: 200, text: async () => answer } : inner(url, init);
  ({ client } = makeClient(server, {}, undefined, undefined, { attestModule: keyStore().module, messageHub: hub }));
  expect(await model.ask('t1')).toBe(true);
  expect(model.messagesIn('t1').map(({ text, number }) => [text, number])).toEqual([['Hi', 1], ['Hello', 2]]);
  model.markSeen('t1', 2);
  await until(() => asked().includes('threads/seen t1'));
});
