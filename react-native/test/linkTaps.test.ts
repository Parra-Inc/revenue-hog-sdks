import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HogClient } from '../src/client';
import { shortLink } from '../src/links';
import { newOpeningProcess } from '../src/openings';
import { LINK_TAP_PATH, MAX_QUEUED, PersistentQueue } from '../src/queue';
import { newSessionProcess } from '../src/sessions';
import { memoryStorage } from '../src/storage';
import type { FetchLike, RevenueHogConfig } from '../src/types';
import { newCaptureModule } from './captureModule';
import { makeClient, type Recorded, type ScriptedResponse } from './helpers';
import { installModules } from './modules';
import { fakeLinking } from './openers';

const NOON = Date.UTC(2026, 11, 25, 12, 0, 0);
const DAY = 86_400;
const DOMAINS_PATH = '/api/sdk/v1/links';

let uninstall = () => {};
beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
});
afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.useRealTimers();
});

/** Knows the app's link domains and takes taps, or is out of reach. */
function linkServer() {
  const requests: Recorded[] = [];
  const server = {
    domains: ['go.example.com'],
    isReachable: true,
    requests,
    script: [] as ScriptedResponse[],
    /** Answers to the question for the domains wait for this. */
    hold: undefined as Promise<void> | undefined,
    questions: () => requests.filter(({ url }) => url.includes(`${DOMAINS_PATH}?`)),
    taps: () => requests.filter(({ url }) => url.endsWith(LINK_TAP_PATH)).map(({ body }) => body),
    fetch: (async (url, init) => {
      if (requests.length > 1000) throw new Error('requests without an end');
      const isQuestion = url.includes(`${DOMAINS_PATH}?`);
      requests.push({
        url,
        method: init.method,
        headers: init.headers,
        body: (init.body ? JSON.parse(init.body) : {}) as Record<string, unknown>,
      });
      if (!server.isReachable) throw new TypeError('Network request failed');
      const domains = server.domains;
      if (isQuestion) await server.hold;
      return { status: 200, text: async () => (isQuestion ? JSON.stringify({ domains }) : '{"ok":true}') };
    }) as FetchLike,
  };
  return server;
}

/** A phone with the app on it, which links open. */
function phone(os: 'ios' | 'android' = 'ios') {
  const server = linkServer();
  const linking = fakeLinking();
  const native = newCaptureModule();
  const storage = memoryStorage();
  uninstall();
  uninstall = installModules({
    'react-native': {
      Platform: { OS: os },
      Linking: linking.module,
      NativeModules: { LinkingManager: {} },
      DeviceEventEmitter: native.events,
    },
  });
  let client: HogClient | undefined;
  const app = {
    server,
    native,
    storage,
    get client() {
      return client!;
    },
    wait: (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000),
    /** The app starts and comes to the front. */
    async launch(more: Partial<RevenueHogConfig> = {}) {
      client?.stop();
      client = makeClient(server, { storeEnvironment: 'Production', ...more }, storage, undefined, {
        device: { platform: os, bundleId: 'com.example.app', deviceModel: 'iPhone15,2' },
        attestModule: native.module,
        sessionProcess: newSessionProcess(),
        openingProcess: newOpeningProcess(),
      }).client;
      void client.startCapture();
      app.say('active');
      await app.wait(1);
    },
    say: (state: string) => void client!.appStateChanged(state),
    /** Somebody is elsewhere, and a link brings the app back. */
    async follow(address: string) {
      app.say('inactive');
      app.say('background');
      await app.wait(60);
      if (os === 'android') {
        const id = `7 ${address}`;
        native.see('rh_opened_from_link', { cold: false, kind: 'web' }, Date.now(), { id });
      } else linking.open(address);
      app.say('active');
      await app.wait(2);
    },
    waiting: async () => ((await new PersistentQueue(storage).load()) ?? []).map(({ path }) => path),
    /** Whether anything that was sent contains `word`. */
    sent: (word: string) =>
      server.requests.some(({ url, body }) => url.includes(word) || JSON.stringify(body).includes(word)),
  };
  return app;
}

describe('a tap on an own short link', () => {
  it('reaches the server without the user', async () => {
    const app = phone();
    await app.launch();
    await app.client.identify('user_42');
    await app.follow('https://GO.example.com/spring?rh_cid=01JFZ0000000000000000000AB&utm_source=mail');
    await app.client.flush();

    const taps = app.server.taps();
    expect(taps).toEqual([
      {
        bundleId: 'com.example.app',
        platform: 'ios',
        host: 'go.example.com',
        key: 'spring',
        id: expect.stringMatching(/^[a-z0-9-]{36}$/),
        openedAt: new Date(NOON + 61_000).toISOString(),
        clickId: '01JFZ0000000000000000000AB',
        environment: 'Production',
        deviceModel: 'iPhone15,2',
      },
    ]);
    expect(app.server.questions().map(({ url, method }) => [method, url])).toEqual([
      ['GET', `https://example.test${DOMAINS_PATH}?bundleId=com.example.app&platform=ios`],
    ]);
    // The event is what it was before.
    const events = app.server.requests
      .filter(({ url }) => url.endsWith('/events'))
      .flatMap(({ body }) => body.events as { name: string; properties?: object }[])
      .filter(({ name }) => name === 'rh_opened_from_link');
    expect(events.map(({ properties }) => properties)).toEqual([
      { cold: false, kind: 'web', host: 'go.example.com', source: 'mail' },
    ]);
  });

  it('counts when it started the app, and once after a reload', async () => {
    const app = phone();
    app.native.isReload = false;
    const linking = fakeLinking('https://go.example.com/spring');
    uninstall();
    uninstall = installModules({
      'react-native': {
        Platform: { OS: 'ios' },
        Linking: linking.module,
        NativeModules: { LinkingManager: {} },
        DeviceEventEmitter: app.native.events,
      },
    });
    await app.launch();
    await app.wait(1);
    app.native.isReload = true;
    await app.launch();
    await app.wait(1);
    expect(app.server.taps().map(({ key }) => key)).toEqual(['spring']);
  });

  it('counts on Android, where the native module sees it', async () => {
    const app = phone('android');
    await app.launch();
    await app.follow('https://go.example.com/spring');
    expect(app.server.taps().map(({ platform, key }) => [platform, key])).toEqual([['android', 'spring']]);
    expect(app.server.questions()[0].url).toContain('platform=android');
  });

  it('says nothing about any other link', async () => {
    const app = phone();
    await app.launch();
    for (const address of [
      'https://www.example.com/invite',
      'https://example.com/spring',
      'https://go.example.com/a/secret',
      'myapp://go.example.com/scheme',
    ]) {
      await app.follow(address);
    }
    app.native.isBrowser = true;
    await app.follow('https://go.example.com/visited');
    await app.client.flush();
    expect(app.server.taps()).toEqual([]);
    for (const word of ['invite', 'spring', 'secret', 'scheme', 'visited']) {
      expect([word, app.sent(word)]).toEqual([word, false]);
    }
  });

  it('holds nothing up while the server thinks about the domains', async () => {
    const app = phone();
    await app.launch();
    let answer = () => {};
    app.server.hold = new Promise((resolve) => (answer = resolve));
    await app.follow('https://go.example.com/spring');
    expect(app.server.questions()).toHaveLength(1);
    await app.client.identify('user_42');
    expect(app.server.requests.at(-1)?.url).toContain('/identify');
    expect(app.server.taps()).toEqual([]);
    answer();
    await app.wait(1);
    expect(app.server.taps()).toHaveLength(1);
  });
});

describe('the list of domains', () => {
  it('is asked for once a day and only for what can be a short link', async () => {
    const app = phone();
    await app.launch();
    await app.follow('https://www.example.com/recipes/42');
    await app.follow('myapp://spring');
    expect(app.server.questions()).toHaveLength(0);
    await app.follow('https://www.example.com/spring');
    expect(app.server.questions()).toHaveLength(1);
    app.server.domains = ['go.example.com', 'www.example.com'];
    await app.launch();
    await app.wait(DAY - 120);
    await app.follow('https://www.example.com/spring');
    expect(app.server.questions()).toHaveLength(1);
    expect(app.server.taps()).toEqual([]);
    await app.follow('https://www.example.com/spring');
    expect(app.server.questions()).toHaveLength(2);
    expect(app.server.taps()).toHaveLength(1);
  });

  it('is the last one when the server does not answer', async () => {
    const app = phone();
    await app.launch();
    app.server.isReachable = false;
    await app.follow('https://go.example.com/first');
    expect(await app.waiting()).not.toContain(LINK_TAP_PATH);
    app.server.isReachable = true;
    await app.follow('https://go.example.com/second');
    app.server.isReachable = false;
    await app.wait(2 * DAY);
    await app.follow('https://go.example.com/third');
    app.server.isReachable = true;
    await app.client.flush();
    const keys = app.server.taps().map(({ key }) => key);
    expect(keys.at(-1)).toBe('third');
    expect(keys).not.toContain('first');
  });

  it('is asked for every time when it cannot be stored, and the tap counts', async () => {
    const app = phone();
    const { setItem } = app.storage;
    app.storage.setItem = async (key, value) => {
      if (key === 'rh_link_domains') throw new Error('full');
      return setItem(key, value);
    };
    await app.launch();
    await app.follow('https://go.example.com/spring');
    await app.follow('https://go.example.com/spring');
    expect(app.server.questions()).toHaveLength(2);
    expect(app.server.taps()).toHaveLength(2);
  });

  it('that is damaged counts for nothing', async () => {
    const app = phone();
    app.server.isReachable = false;
    for (const damaged of ['"x"', '{"at":"now","domains":"go.example.com"}', '[]', '{', 'null']) {
      await app.storage.setItem('rh_link_domains', damaged);
      await app.launch();
      await app.follow('https://go.example.com/spring');
    }
    app.server.isReachable = true;
    await app.client.flush();
    expect(app.server.taps()).toEqual([]);
  });
});

describe('offline and switched off', () => {
  it('waits for the network and keeps its ID', async () => {
    const app = phone();
    await app.launch();
    await app.follow('https://go.example.com/spring');
    app.server.isReachable = false;
    await app.follow('https://go.example.com/summer');
    const { id, openedAt } = app.server.taps().at(-1)!;
    expect(await app.waiting()).toContain(LINK_TAP_PATH);
    app.server.isReachable = true;
    await app.wait(3600);
    await app.launch();
    await app.client.flush();
    expect(app.server.taps().at(-1)).toMatchObject({ key: 'summer', id, openedAt });
    expect(await app.waiting()).toEqual([]);
  });

  it('forgets what waits, and asks and sends nothing', async () => {
    const app = phone();
    await app.launch();
    await app.follow('https://go.example.com/spring');
    app.server.isReachable = false;
    await app.follow('https://go.example.com/summer');
    await app.client.attributePurchase({ originalTransactionId: '1000' });
    await app.client.setAutomaticEventsEnabled(false);
    expect(await app.waiting()).toEqual(['/api/sdk/v1/attribute']);
    app.server.isReachable = true;
    const before = [app.server.questions().length, app.server.taps().length];
    await app.wait(2 * DAY);
    await app.follow('https://go.example.com/autumn');
    expect([app.server.questions().length, app.server.taps().length]).toEqual(before);
    expect(app.sent('autumn')).toBe(false);
  });

  it('sends nothing when somebody says no while the server thinks about the domains', async () => {
    const app = phone();
    await app.launch();
    let answer = () => {};
    app.server.hold = new Promise((resolve) => (answer = resolve));
    await app.follow('https://go.example.com/spring');
    await app.client.setAutomaticEventsEnabled(false);
    await app.client.setAutomaticEventsEnabled(true);
    answer();
    await app.wait(1);
    await app.client.flush();
    expect(app.server.taps()).toEqual([]);
  });

  it('forgets the taps of a version of the app that had links on', async () => {
    const app = phone();
    await app.launch();
    await app.follow('https://go.example.com/spring');
    app.server.isReachable = false;
    await app.follow('https://go.example.com/summer');
    const before = app.server.taps().length;
    app.server.isReachable = true;
    await app.launch({ automaticEvents: ['sharing'] });
    await app.follow('https://go.example.com/autumn');
    await app.client.flush();
    expect(app.server.taps()).toHaveLength(before);
    expect(await app.waiting()).toEqual([]);
  });

  it('gives way in a full queue', async () => {
    const queue = new PersistentQueue(memoryStorage());
    const tap = { path: LINK_TAP_PATH, body: '{}' };
    await queue.append(tap);
    for (let i = 0; i < MAX_QUEUED; i++) await queue.append({ path: '/api/sdk/v1/attribute', body: String(i) });
    const left = (await queue.load())!;
    expect(left).toHaveLength(MAX_QUEUED);
    expect(left[0].body).toBe('0');
    expect(await queue.append(tap)).toBe(false);
    expect(await queue.load()).toEqual(left);
  });
});

describe('what looks like a short link', () => {
  it('is a domain with one part behind it', () => {
    expect(shortLink('https://GO.example.com:443/Spring_24-a?utm_source=x#top')).toEqual({
      host: 'go.example.com',
      key: 'Spring_24-a',
    });
    for (const address of [
      'https://go.example.com',
      'https://go.example.com/',
      'https://go.example.com/a/b',
      'https://go.example.com/a/',
      'https://go.example.com//a',
      'https://go.example.com/a%20b',
      'https://go.example.com/a.html',
      'https://go.example.com/é',
      'https://go.example.com?/spring',
      `https://go.example.com/${'a'.repeat(65)}`,
      'https:/go.example.com/spring',
      'myapp://go.example.com/spring',
      'https://go.example.com/spring?code=1&state=2',
      'not an address',
    ]) {
      expect([address, shortLink(address)]).toEqual([address, undefined]);
    }
  });

  it('names the click only when it looks like one', () => {
    const click = (address: string) => shortLink(address)?.clickId;
    expect(click('https://go.example.com/a?b=1&rh_cid=01JFZ0000000000000000000AB#c')).toBe('01JFZ0000000000000000000AB');
    for (const address of [
      'https://go.example.com/a',
      'https://go.example.com/a?rh_cid=secret',
      'https://go.example.com/a#rh_cid=01JFZ0000000000000000000AB',
      'https://go.example.com/a?my_rh_cid=01JFZ0000000000000000000AB',
    ]) {
      expect([address, click(address)]).toEqual([address, undefined]);
    }
  });
});
