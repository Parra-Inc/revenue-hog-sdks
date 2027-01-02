import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientSeams, HogClient } from '../src/client';
import { endOf, MessageHub, NO_NEWS, statusOf, unreadOf } from '../src/messageHub';
import { MessagesError } from '../src/messages';
import type { OutgoingMessage } from '../src/messageRules';
import type { RevenueHogConfig } from '../src/types';
import { makeClient, mockFetch, type MockFetch, type ScriptedResponse } from './helpers';
import {
  fullStorage,
  gate,
  keyStore,
  list,
  messageServer,
  news,
  ok,
  ownersIn,
  pathOf,
  thread,
  told,
  until,
} from './messageHelpers';

const DAY = 86_400_000;
const KEY_HEADER = 'X-RevenueHog-Access-Key';
const clock = { now: 0 };
let disk = fullStorage();
let keys = keyStore();

beforeEach(() => {
  clock.now = Date.parse('2027-01-02T10:00:00Z');
  disk = fullStorage();
  keys = keyStore();
});

/** A launch: the same device with a new client. */
function launch(
  transport: MockFetch,
  hub = new MessageHub(),
  seams: ClientSeams = {},
  config: Partial<RevenueHogConfig> = {}
): HogClient {
  return makeClient(transport, config, disk.storage, () => clock.now, {
    attestModule: keys.module,
    messageHub: hub,
    isForeground: () => true,
    ...seams,
  }).client;
}

const outbox = (): OutgoingMessage[] => JSON.parse(disk.values.get('rh_messages') ?? '[]') as OutgoingMessage[];
const scripted = (...script: ScriptedResponse[]): MockFetch => mockFetch(script);
const texts = async (client: HogClient): Promise<string[][]> =>
  Object.values((await client.messages.news()).messages).map((one) => one.map(({ text }) => text));

describe('writing', () => {
  it('begins a thread with the first message', async () => {
    const server = messageServer();
    const client = launch(server);
    const sent = await client.messages.sendMessage('  It crashes  ', { kind: 'bug', metadata: { source: 'menu' } });
    expect(sent).toEqual({ status: 'sent', threadId: 't1' });
    const [first] = server.requests;
    expect(pathOf(first!.url)).toBe('/api/sdk/v1/messages');
    expect(first!.body).toMatchObject({
      bundleId: 'com.example.app',
      platform: 'ios',
      message: 'It crashes',
      kind: 'bug',
      metadata: { appVersion: '2.1.0', deviceModel: 'iPhone15,2', source: 'menu' },
    });
    expect(first!.body).not.toHaveProperty('threadId');
    expect(first!.body.clientId).toHaveLength(36);
    expect(first!.headers[KEY_HEADER]).toHaveLength(43);
    expect(outbox()).toEqual([]);

    // The next one goes into the same thread with the same key.
    expect(await client.messages.sendMessage('Again', { threadId: 't1' })).toEqual(sent);
    const next = server.requests[1]!;
    expect(next.body.threadId).toBe('t1');
    expect(next.body).not.toHaveProperty('metadata');
    expect(next.body).not.toHaveProperty('kind');
    expect(next.headers[KEY_HEADER]).toBe(first!.headers[KEY_HEADER]);
  });

  it('refuses what the server would not take', async () => {
    const server = messageServer();
    const client = launch(server);
    for (const text of ['', ' \n ', 'a'.repeat(5001), '👩‍👩‍👧'.repeat(700), undefined as unknown as string]) {
      expect((await client.messages.sendMessage(text)).status).toBe('rejected');
    }
    expect(server.requests).toEqual([]);
    expect((await client.messages.sendMessage('a'.repeat(5000))).status).toBe('sent');
    // Too much metadata must not cost the message.
    await client.messages.sendMessage('Hi', { metadata: { log: 'x'.repeat(9000) } });
    expect(server.requests.at(-1)!.body.metadata).not.toHaveProperty('log');
    expect(server.requests.at(-1)!.body.metadata).toHaveProperty('appVersion');
  });

  it('waits without a connection, and goes out when the app is opened', async () => {
    const offline = launch(scripted('network-error'));
    const sent = await offline.messages.sendMessage('Hi');
    expect(sent).toMatchObject({ status: 'queued', threadId: expect.stringMatching(/^new:/) });
    const id = (sent as { threadId: string }).threadId;
    let now = await offline.messages.news();
    expect(now.threads.map((one) => one.id)).toEqual([id]);
    expect(now.messages[id]?.map(({ state }) => state)).toEqual(['sending']);
    expect(offline.messages.triesLater).toBe(true);
    offline.stop();
    expect(offline.messages.triesLater).toBe(false);

    // The app was ended, and starts again a day later.
    clock.now += DAY;
    const server = messageServer();
    const next = launch(server);
    await next.messages.opened();
    expect(server.requests.map(({ body }) => body.message)).toEqual(['Hi']);
    now = await next.messages.news();
    expect(now.threads.map((one) => one.id)).toEqual(['t1']);
    expect(now.messages.t1?.map(({ state }) => state)).toEqual(['sent']);
    expect(endOf(now.renamed, id)).toBe('t1');
  });

  it('goes on by itself after a pause', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const transport = scripted('network-error', ok(JSON.stringify({ ok: true })));
      const client = launch(transport);
      await client.messages.sendMessage('Hi');
      expect(transport.requests).toHaveLength(1);
      clock.now += 2000;
      await vi.advanceTimersByTimeAsync(2000);
      expect(transport.requests).toHaveLength(2);
      expect(outbox()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps two that were written offline together', async () => {
    const server = messageServer();
    server.isOffline = true;
    const client = launch(server);
    const first = (await client.messages.sendMessage('One')) as { threadId: string };
    await client.messages.sendMessage('Two', { threadId: first.threadId });
    server.isOffline = false;
    await client.messages.opened();
    const last = server.requests.slice(-2).map(({ body }) => [body.message, body.threadId]);
    expect(last).toEqual([
      ['One', undefined],
      ['Two', 't1'],
    ]);
    const now = await client.messages.news();
    expect(now.threads).toHaveLength(1);
    expect(now.messages.t1?.map(({ text }) => text)).toEqual(['One', 'Two']);
  });

  it('waits as long as the server says', async () => {
    const transport = scripted({ status: 429, json: '{}', retryAfter: '3600' });
    const client = launch(transport);
    expect((await client.messages.sendMessage('Hi')).status).toBe('queued');
    await client.messages.opened();
    expect(transport.requests).toHaveLength(1);
    const waiting = Object.values((await client.messages.news()).messages)[0];
    expect(waiting?.map(({ state }) => state)).toEqual(['waiting']);
    clock.now += 3_601_000;
    await client.messages.opened();
    expect(transport.requests).toHaveLength(2);
    client.stop();
  });

  it('keeps the text while the app takes no messages', async () => {
    const off = { status: 403, json: '{"error":"messages_off","reason":"messages_off"}' };
    const client = launch(scripted(off));
    expect((await client.messages.sendMessage('Hi')).status).toBe('queued');
    const now = await client.messages.news();
    expect(now).toMatchObject({ isOn: false, isKnown: true });
    expect(await texts(client)).toEqual([['Hi']]);
    expect(outbox()).toHaveLength(1);
    expect(client.messages.triesLater).toBe(false);
  });

  it('goes on as a new thread when the old one is gone', async () => {
    const server = messageServer('t2');
    server.gone.add('t1');
    const client = launch(server);
    const sent = await client.messages.sendMessage('Still there?', { threadId: 't1' });
    expect(sent).toEqual({ status: 'sent', threadId: 't2' });
    expect(server.requests.map(({ body }) => body.threadId)).toEqual(['t1', undefined]);
    const now = await client.messages.news();
    expect(now.threads.map(({ id }) => id)).toEqual(['t2']);
    expect(endOf(now.renamed, 't1')).toBe('t2');
  });

  it('does not ask a server forever that only says gone', async () => {
    const transport = scripted(...Array<number>(50).fill(410));
    const client = launch(transport);
    await client.messages.sendMessage('Hi', { threadId: 't1' });
    expect(transport.requests).toHaveLength(2);
    // The next start of the app is soon enough.
    expect(client.messages.triesLater).toBe(false);
  });

  it('does not send over and over what it cannot cross out', async () => {
    const server = messageServer();
    server.onWrite = () => void (disk.isFull = true);
    const client = launch(server);
    await client.messages.sendMessage('Hi');
    expect(outbox()).toHaveLength(1);
    expect(server.written()).toHaveLength(1);
    expect(client.messages.triesLater).toBe(false);
    // The screen shows it once.
    expect(await texts(client)).toEqual([['Hi']]);
  });

  it('says so when a message cannot be written down', async () => {
    const server = messageServer();
    const client = launch(server);
    await client.appUserId();
    disk.isFull = true;
    expect((await client.messages.sendMessage('Hi')).status).toBe('rejected');
    expect(server.requests).toEqual([]);
  });

  it('forgets a message whose key is lost', async () => {
    const server = messageServer();
    server.isOffline = true;
    const client = launch(server);
    await client.messages.sendMessage('Hi');
    keys.text = '';
    server.isOffline = false;
    const before = server.written().length;
    await client.messages.opened();
    expect(server.written()).toHaveLength(before);
    expect(outbox()).toEqual([]);
  });

  it('keeps a message while the keys cannot be read', async () => {
    const server = messageServer();
    server.isOffline = true;
    const client = launch(server);
    await client.messages.sendMessage('Hi');
    keys.isLocked = true;
    server.isOffline = false;
    await client.messages.opened();
    expect(outbox()).toHaveLength(1);
    expect(client.messages.triesLater).toBe(false);
    keys.isLocked = false;
    await client.messages.opened();
    expect(outbox()).toEqual([]);
  });

  // Blocked people are not told.
  it('shows as sent what was accepted and not kept', async () => {
    const client = launch(scripted(ok('{"ok":true}')));
    expect((await client.messages.sendMessage('Hi')).status).toBe('sent');
    const [shown] = Object.values((await client.messages.news()).messages);
    expect(shown?.map(({ state }) => state)).toEqual(['sent']);
  });

  // A company's proxy answers for the server, and nobody got the message.
  it.each(['<html>Blocked</html>', '{"blocked":true}', '[]', 'true', ''])('tries again after a 200 that is not ours: %s', async (page) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const transport = scripted(ok(page), ok(page), ok(page), ok(page), ok('{"ok":true}'));
      const client = launch(transport);
      expect((await client.messages.sendMessage('Hi')).status).toBe('queued');
      expect(await texts(client)).toEqual([['Hi']]);
      for (const [index, seconds] of [2, 10, 60].entries()) {
        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
        expect(transport.requests).toHaveLength(index + 1);
        clock.now += seconds * 1000;
        await vi.advanceTimersByTimeAsync(1);
        expect(transport.requests).toHaveLength(index + 2);
      }
      // Then it rests until the app is opened.
      expect(client.messages.triesLater).toBe(false);
      expect(outbox()).toHaveLength(1);
      client.messages.opened();
      await vi.advanceTimersByTimeAsync(10);
      expect(outbox()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send again what the server took, even if its answer cannot be read', async () => {
    const transport = scripted(ok('{"ok":true,"threadId":"t1","message":{"id":7}}'));
    const client = launch(transport);
    expect((await client.messages.sendMessage('Hi')).status).toBe('sent');
    expect(outbox()).toEqual([]);
    expect(transport.requests).toHaveLength(1);
  });

  it('leaves a refused message to the person', async () => {
    const transport = scripted(400, 400);
    const client = launch(transport);
    expect((await client.messages.sendMessage('Hi')).status).toBe('rejected');
    await client.messages.opened();
    expect(transport.requests).toHaveLength(1);
    const [message] = outbox();
    expect(message?.isStopped).toBe(true);
    await client.messages.sendAnew(message!.clientId);
    expect(transport.requests).toHaveLength(2);
    await client.messages.drop(message!.clientId);
    expect(outbox()).toEqual([]);
  });

  it('lets only so many wait', async () => {
    const client = launch(scripted(403));
    for (let n = 1; n <= 50; n++) {
      expect((await client.messages.sendMessage(String(n), { threadId: 't1' })).status).toBe('queued');
    }
    expect((await client.messages.sendMessage('51', { threadId: 't1' })).status).toBe('rejected');
    expect(outbox()).toHaveLength(50);
  });

  it('gives up waiting for an answer that never comes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const client = launch(scripted('hang'));
      const sent = client.messages.sendMessage('Hi');
      await vi.advanceTimersByTimeAsync(31_000);
      expect((await sent).status).toBe('queued');
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('who', () => {
  it('sends a message with the guest who signs in', async () => {
    const server = messageServer();
    server.isOffline = true;
    const client = launch(server);
    await client.messages.sendMessage('As a guest');
    const guest = await client.appUserId();
    await client.identify('u1');
    expect(await texts(client)).toEqual([['As a guest']]);
    server.isOffline = false;
    await client.messages.opened();
    expect(server.written().at(-1)!.body).toMatchObject({ appUserId: 'u1', anonymousAppUserId: guest });
  });

  it('sends what the last person wrote as theirs, and does not show it', async () => {
    const server = messageServer();
    server.isOffline = true;
    const client = launch(server);
    await client.identify('u1', undefined, { userHash: 'a'.repeat(64) });
    await client.messages.sendMessage('Mine');
    expect(server.written().at(-1)!.body).toMatchObject({ appUserId: 'u1', userHash: 'a'.repeat(64) });
    await client.reset();
    expect((await client.messages.news()).threads).toEqual([]);
    await client.identify('u2');
    server.isOffline = false;
    await client.messages.opened();
    const { body } = server.written().at(-1)!;
    expect(body.appUserId).toBe('u1');
    expect(body).not.toHaveProperty('userHash');
    expect(body).not.toHaveProperty('anonymousAppUserId');
    expect((await client.messages.news()).threads).toEqual([]);
  });

  it('does not show an answer for the last person', async () => {
    const server = messageServer();
    const held = gate();
    server.list = list(thread('t1', 1, told(1, 'team', 'For somebody else')));
    server.listGate = held.wait;
    const client = launch(server);
    await client.messages.markForWriting(await client.appUserId());
    const asked = client.messages.askForThreads().catch((e: unknown) => e);
    await until(() => server.paths().includes('/api/sdk/v1/threads'));
    await client.reset();
    held.open();
    expect(await asked).toBeInstanceOf(MessagesError);
    expect(await client.messages.news()).toEqual(NO_NEWS);
  });

  // An app that gives no `isGuest` and passes the next user's ID at once.
  it('does not show to a second ID in one go what the first one wrote before', async () => {
    const server = messageServer();
    const client = launch(server);
    await client.identify('u1');
    await client.messages.sendMessage('Mine');
    await client.reset();
    await client.identify('u1');
    server.list = list(thread('t1', 1, told(1, 'customer', 'Mine')));
    await client.messages.askForThreads();
    expect((await client.messages.news()).threads.map(({ id }) => id)).toEqual(['t1']);
    server.isOffline = true;
    await client.identify('u2');
    expect((await client.messages.news()).threads).toEqual([]);
    expect(ownersIn(keys).u2 ?? []).toEqual([]);
    expect(ownersIn(keys).u1).toHaveLength(1);
  });

  it('writes for whoever comes with the call before it', async () => {
    const server = messageServer();
    const client = launch(server);
    void client.identify('u1');
    await client.messages.sendMessage('Hi');
    expect(server.written()[0]!.body.appUserId).toBe('u1');
    void client.reset();
    await client.messages.sendMessage('Hi');
    expect(server.written()[1]!.body.appUserId).not.toBe('u1');
    expect(server.written()[1]!.headers[KEY_HEADER]).not.toBe(server.written()[0]!.headers[KEY_HEADER]);
  });

  // Most apps name the same user at every launch, behind whatever goes out first.
  it('does not wait for a login that changes nothing', async () => {
    const first = launch(messageServer());
    await first.identify('u1');
    first.stop();
    const server = messageServer();
    const held = gate();
    const inner = server.fetch;
    server.fetch = async (url, init) => {
      if (pathOf(url).includes('identify')) await held.wait;
      return inner(url, init);
    };
    const client = launch(server);
    const login = client.identify('u1');
    expect((await client.messages.sendMessage('Hi')).status).toBe('sent');
    expect(server.written()[0]!.body.appUserId).toBe('u1');
    held.open();
    await login;
  });

  it('keeps no draft for the next person', async () => {
    const hub = new MessageHub();
    hub.use();
    const client = launch(messageServer(), hub);
    await client.identify('u1');
    hub.setDraft('t1', 'Not yet sent');
    expect(hub.draft('t1')).toBe('Not yet sent');
    await client.reset();
    expect(hub.draft('t1')).toBe('');
  });
});

describe('reading', () => {
  it('keeps what was written while the list was on its way', async () => {
    const server = messageServer();
    const held = gate();
    server.list = list();
    server.listGate = held.wait;
    const client = launch(server);
    const asked = client.messages.askForThreads();
    await until(() => server.paths().includes('/api/sdk/v1/threads'));
    await client.messages.sendMessage('Hi');
    held.open();
    await asked;
    const now = await client.messages.news();
    expect(now.threads.map(({ id }) => id)).toEqual(['t1']);
    expect(await texts(client)).toEqual([['Hi']]);
    // The next list knows of it. Without it, it was deleted.
    await client.messages.askForThreads();
    expect((await client.messages.news()).threads).toEqual([]);
  });

  it('reads a thread', async () => {
    const question = told(2, 'team', 'Which version?');
    const transport = scripted(
      ok(list(thread('t1', 2, question, { unread: 1 }))),
      ok(news(2, [told(1, 'customer', 'It crashes', { clientId: 'c1' }), question])),
      200,
      ok(news(5, [told(2, 'team', '', { deleted: true }), told(3, 'team', 'What iOS?')], 2))
    );
    const hub = new MessageHub();
    hub.use();
    const { messages } = launch(transport, hub);
    await messages.askForThreads();
    expect(unreadOf(hub.news)).toBe(1);
    expect(hub.news.threads[0]?.last.text).toBe('Which version?');
    expect(hub.news.messages.t1).toBeUndefined();

    await messages.askForMessages('t1');
    expect(hub.news.messages.t1?.map(({ id }) => id)).toEqual(['c1', 'm2']);
    expect(transport.requests.at(-1)!.body).toMatchObject({ threadId: 't1', after: 0 });
    expect(unreadOf(hub.news)).toBe(1);

    await messages.markSeen('t1');
    expect(unreadOf(hub.news)).toBe(0);
    expect(pathOf(transport.requests.at(-1)!.url)).toBe('/api/sdk/v1/threads/seen');
    expect(transport.requests.at(-1)!.body.seq).toBe(2);
    // Once is enough, and it never goes back.
    await messages.markSeen('t1');
    await messages.markSeen('t1', 1);
    expect(transport.requests).toHaveLength(3);

    await messages.askForMessages('t1');
    expect(transport.requests.at(-1)!.body.after).toBe(2);
    expect(hub.news.messages.t1?.map(({ text }) => text)).toEqual(['It crashes', 'What iOS?']);
    expect(unreadOf(hub.news)).toBe(1);
  });

  it('takes a deleted thread off the list', async () => {
    const transport = scripted(
      ok(list(thread('t1', 1, told(1, 'customer', 'Hi')))),
      { status: 410, json: '{"error":"gone"}' }
    );
    const { messages } = launch(transport);
    await messages.askForThreads();
    await expect(messages.askForMessages('t1')).rejects.toMatchObject({ code: 'notFound' });
    expect((await messages.news()).threads).toEqual([]);
  });

  it('tells later what was seen without a connection', async () => {
    const answer = ok(list(thread('t1', 2, told(2, 'team', 'Hello'), { unread: 1 })));
    const transport = scripted(answer, 'network-error', answer, 200);
    const { messages } = launch(transport);
    await messages.askForThreads();
    await messages.markSeen('t1');
    await messages.askForThreads();
    expect(pathOf(transport.requests.at(-1)!.url)).toBe('/api/sdk/v1/threads/seen');
    expect(unreadOf(await messages.news())).toBe(0);
  });

  it('says what went wrong', async () => {
    const { messages } = launch(scripted('network-error', ok('not json'), ok('{"ok":true}'), 403));
    for (let n = 0; n < 3; n++) await expect(messages.askForThreads()).rejects.toMatchObject({ code: 'noAnswer' });
    expect((await messages.news()).isKnown).toBe(false);
    // Off, and nothing to read.
    await messages.askForThreads();
    expect(statusOf(await messages.news()).isOn).toBe(false);
  });

  it('sends what waits once there is a connection again', async () => {
    const server = messageServer();
    server.isOffline = true;
    server.list = list();
    const client = launch(server);
    await client.messages.sendMessage('Hi');
    await expect(client.messages.askForThreads()).rejects.toThrow();
    server.isOffline = false;
    await client.messages.askForThreads();
    await until(() => outbox().length === 0);
    client.stop();
  });
});

describe('when to ask', () => {
  it('asks at the start only for an app that shows messages', async () => {
    const transport = scripted(ok('{"ok":true}'));
    const { messages } = launch(transport);
    await messages.sendMessage('Hi');
    transport.requests.length = 0;
    await messages.opened();
    expect(transport.requests).toEqual([]);
    await messages.startUsing();
    expect(transport.requests.map(({ url }) => pathOf(url))).toEqual(['/api/sdk/v1/threads']);
    // The launch and the first "active" are one.
    await messages.opened();
    expect(transport.requests).toHaveLength(1);
    clock.now += 3_600_000;
    await messages.opened();
    expect(transport.requests).toHaveLength(2);
    clock.now += 61 * DAY;
    await messages.opened();
    expect(transport.requests).toHaveLength(2);
  });

  it('causes no request for somebody who never wrote', async () => {
    const transport = mockFetch();
    const client = launch(transport);
    await client.messages.startUsing();
    await client.identify('u1');
    await client.messages.startUsing();
    expect(transport.requests.some(({ url }) => url.includes('threads'))).toBe(false);
  });

  it('does not ask when the app was started in the background', async () => {
    const transport = mockFetch();
    const client = launch(transport, undefined, { isForeground: () => false });
    await client.messages.markForWriting(await client.appUserId());
    await client.messages.startUsing();
    expect(transport.requests).toEqual([]);
  });

  it('asks when somebody comes back to the app', async () => {
    const server = messageServer();
    server.list = list(thread('t1', 2, told(2, 'team', 'Hello'), { unread: 1 }));
    const hub = new MessageHub();
    hub.use();
    const client = launch(server, hub);
    await client.messages.sendMessage('Hi');
    const counts: number[] = [];
    hub.listenToUnread((count) => counts.push(count));
    await client.appStateChanged('active');
    await until(() => counts.length === 2);
    expect(counts).toEqual([0, 1]);
  });
});

describe('the unread number', () => {
  const last = { id: 'm1', author: 'team', text: 'Hi', date: new Date(0), state: 'sent' } as const;
  const withUnread = (unread: number) => ({ ...NO_NEWS, threads: [{ id: 't1', unread, last }] });

  it('tells only when it changes', () => {
    const hub = new MessageHub();
    const counts: number[] = [];
    const stop = hub.listenToUnread((count) => counts.push(count));
    hub.tell(withUnread(2));
    hub.tell({ ...withUnread(2), replies: true });
    stop();
    hub.tell(withUnread(3));
    expect(counts).toEqual([0, 2]);
  });

  it('survives a listener that throws', () => {
    const hub = new MessageHub();
    const counts: number[] = [];
    hub.listenToUnread(() => {
      throw new Error('the app');
    });
    hub.listenToUnread((count) => counts.push(count));
    hub.tell(withUnread(1));
    expect(counts).toEqual([0, 1]);
  });
});

describe('feedback', () => {
  const input = { kind: 'bug', message: 'It crashes' } as const;

  it('can be answered', async () => {
    const transport = scripted(500, 500, 500, ok('{"ok":true,"id":"t1"}'));
    const client = launch(transport);
    expect(await client.sendFeedback(input)).toEqual({ status: 'queued' });
    const [key] = Object.values(ownersIn(keys))[0]!;
    expect(key).toHaveLength(43);
    for (const value of disk.values.values()) expect(value).not.toContain(key);
    // Somebody else is here when it arrives.
    await client.reset();
    await client.flush();
    const sent = transport.requests.filter(({ url }) => url.endsWith('/feedback'));
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map(({ headers }) => headers[KEY_HEADER]))).toEqual(new Set([key]));
    expect(new Set(sent.map(({ body }) => body.clientId)).size).toBe(1);
    expect(sent[0]!.body.clientId).toHaveLength(36);
  });

  const lost: [string, () => Partial<ClientSeams>][] = [
    ['without the native part', () => ({ attestModule: null })],
    ['with a native part from before', () => {
      const { messageKeys: _m, keepMessageKeys: _k, newMessageKey: _n, ...older } = keys.module;
      return { attestModule: older };
    }],
    ['when nothing is kept', () => {
      keys.keepsNothing = true;
      return {};
    }],
  ];
  it.each(lost)('arrives %s, and messages do not go out', async (_case, seams) => {
    const transport = mockFetch();
    const client = launch(transport, undefined, seams() as ClientSeams);
    expect((await client.sendFeedback(input)).status).toBe('sent');
    const [{ headers, body }] = transport.requests as [MockFetch['requests'][0]];
    expect(headers).not.toHaveProperty(KEY_HEADER);
    expect(body).not.toHaveProperty('clientId');
    expect((await client.messages.sendMessage('Hi')).status).toBe('rejected');
    expect(transport.requests).toHaveLength(1);
  });

  it('says that messages are off in a build without the native part', async () => {
    const { messages } = launch(mockFetch(), undefined, { attestModule: null } as unknown as ClientSeams);
    expect(statusOf(await messages.news()).isOn).toBe(false);
    await expect(messages.askForThreads()).rejects.toMatchObject({ code: 'notRunning' });
  });
});

it('takes nothing any more after the SDK was left', async () => {
  const hub = new MessageHub();
  hub.use();
  const client = launch(scripted('network-error'), hub);
  await client.messages.sendMessage('Hi');
  client.leave();
  expect(statusOf(hub.news)).toMatchObject({ isOn: false, threads: [] });
  expect((await client.messages.sendMessage('Hi')).status).toBe('rejected');
});
