import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomaticEvent } from '../src/automaticEvents';
import type { HogClient } from '../src/client';
import { newOpeningProcess } from '../src/openings';
import { newSessionProcess } from '../src/sessions';
import { memoryStorage } from '../src/storage';
import type { RevenueHogConfig, StorageAdapter } from '../src/types';
import { captureModule, newCaptureModule } from './captureModule';
import { makeClient, mockFetch } from './helpers';
import { installModules } from './modules';
import { expoWithNotifications, fakeLinking, fakeNotifications, tap } from './openers';

const NOON = Date.UTC(2026, 11, 24, 12, 0, 0);
const NOTIFICATION = 'rh_notification_opened';
const LINK = 'rh_opened_from_link';

let uninstall = () => {};
beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
});
afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.useRealTimers();
  delete (globalThis as { expo?: unknown }).expo;
});

interface Options {
  os?: 'ios' | 'android';
  storage?: StorageAdapter;
  config?: Partial<RevenueHogConfig>;
  native?: ReturnType<typeof captureModule>;
  older?: boolean;
}

/** A phone with the app on it. What the app has stored stays, whatever happens to its JavaScript. */
function phone({ os = 'ios', storage = memoryStorage(), config, native, older }: Options = {}) {
  const linking = fakeLinking();
  const notifications = fakeNotifications({ older });
  const transport = mockFetch();
  const loaded: string[] = [];
  uninstall();
  uninstall = installModules({
    'react-native': {
      Platform: { OS: os },
      Linking: linking.module,
      NativeModules: { LinkingManager: {} },
      DeviceEventEmitter: native?.events,
    },
    get 'expo-notifications'() {
      loaded.push('expo-notifications');
      return notifications.module;
    },
  });
  (globalThis as { expo?: unknown }).expo = expoWithNotifications;
  let process = { sessionProcess: newSessionProcess(), openingProcess: newOpeningProcess() };
  let client: HogClient | undefined;

  const app = {
    linking,
    notifications,
    storage,
    /** What was loaded besides React Native. */
    loaded,
    get client() {
      return client!;
    },
    /** `configure()`. */
    configure(more: Partial<RevenueHogConfig> = {}) {
      client?.stop();
      client = makeClient(transport, { ...config, ...more }, storage, undefined, {
        device: { platform: os, bundleId: 'com.example.app' },
        attestModule: native?.module ?? null,
        ...process,
      }).client;
      void client.startCapture();
    },
    /** JavaScript begins from nothing, as at the start of the process and after a reload. */
    load(more: Partial<RevenueHogConfig> = {}) {
      client?.stop();
      client = undefined;
      process = { sessionProcess: newSessionProcess(), openingProcess: newOpeningProcess() };
      app.configure(more);
    },
    /** The app starts and comes to the front. Resolves after the second look. */
    async launch(more: Partial<RevenueHogConfig> = {}) {
      app.load(more);
      app.say('active');
      await app.wait(1);
    },
    say: (state: string) => void client!.appStateChanged(state),
    wait: (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000),
    async leave(seconds = 60) {
      app.say('inactive');
      app.say('background');
      await app.wait(seconds);
    },
    /** Something brings the app back, as `because`. */
    async comeBack(because: () => void = () => {}) {
      because();
      app.say('active');
      await app.wait(1);
    },
    /** The name of every event that was sent. */
    sent: () =>
      transport.requests
        .filter(({ url }) => url.endsWith('/events'))
        .flatMap(({ body }) => (body.events as { name: string }[]).map(({ name }) => name)),
    /** Every notification and link that was counted, oldest first. */
    async opens() {
      await app.client.flush(); // after everything before it
      return transport.requests
        .filter(({ url }) => url.endsWith('/events'))
        .flatMap(({ body }) => body.events as { name: string; properties?: object }[])
        .filter(({ name }) => name === NOTIFICATION || name === LINK)
        .map(({ name, properties }) => [name, properties]);
    },
  };
  return app;
}

describe('a notification', () => {
  it('that started the app counts once, although the library keeps it', async () => {
    const app = phone();
    app.notifications.last = tap();
    await app.launch();
    await app.leave();
    await app.comeBack();
    expect(await app.opens()).toEqual([[NOTIFICATION, { cold: true, button: false, remote: true }]]);
    expect(app.notifications.asked).toBeGreaterThanOrEqual(4);
  });

  it('that the library hears of a moment later is found by the second look', async () => {
    const app = phone();
    app.load();
    app.say('active');
    await app.wait(0.5);
    app.notifications.last = tap();
    expect(await app.opens()).toEqual([]);
    await app.wait(0.5);
    expect(await app.opens()).toEqual([[NOTIFICATION, { cold: true, button: false, remote: true }]]);
  });

  it('that brought the app back is not cold', async () => {
    const app = phone();
    await app.launch();
    await app.leave();
    await app.comeBack(() => (app.notifications.last = tap({ trigger: null })));
    expect(await app.opens()).toEqual([[NOTIFICATION, { cold: false, button: false, remote: false }]]);
  });

  it('that was tapped while the app was open is found when the app is left', async () => {
    const app = phone();
    await app.launch();
    await app.wait(60);
    app.notifications.last = tap();
    await app.leave();
    expect(await app.opens()).toEqual([[NOTIFICATION, { cold: false, button: false, remote: true }]]);
  });

  it('is read from older versions of the library as well', async () => {
    const app = phone({ older: true });
    app.notifications.last = tap();
    await app.launch();
    expect(await app.opens()).toHaveLength(1);
  });

  it('counts again when it is another one, or another time of a repeated one', async () => {
    const app = phone();
    app.notifications.last = tap({ id: 'daily', date: 1 });
    await app.launch();
    await app.leave();
    await app.comeBack(() => (app.notifications.last = tap({ id: 'daily', date: 2 })));
    await app.leave();
    await app.comeBack(() => (app.notifications.last = tap({ id: 'other', date: 2 })));
    expect(await app.opens()).toHaveLength(3);
  });

  it.each([
    ['push', { type: 'push', remoteMessage: {} }, { remote: true }],
    ['shown by the app right away', null, { remote: false }],
    ['scheduled', { type: 'timeInterval', seconds: 5 }, { remote: false }],
    ['of a kind the library does not know', { type: 'unknown' }, {}],
    ['without a word about it', undefined, {}],
    ['without a type', { channelId: 'x' }, {}],
  ])('%s', async (_what, trigger, remote) => {
    const app = phone();
    const last = tap();
    last.notification.request.trigger = trigger as never;
    app.notifications.last = last;
    await app.launch();
    expect(await app.opens()).toEqual([[NOTIFICATION, { cold: true, button: false, ...remote }]]);
  });

  describe('is not counted again', () => {
    it('after JavaScript was reloaded, also right after the start', async () => {
      const app = phone();
      app.notifications.last = tap();
      app.load();
      app.say('active');
      await app.wait(0.2);
      await app.launch();
      await app.launch();
      expect(await app.opens()).toHaveLength(1);
    });

    it('when the next process still finds it', async () => {
      const app = phone({ os: 'android' });
      app.notifications.last = tap();
      await app.launch();
      await app.leave(86_400);
      await app.launch();
      expect(await app.opens()).toHaveLength(1);
    });

    it('by a second configure(), and one right after the first loses nothing', async () => {
      const app = phone();
      app.notifications.last = tap();
      app.load();
      app.say('active');
      app.configure();
      app.say('active');
      await app.wait(1);
      expect(await app.opens()).toHaveLength(1);
      app.configure();
      app.say('active');
      await app.wait(1);
      expect(await app.opens()).toHaveLength(1);
    });

    it('at every launch when nothing can be stored', async () => {
      const storage = memoryStorage();
      const app = phone({
        storage: {
          ...storage,
          setItem: async (key, value) => {
            if (key === 'rh_auto_events') throw new Error('full');
            await storage.setItem(key, value);
          },
        },
      });
      app.notifications.last = tap();
      await app.launch();
      await app.launch();
      expect(await app.opens()).toEqual([]);
    });
  });

  describe('with buttons', () => {
    it('counts for one that opens the app', async () => {
      const app = phone();
      app.notifications.buttons = { reply: true, later: false };
      app.notifications.last = tap({ button: 'reply' });
      await app.launch();
      expect(await app.opens()).toEqual([[NOTIFICATION, { cold: true, button: true, remote: true }]]);
    });

    it('does not count for one that works in the background, when the app is opened hours later', async () => {
      const app = phone();
      app.notifications.buttons = { reply: true, later: false };
      app.notifications.last = tap({ button: 'later' });
      app.load(); // in the background, because of the button
      await app.wait(7200);
      await app.comeBack();
      await app.leave();
      await app.launch();
      expect(await app.opens()).toEqual([]);
    });

    it('does not count when nobody can tell', async () => {
      const app = phone();
      app.notifications.last = tap({ button: 'gone' });
      await app.launch();
      // Swiped away, which some apps ask iOS to be told of.
      app.notifications.last = tap({ id: 'two', button: 'com.apple.UNNotificationDismissActionIdentifier' });
      await app.launch();
      app.notifications.module.getNotificationCategoriesAsync = async () => [
        { actions: [{ identifier: 'both', options: { opensAppToForeground: true } }] },
        { actions: [{ identifier: 'both', options: { opensAppToForeground: false } }] },
        { actions: [{ identifier: 'silent' }] },
      ];
      for (const button of ['both', 'silent']) {
        app.notifications.last = tap({ id: button, button });
        await app.launch();
      }
      app.notifications.module.getNotificationCategoriesAsync = async () => {
        throw new Error('native');
      };
      app.notifications.last = tap({ id: 'three', button: 'both' });
      await app.launch();
      app.notifications.module.getNotificationCategoriesAsync = undefined;
      app.notifications.last = tap({ id: 'four', button: 'both' });
      await app.launch();
      expect(await app.opens()).toEqual([]);
    });
  });

  it('is none when it has no ID: some versions make one out of any start that brings data along', async () => {
    const app = phone({ os: 'android' });
    for (const last of [
      tap({ id: '' }),
      tap({ id: null as never }),
      { actionIdentifier: 'x', notification: {} },
      { notification: tap().notification },
      {},
      'text',
    ]) {
      app.notifications.last = last;
      await app.launch();
    }
    expect(await app.opens()).toEqual([]);
  });

  describe('is not looked for', () => {
    it('in an app without the library', async () => {
      const app = phone();
      uninstall();
      uninstall = installModules({ 'expo-notifications': new Error('Cannot find module') });
      await app.launch();
      expect(await app.opens()).toEqual([]);
    });

    it.each([
      ['in Expo Go', { modules: { ExpoGo: {}, ExpoNotificationsEmitter: {} } }],
      ['in a build without its native code', { modules: {} }],
      ['without Expo', undefined],
    ])('%s, where loading it can be a fatal error', async (_where, expo) => {
      const app = phone();
      app.notifications.last = tap();
      (globalThis as { expo?: unknown }).expo = expo;
      await app.launch();
      expect(app.loaded).toEqual([]);
      expect(await app.opens()).toEqual([]);
    });

    it('but it is in builds with Expo 51 and 52, which name it elsewhere', async () => {
      const app = phone({ older: true });
      app.notifications.last = tap();
      (globalThis as { expo?: unknown }).expo = {
        modules: { NativeModulesProxy: { exportedMethods: { ExpoNotificationsEmitter: [] } } },
      };
      await app.launch();
      expect(await app.opens()).toHaveLength(1);
    });

    it('without the group', async () => {
      const app = phone({ config: { automaticEvents: ['links', 'sessions'] } });
      app.notifications.last = tap();
      await app.launch();
      await app.leave();
      expect(app.loaded).toEqual([]);
    });
  });

  describe('from a library that never answers', () => {
    const never = () => new Promise(() => {});

    it('holds up neither a link nor what the app sends', async () => {
      const app = phone({ older: true });
      app.notifications.module.getLastNotificationResponseAsync = never;
      app.linking.start = 'myapp://a';
      await app.launch();
      // Off and on, so that this looks for a tap as well.
      void app.client.setAutomaticEventsEnabled(false);
      void app.client.setAutomaticEventsEnabled(true);
      void app.client.track('mine');
      await app.leave();
      await app.comeBack(() => app.linking.open('myapp://b'));
      await app.wait(10);
      expect(app.sent()).toContain('mine');
      expect(await app.opens()).toEqual([[LINK, { cold: false, kind: 'app' }]]);
    });

    it('does not count when it says nothing about the button', async () => {
      const app = phone();
      app.notifications.module.getNotificationCategoriesAsync = never;
      app.notifications.last = tap({ button: 'open' });
      await app.launch();
      void app.client.track('mine');
      await app.wait(10);
      await app.leave();
      expect(app.sent()).toContain('mine');
      expect(await app.opens()).toEqual([]);
    });
  });

  it('a library that fails is left alone', async () => {
    const app = phone();
    app.notifications.module.getLastNotificationResponse = () => {
      throw new Error('UnavailabilityError');
    };
    await app.launch();
    app.notifications.module.getLastNotificationResponse = undefined;
    app.notifications.module.getLastNotificationResponseAsync = () => Promise.reject(new Error('native'));
    await app.launch();
    app.notifications.module.getLastNotificationResponseAsync = undefined;
    await app.launch();
    expect(await app.opens()).toEqual([]);
  });
});

describe('notificationOpened(), for apps with another library', () => {
  it('records it, with what the app knows', async () => {
    const app = phone();
    app.load();
    void app.client.notificationOpened({ remote: true }); // before the app is in front
    app.say('active');
    await app.wait(60);
    await app.leave();
    await app.comeBack(() => void app.client.notificationOpened());
    await app.wait(60);
    void app.client.notificationOpened({ remote: 'yes' as never, button: 1 as never });
    await app.wait(60);
    void app.client.notificationOpened({ remote: false, button: true });
    await app.wait(1);
    expect(await app.opens()).toEqual([
      [NOTIFICATION, { cold: true, remote: true }],
      [NOTIFICATION, { cold: false }],
      [NOTIFICATION, { cold: false }],
      [NOTIFICATION, { cold: false, button: true, remote: false }],
    ]);
  });

  it('does nothing for a tap the SDK reads by itself, whoever is first', async () => {
    const app = phone();
    app.notifications.last = tap();
    app.load();
    void app.client.notificationOpened({ remote: false });
    app.say('active');
    await app.wait(1);
    const once = [[NOTIFICATION, { cold: true, button: false, remote: true }]];
    expect(await app.opens()).toEqual(once);
    await app.leave();
    await app.comeBack(() => (app.notifications.last = tap({ id: 'two' })));
    await app.client.notificationOpened();
    expect(await app.opens()).toHaveLength(2);
  });

  it('nor when the library hears of it only after the app has said so', async () => {
    const app = phone();
    app.load();
    app.say('active');
    await app.client.notificationOpened();
    app.notifications.last = tap();
    await app.wait(20);
    await app.leave();
    expect(await app.opens()).toEqual([[NOTIFICATION, { cold: true }]]);
    await app.launch();
    expect(await app.opens()).toHaveLength(1);
  });

  it('nor when the app says it again after a reload', async () => {
    const app = phone();
    app.notifications.last = tap();
    await app.launch();
    await app.client.notificationOpened();
    await app.wait(60);
    await app.launch();
    await app.client.notificationOpened();
    expect(await app.opens()).toHaveLength(1);
  });

  it('counts two that really were', async () => {
    const app = phone();
    app.notifications.last = tap();
    await app.launch();
    await app.client.notificationOpened();
    await app.wait(10);
    await app.client.notificationOpened();
    await app.wait(3); // reported twice by the app
    await app.client.notificationOpened();
    expect(await app.opens()).toHaveLength(2);
  });

  it('records nothing while it is off', async () => {
    const app = phone({ config: { automaticEvents: ['links'] } });
    await app.launch();
    await app.client.notificationOpened();
    expect(await app.opens()).toEqual([]);
  });
});

describe('a link', () => {
  it('that started the app counts once', async () => {
    const app = phone();
    app.linking.start = 'https://example.com/a?utm_source=mail&utm_campaign=spring';
    await app.launch();
    await app.leave();
    await app.comeBack();
    app.configure();
    await app.comeBack();
    expect(await app.opens()).toEqual([
      [LINK, { cold: true, kind: 'web', source: 'mail', campaign: 'spring', host: 'example.com' }],
    ]);
    expect(app.linking.asked).toBe(1);
  });

  it('that arrives while the app is away counts every time, and brings it back', async () => {
    const app = phone();
    await app.launch();
    for (let i = 0; i < 2; i++) {
      await app.leave();
      await app.comeBack(() => app.linking.open('myapp://daily'));
    }
    const back = [LINK, { cold: false, kind: 'app' }];
    expect(await app.opens()).toEqual([back, back]);
  });

  it('is told without its domain on Android, where JavaScript cannot know whose it is', async () => {
    const app = phone({ os: 'android' });
    app.linking.start = 'https://example.com/a?utm_source=mail';
    await app.launch();
    await app.leave();
    await app.comeBack(() => app.linking.open('https://news.example.org/'));
    expect(await app.opens()).toEqual([
      [LINK, { cold: true, kind: 'web', source: 'mail' }],
      [LINK, { cold: false, kind: 'web' }],
    ]);
  });

  it('is cold when it opens an app that was started in the background', async () => {
    const app = phone();
    app.load();
    await app.wait(600);
    await app.comeBack(() => app.linking.open('myapp://a'));
    expect(await app.opens()).toEqual([[LINK, { cold: true, kind: 'app' }]]);
  });

  it('counts for somebody who is back at once', async () => {
    const app = phone();
    await app.launch();
    await app.wait(60);
    app.say('background');
    await app.wait(0.2);
    await app.comeBack(() => app.linking.open('myapp://a'));
    expect(await app.opens()).toEqual([[LINK, { cold: false, kind: 'app' }]]);
  });

  it('counts on Android as well, where the module of 0.11.0 says it when the app is off the screen', async () => {
    const native = captureModule();
    const app = phone({ os: 'android', native });
    await app.launch();
    await app.wait(60);
    // The pause comes first, and does not count while the module is heard.
    app.say('background');
    await app.wait(1);
    native.moved('background');
    await app.wait(0.9);
    native.moved('active');
    await app.comeBack(() => app.linking.open('myapp://a'));
    expect(await app.opens()).toEqual([[LINK, { cold: false, kind: 'app' }]]);
  });

  it('counts when JavaScript was busy, and hears late that the app is back', async () => {
    const native = captureModule();
    const app = phone({ os: 'android', native });
    await app.launch();
    await app.wait(60);
    native.moved('background');
    await app.wait(60);
    const at = Date.now();
    await app.wait(3);
    native.moved('active', at);
    await app.comeBack(() => app.linking.open('myapp://a'));
    expect(await app.opens()).toEqual([[LINK, { cold: false, kind: 'app' }]]);
  });

  it('counts when it arrives up to 2 seconds after the app came to the front', async () => {
    const app = phone();
    await app.launch();
    await app.leave();
    app.say('active');
    await app.wait(2);
    app.linking.open('myapp://a');
    await app.wait(1);
    expect(await app.opens()).toEqual([[LINK, { cold: false, kind: 'app' }]]);
  });

  describe('does not count', () => {
    it('while the app is in use: the app opens those itself', async () => {
      const app = phone();
      await app.launch();
      await app.wait(1.1);
      app.linking.open('myapp://a');
      app.say('inactive');
      app.linking.open('myapp://b');
      app.say('active');
      await app.wait(1);
      expect(await app.opens()).toEqual([]);
    });

    it('when Android pauses the app for an instant because of it', async () => {
      const app = phone({ os: 'android' });
      await app.launch();
      await app.wait(60);
      app.say('background');
      app.linking.open('myapp://a');
      app.say('active');
      await app.wait(1);
      expect(await app.opens()).toEqual([]);
    });

    it.each([
      ['the way back from a sign-in', 'myapp://auth?code=1&state=2'],
      ['a file', 'file:///private/var/mobile/Inbox/a.pdf'],
      ['the address of a development server', 'exp://192.168.1.5:8081/--/paywall'],
      ['a development build', 'myapp://expo-development-client/?url=http%3A%2F%2F192.168.1.5%3A8081'],
    ])('as %s', async (_what, address) => {
      const app = phone();
      app.linking.start = address;
      await app.launch();
      await app.leave();
      await app.comeBack(() => app.linking.open(address));
      expect(await app.opens()).toEqual([]);
    });

    it('what is no address at all', async () => {
      const app = phone();
      await app.launch();
      await app.leave();
      await app.comeBack(() => {
        for (const odd of [undefined, null, 7, {}, '']) app.linking.open(odd);
        app.linking.listeners.forEach((listener) => listener(undefined as never));
      });
      expect(await app.opens()).toEqual([]);
    });

    it('twice within 5 seconds: iOS can tell of the first link in both ways', async () => {
      const app = phone();
      app.linking.start = 'myapp://a';
      app.load();
      app.linking.open('myapp://a');
      app.say('active');
      await app.wait(1);
      expect(await app.opens()).toEqual([[LINK, { cold: true, kind: 'app' }]]);
    });
  });

  describe('of a notification belongs to the notification', () => {
    const notification = [NOTIFICATION, { cold: true, button: false, remote: true }];

    it('when both started the app, also after a reload at any moment', async () => {
      for (const seconds of [0.1, 1, 60]) {
        const app = phone({ os: 'android' });
        app.notifications.last = tap();
        app.linking.start = 'https://example.com/sale';
        app.load();
        app.say('active');
        await app.wait(seconds);
        await app.launch();
        expect(await app.opens()).toEqual([notification]);
      }
    });

    it('when the library hears of the tap after the link', async () => {
      const app = phone();
      app.linking.start = 'myapp://sale';
      app.load();
      app.say('active');
      await app.wait(0.5);
      app.notifications.last = tap();
      await app.wait(0.5);
      expect(await app.opens()).toEqual([notification]);
    });

    it('when the app goes there after the tap', async () => {
      const app = phone();
      app.notifications.last = tap();
      app.load();
      app.say('active');
      await app.wait(0.5);
      app.linking.open('myapp://sale');
      await app.wait(2);
      expect(await app.opens()).toEqual([notification]);
    });

    it('when only the app says so, also while notifications are not recorded', async () => {
      const app = phone({ config: { automaticEvents: ['links'] } });
      await app.launch();
      await app.leave();
      await app.comeBack(() => {
        app.linking.open('myapp://sale');
        void app.client.notificationOpened();
      });
      expect(await app.opens()).toEqual([]);
    });

    it('but an old tap that the library still has explains no new link', async () => {
      const app = phone();
      app.notifications.last = tap();
      await app.launch();
      await app.leave();
      await app.comeBack(() => app.linking.open('myapp://a'));
      app.linking.start = 'myapp://b';
      await app.launch();
      expect(await app.opens()).toEqual([
        notification,
        [LINK, { cold: false, kind: 'app' }],
        [LINK, { cold: true, kind: 'app' }],
      ]);
    });
  });

  describe('that started the app is found again', () => {
    it('after a reload, and does not count', async () => {
      const app = phone();
      app.linking.start = 'myapp://a';
      await app.launch();
      await app.launch();
      await app.wait(60);
      await app.launch();
      expect(await app.opens()).toHaveLength(1);
    });

    it('but counts when JavaScript was reloaded before it could', async () => {
      const app = phone();
      app.linking.start = 'myapp://a';
      app.load();
      app.say('active');
      await app.wait(0.3);
      expect(await app.opens()).toEqual([]);
      await app.launch();
      expect(await app.opens()).toHaveLength(1);
    });

    // Without the native module a new process looks like a reload, and too few are better than too many.
    it('by the next process, and counts only when the app was started in another way in between', async () => {
      const app = phone();
      app.linking.start = 'myapp://a';
      await app.launch();
      await app.leave(3600);
      await app.launch();
      expect(await app.opens()).toHaveLength(1);
      app.linking.start = null;
      await app.launch();
      app.linking.start = 'myapp://a';
      await app.launch();
      expect(await app.opens()).toHaveLength(2);
      app.linking.start = 'myapp://b';
      await app.launch();
      app.linking.start = 'myapp://a';
      await app.launch();
      expect(await app.opens()).toHaveLength(4);
    });

    it('on Android also a later one, when the app hands it to its activity', async () => {
      const app = phone({ os: 'android' });
      app.linking.start = 'myapp://a';
      await app.launch();
      await app.leave();
      await app.comeBack(() => app.linking.open('myapp://b'));
      await app.wait(60);
      app.linking.open('myapp://c'); // from the app itself
      expect(await app.opens()).toHaveLength(2);
      for (const start of ['myapp://c', 'myapp://c']) {
        app.linking.start = start;
        await app.launch();
      }
      expect(await app.opens()).toHaveLength(2);
    });
  });

  it('is decided at once when the app is left before the second look', async () => {
    const app = phone();
    app.linking.start = 'myapp://a';
    app.load();
    app.say('active');
    await app.wait(0.3);
    app.say('background');
    await app.wait(0);
    expect(await app.opens()).toEqual([[LINK, { cold: true, kind: 'app' }]]);
  });

  it('is taken over by a second configure() while it waits', async () => {
    const app = phone();
    await app.launch();
    await app.leave();
    app.linking.open('myapp://a');
    app.say('active');
    await app.wait(0.3);
    app.configure();
    app.say('active');
    await app.wait(1);
    expect(await app.opens()).toEqual([[LINK, { cold: false, kind: 'app' }]]);
    expect(app.linking.listeners.size).toBe(1);
  });

  it('that React Native never tells of holds nothing up', async () => {
    const app = phone({ os: 'android' });
    app.linking.module.getInitialURL = () => new Promise(() => {}); // there is no activity
    app.notifications.last = tap();
    await app.launch();
    await app.leave();
    await app.comeBack(() => app.linking.open('myapp://a'));
    expect((await app.opens()).map(([name]) => name)).toEqual([NOTIFICATION, LINK]);
  });

  // Up to React Native 0.76 only one call can wait for an activity. With the SDK's, the app's own would fail.
  describe('is left to the app while Android has no activity', () => {
    it.each([
      ['without the native module', undefined],
      ['with the one of 0.11.0', captureModule],
    ])('%s', async (_what, module) => {
      const native = module?.();
      if (native) native.app.state = 'background';
      const app = phone({ os: 'android', native });
      app.linking.hasActivity = false;
      app.load(); // for a push that the app handles in the background
      await app.wait(5);
      app.say('background');
      await app.wait(5);
      const own = app.linking.module.getInitialURL();
      app.linking.start = 'myapp://a';
      app.linking.makeActivity();
      native?.moved('active');
      await app.comeBack();
      expect(await own).toBe('myapp://a');
      expect(app.linking.asked).toBe(2);
      expect(await app.opens()).toEqual([[LINK, { cold: true, kind: 'app' }]]);
    });

    it('also when the switches change there', async () => {
      const app = phone({ os: 'android' });
      app.linking.hasActivity = false;
      app.load();
      app.say('background');
      await app.client.setAutomaticEventsEnabled(false);
      await app.client.setAutomaticEventsEnabled(true);
      await app.wait(5);
      expect(app.linking.asked).toBe(0);
    });
  });

  it('an answer that fails says nothing about how the app was started', async () => {
    const app = phone();
    app.linking.start = 'myapp://a';
    await app.launch();
    const { getInitialURL } = app.linking.module;
    app.linking.module.getInitialURL = () => Promise.reject(new Error('native'));
    await app.launch();
    app.linking.module.getInitialURL = getInitialURL;
    await app.launch();
    expect(await app.opens()).toHaveLength(1);
  });

  it('is not asked for without `Linking`, or on iOS without its native code', async () => {
    const app = phone();
    app.linking.start = 'myapp://a';
    for (const rn of [
      { Platform: { OS: 'ios' }, NativeModules: { LinkingManager: {} } },
      {
        Platform: { OS: 'ios' },
        NativeModules: {},
        get Linking() {
          throw new Error('fatal in Metro');
        },
      },
      {
        Platform: { OS: 'ios' },
        TurboModuleRegistry: { get: () => ({}) },
        Linking: {
          addEventListener: () => {
            throw new Error('native');
          },
        },
      },
    ]) {
      uninstall();
      uninstall = installModules({ 'react-native': rn });
      await app.launch();
      await app.leave();
    }
    expect(await app.opens()).toEqual([]);
  });
});

describe('a link on Android with the native module', () => {
  /** A phone, and what its module says about a link that opened the app. */
  function android() {
    const native = newCaptureModule();
    const app = phone({ os: 'android', native });
    const link = (address: string, cold: boolean, mayBeOld = false, at = Date.now()) =>
      native.see(LINK, { cold, kind: 'app' }, at, { id: `7 ${address}`, mayBeOld });
    return { app, native, link };
  }
  const cold = [LINK, { cold: true, kind: 'app' }];
  const warm = [LINK, { cold: false, kind: 'app' }];

  it('comes from there, and JavaScript does not look for it', async () => {
    const { app, native } = android();
    app.linking.start = 'https://example.com/a';
    await app.launch();
    expect(app.linking.asked).toBe(0);
    expect(app.linking.listeners.size).toBe(0);
    native.see(LINK, { cold: true, kind: 'web', host: 'example.com' });
    await app.wait(1);
    expect(await app.opens()).toEqual([[LINK, { cold: true, kind: 'web', host: 'example.com' }]]);
  });

  it('counts every time somebody follows it, also the same one', async () => {
    const { app, link } = android();
    await app.launch();
    link('myapp://a', true, true);
    await app.leave();
    link('myapp://a', false);
    await app.leave();
    link('myapp://a', false);
    await app.wait(1);
    expect(await app.opens()).toEqual([cold, warm, warm]);
  });

  it('that may be from before counts only when nobody knows it', async () => {
    const { app, native, link } = android();
    await app.launch();
    link('myapp://a', true, true);
    await app.wait(1);
    // The module tells a later JavaScript once more what opened the app.
    native.isReload = true;
    await app.launch();
    link('myapp://a', true, true, NOON);
    await app.wait(1);
    expect(await app.opens()).toEqual([cold]);
    // This one was reloaded while the link was waiting.
    app.load();
    link('myapp://b', false);
    await app.wait(0.5);
    await app.launch();
    link('myapp://b', false, true);
    await app.wait(1);
    expect(await app.opens()).toEqual([cold, warm]);
  });

  it('counts once when configure() is called again and the module tells it twice', async () => {
    const { app, link } = android();
    app.load();
    for (const seconds of [0.3, 1, 10]) {
      await app.wait(0);
      link('myapp://a', true, true, NOON);
      await app.wait(seconds);
      app.configure();
    }
    expect(await app.opens()).toEqual([cold]);
  });

  it('waits to see whether a notification brought it', async () => {
    const { app, link } = android();
    app.load();
    app.say('active');
    await app.wait(0.2);
    link('myapp://a', true);
    app.notifications.last = tap();
    await app.wait(1);
    expect(await app.opens()).toEqual([[NOTIFICATION, { cold: true, button: false, remote: true }]]);
  });

  it('belongs to the notification that started the app, however long JavaScript took to load', async () => {
    const { app, link } = android();
    app.notifications.last = tap();
    app.load();
    app.say('active');
    await app.wait(0.2);
    link('myapp://a', true, true, NOON - 9000);
    await app.wait(1);
    // One that brings the app back later is another matter.
    await app.leave();
    link('myapp://a', false);
    await app.wait(1);
    expect(await app.opens()).toEqual([
      [NOTIFICATION, { cold: true, button: false, remote: true }],
      warm,
    ]);
  });

  it('does not count when it came before somebody agreed, also not after a reload', async () => {
    const { app, link } = android();
    app.load();
    void app.client.setAutomaticEventsEnabled(false);
    app.say('active');
    await app.wait(30);
    void app.client.setAutomaticEventsEnabled(true);
    await app.wait(0);
    link('myapp://a', true, true, NOON);
    await app.wait(1);
    await app.launch();
    link('myapp://a', true, true, NOON);
    await app.wait(1);
    expect(await app.opens()).toEqual([]);
    await app.leave();
    link('myapp://a', false);
    await app.wait(1);
    expect(await app.opens()).toEqual([warm]);
  });

  it('is looked for by JavaScript when the module is an older one', async () => {
    const app = phone({ os: 'android', native: captureModule() });
    app.linking.start = 'myapp://a';
    await app.launch();
    expect(await app.opens()).toEqual([cold]);
  });
});

describe('a push that Firebase shows by itself on Android', () => {
  /** A phone, and what its module says about a tap on such a push. */
  function android(options: Options = {}) {
    const native = newCaptureModule();
    const app = phone({ os: 'android', native, ...options });
    const push = (id: string, isCold: boolean, mayBeOld = false, at = Date.now()) =>
      native.see(NOTIFICATION, { cold: isCold, button: false, remote: true }, at, { id, mayBeOld });
    return { app, native, push };
  }
  const cold = [NOTIFICATION, { cold: true, button: false, remote: true }];
  const warm = [NOTIFICATION, { cold: false, button: false, remote: true }];

  it('is seen by the module and the library, and counts once, whoever tells first', async () => {
    const { app, push } = android();
    app.notifications.last = tap({ id: '0:17%a' });
    await app.launch();
    push('0:17%a', true, true);
    await app.leave();
    await app.comeBack(() => {
      push('0:17%b', false);
      app.notifications.last = tap({ id: '0:17%b', date: 2 });
    });
    await app.leave();
    expect(await app.opens()).toEqual([cold, warm]);
    // The next process finds the last one again, in both ways.
    await app.launch();
    push('0:17%b', true, true);
    await app.wait(60);
    expect(await app.opens()).toEqual([cold, warm]);
  });

  it('counts without the library, and with a version of it that gives no ID', async () => {
    const { app, push } = android();
    app.notifications.last = tap({ id: null as never });
    await app.launch();
    push('0:17%a', true, true);
    delete (globalThis as { expo?: unknown }).expo;
    await app.leave();
    await app.comeBack(() => push('0:17%b', false));
    expect(await app.opens()).toEqual([cold, warm]);
  });

  it('counts when only the library knows it, because the system had ended the process', async () => {
    const { app, push } = android();
    await app.launch();
    push('0:17%a', true, true);
    await app.leave();
    app.notifications.last = tap({ id: '0:17%b' });
    await app.launch();
    push('0:17%a', true, true); // the activity still has the old one
    await app.wait(1);
    expect(await app.opens()).toEqual([cold, cold]);
  });

  it('is told once more after a reload, and then neither counts nor is lost', async () => {
    const { app, native, push } = android();
    await app.launch();
    push('0:17%a', true, true);
    native.isReload = true;
    await app.launch();
    push('0:17%a', true, true, NOON);
    await app.wait(1);
    expect(await app.opens()).toEqual([cold]);
    // JavaScript was reloaded before it heard of this one.
    await app.launch();
    push('0:17%b', false, true);
    await app.wait(1);
    expect(await app.opens()).toEqual([cold, warm]);
  });

  it('counts once when the app reports it as well', async () => {
    const { app, push } = android();
    await app.launch();
    push('0:17%a', true, true);
    await app.client.notificationOpened({ remote: true });
    await app.leave();
    await app.client.notificationOpened({ remote: true });
    push('0:17%b', false);
    await app.wait(60);
    expect(await app.opens()).toEqual([cold, [NOTIFICATION, { cold: false, remote: true }]]);
  });

  it('that came before somebody agreed never counts', async () => {
    const { app, push } = android();
    app.load();
    void app.client.setAutomaticEventsEnabled(false);
    app.say('active');
    await app.wait(30);
    void app.client.setAutomaticEventsEnabled(true);
    await app.wait(0);
    push('0:17%a', true, true, NOON);
    await app.wait(1);
    await app.launch();
    push('0:17%a', true, true, NOON);
    await app.wait(1);
    expect(await app.opens()).toEqual([]);
  });

  it('is told from one that the library shows, which can have the ID of an earlier one', async () => {
    const { app } = android();
    const shownByTheLibrary = { type: 'push', remoteMessage: {} };
    app.notifications.last = tap({ id: 'sale', date: 1, trigger: shownByTheLibrary });
    await app.launch();
    await app.leave();
    await app.comeBack(() => {
      app.notifications.last = tap({ id: 'sale', date: 2, trigger: shownByTheLibrary });
    });
    expect(await app.opens()).toEqual([cold, warm]);
  });
});

it('what an activity was made with stays known, however many others follow', async () => {
  const native = newCaptureModule();
  const app = phone({ os: 'android', native });
  const push = (id: string, cold: boolean) =>
    native.see(NOTIFICATION, { cold, button: false, remote: true }, Date.now(), { id, mayBeOld: cold });
  for (let day = 0; day < 4; day++) {
    // The system had ended the app, and somebody opens it from the list of recent apps.
    await app.launch();
    push('first', true);
    for (let i = 0; i < 12; i++) {
      await app.leave();
      await app.comeBack(() => push(`${day} ${i}`, false));
    }
    await app.leave();
  }
  expect(await app.opens()).toHaveLength(1 + 4 * 12);
});

describe('an update from a version that kept no marks', () => {
  /** What 0.11.0 left behind. */
  const older = async () => {
    const storage = memoryStorage();
    await storage.setItem('rh_last_open_day', '2026-12-23');
    await storage.setItem('rh_auto_events', '{"day":"2026-12-23","counts":{"rh_shared":1}}');
    return storage;
  };
  type App = ReturnType<typeof phone>;
  type Native = ReturnType<typeof newCaptureModule>;
  /** The activity on Android still has what it was made with, whenever that was. */
  const ways: [string, string, () => Native | ReturnType<typeof captureModule> | undefined, (app: App, id: string, native?: Native) => void][] = [
    ['a notification, from the library', NOTIFICATION, () => undefined, (app, id) => (app.notifications.last = tap({ id }))],
    ['a link, from React Native', LINK, captureModule, (app, id) => (app.linking.start = `myapp://${id}`)],
    [
      'a link, from the native module',
      LINK,
      newCaptureModule,
      (_app, id, native) => native!.see(LINK, { cold: true, kind: 'app' }, Date.now(), { id, mayBeOld: true }),
    ],
    [
      'a push, from the native module',
      NOTIFICATION,
      newCaptureModule,
      (_app, id, native) =>
        native!.see(NOTIFICATION, { cold: true, button: false, remote: true }, Date.now(), { id, mayBeOld: true }),
    ],
  ];

  it.each(ways)('%s: an old one never counts, and new ones do from the next start on', async (_what, name, module, has) => {
    const native = module() as Native | undefined;
    const app = phone({ os: 'android', native, storage: await older() });
    const start = async (id: string) => {
      app.load();
      has(app, id, native); // the module says it once it was asked, which comes to the same
      app.say('active');
      await app.wait(0);
      has(app, id, native);
      await app.wait(5);
      await app.leave();
    };
    await start('old');
    await start('old');
    expect(await app.opens()).toEqual([]);
    await start('new');
    expect((await app.opens()).map(([what]) => what)).toEqual([name]);
    await start('new');
    expect(await app.opens()).toHaveLength(1);
  });

  it('counts what brings the app back in that first launch', async () => {
    const native = newCaptureModule();
    const app = phone({ os: 'android', native, storage: await older() });
    app.notifications.last = tap({ id: 'old' });
    await app.launch();
    await app.leave();
    await app.comeBack(() => (app.notifications.last = tap({ id: 'new' })));
    await app.leave();
    await app.comeBack(() => native.see(LINK, { cold: false, kind: 'app' }, Date.now(), { id: '7 myapp://a' }));
    await app.leave();
    expect((await app.opens()).map(([name]) => name)).toEqual([NOTIFICATION, LINK]);
  });

  it('counts a link that Android 15 says started the app', async () => {
    const native = newCaptureModule();
    const app = phone({ os: 'android', native, storage: await older() });
    app.load();
    app.say('active');
    await app.wait(0);
    native.see(LINK, { cold: true, kind: 'app' }, Date.now(), { id: '7 myapp://a', mayBeOld: false });
    await app.wait(5);
    expect(await app.opens()).toHaveLength(1);
  });

  it('counts on iOS, which keeps none from before', async () => {
    const app = phone({ storage: await older() });
    app.linking.start = 'myapp://a';
    await app.launch();
    app.linking.start = null;
    app.notifications.last = tap();
    await app.launch();
    expect((await app.opens()).map(([name]) => name)).toEqual([LINK, NOTIFICATION]);
  });

  it('the same after 0.11.0 was back for a while, which drops the marks', async () => {
    const app = phone({ os: 'android' });
    app.notifications.last = tap({ id: 'one' });
    await app.launch();
    await app.storage.setItem('rh_auto_events', '{"day":"2026-12-24","counts":{"rh_shared":2}}');
    await app.launch();
    expect(await app.opens()).toHaveLength(1);
    app.notifications.last = tap({ id: 'two' });
    await app.launch();
    expect(await app.opens()).toHaveLength(2);
  });
});

describe('what the native module knows about this JavaScript and this app', () => {
  function iPhone() {
    const native = newCaptureModule();
    return { app: phone({ native }), native };
  }
  const link = [LINK, { cold: true, kind: 'app' }];

  it('a link that started the app counts once, and again when it starts the next process', async () => {
    const { app, native } = iPhone();
    app.linking.start = 'myapp://a';
    await app.launch();
    native.isReload = true;
    await app.launch();
    app.configure();
    await app.comeBack();
    expect(await app.opens()).toEqual([link]);
    native.isReload = false;
    await app.leave(3600);
    await app.launch();
    app.configure();
    await app.wait(60);
    await app.comeBack();
    expect(await app.opens()).toEqual([link, link]);
  });

  it('nothing opens the app for the first time after a reload', async () => {
    const { app, native } = iPhone();
    native.isReload = true;
    app.notifications.last = tap();
    await app.launch();
    await app.wait(60);
    app.notifications.last = null;
    app.load();
    app.say('active');
    await app.client.notificationOpened();
    expect(await app.opens()).toEqual([
      [NOTIFICATION, { cold: false, button: false, remote: true }],
      [NOTIFICATION, { cold: false }],
    ]);
  });

  it('a browser sends only that a web address opened it', async () => {
    const { app, native } = iPhone();
    native.isBrowser = true;
    app.linking.start = 'https://example.com/a?utm_source=mail';
    await app.launch();
    await app.leave();
    await app.comeBack(() => app.linking.open('mybrowser://a?utm_source=mail'));
    expect(await app.opens()).toEqual([
      [LINK, { cold: true, kind: 'web' }],
      [LINK, { cold: false, kind: 'app', source: 'mail' }],
    ]);
  });
});

it('the way back from a page that the app opened is no open from a link for 10 minutes', async () => {
  /** How many links count for somebody who leaves through one and comes back with another. */
  async function after(kind: string, seconds: number): Promise<number> {
    const native = captureModule();
    const app = phone({ native });
    await app.launch();
    native.see('rh_outside_link_opened', { kind });
    await app.leave(seconds);
    await app.comeBack(() => app.linking.open('myapp://paid'));
    return (await app.opens()).length;
  }
  expect(await after('web', 60)).toBe(0);
  expect(await after('app', 598)).toBe(0);
  expect(await after('web', 600)).toBe(1);
  // Nobody comes back from a mail or a call with a link.
  expect(await after('mail', 60)).toBe(1);
  expect(await after('phone', 60)).toBe(1);
});

describe('the switches', () => {
  const both = [
    [NOTIFICATION, { cold: false, button: false, remote: true }],
    [LINK, { cold: false, kind: 'app' }],
  ];
  /** Two opens that count, one after the other. */
  async function openBoth(app: ReturnType<typeof phone>) {
    await app.leave();
    await app.comeBack(() => (app.notifications.last = tap({ id: 'new' })));
    await app.leave();
    await app.comeBack(() => app.linking.open('myapp://new'));
  }

  it.each<[string, Partial<RevenueHogConfig>]>([
    ['enableAutomaticEvents: false', { enableAutomaticEvents: false }],
    ['other groups only', { automaticEvents: ['sessions', 'purchases'] as AutomaticEvent[] }],
  ])('%s: nothing is asked, heard or loaded', async (_what, config) => {
    const app = phone({ config });
    app.linking.start = 'myapp://a';
    app.notifications.last = tap();
    await app.launch();
    app.linking.open('myapp://b');
    await app.leave();
    expect(app.loaded).toEqual([]);
    expect(app.linking.asked).toBe(0);
    expect(app.linking.listeners.size).toBe(0);
    expect(await app.opens()).toEqual([]);
  });

  it('what opened the app before somebody agreed is never counted, what comes after is', async () => {
    const app = phone();
    app.linking.start = 'myapp://a';
    app.notifications.last = tap();
    app.load();
    void app.client.setAutomaticEventsEnabled(false);
    app.say('active');
    await app.wait(30);
    expect(app.loaded).toEqual([]);
    expect(app.linking.asked).toBe(0);
    await app.client.setAutomaticEventsEnabled(true);
    await app.wait(5);
    expect(await app.opens()).toEqual([]);
    await openBoth(app);
    expect(await app.opens()).toEqual(both);
    // Nor after a reload, which finds both again.
    app.linking.start = 'myapp://a';
    app.notifications.last = tap();
    await app.launch();
    expect(await app.opens()).toEqual(both);
  });

  it.each(['ios', 'android'] as const)('the same when the no is from an earlier launch: %s', async (os) => {
    const app = phone({ os });
    await app.launch();
    await app.client.setAutomaticEventsEnabled(false);
    app.linking.start = 'myapp://a';
    app.notifications.last = tap();
    await app.launch();
    await app.wait(30);
    expect(app.linking.asked).toBe(1); // before the no
    await app.client.setAutomaticEventsEnabled(true);
    await app.leave();
    await app.comeBack();
    expect(await app.opens()).toEqual([]);
    await openBoth(app);
    expect(await app.opens()).toEqual(both);
  });

  it('the same for an app that begins with a configure() without them', async () => {
    const app = phone();
    app.linking.start = 'myapp://a';
    app.notifications.last = tap();
    await app.launch({ enableAutomaticEvents: false });
    await app.wait(30);
    app.configure({ enableAutomaticEvents: true });
    await app.comeBack();
    expect(await app.opens()).toEqual([]);
    await openBoth(app);
    expect(await app.opens()).toEqual(both);
  });

  it('off and on in a moment throws away what was waiting', async () => {
    const app = phone();
    app.linking.start = 'myapp://a';
    app.notifications.last = tap();
    app.load();
    app.say('active');
    await app.wait(0.3);
    void app.client.setAutomaticEventsEnabled(false);
    void app.client.setAutomaticEventsEnabled(true);
    await app.wait(5);
    expect(await app.opens()).toEqual([]);
    await app.launch();
    expect(await app.opens()).toEqual([]);
  });

  it('saying yes at every launch changes nothing', async () => {
    const app = phone();
    app.linking.start = 'myapp://a';
    app.load();
    void app.client.setAutomaticEventsEnabled(true);
    app.say('active');
    await app.wait(1);
    expect(await app.opens()).toEqual([[LINK, { cold: true, kind: 'app' }]]);
  });

  /** The module sees what brings the app back a moment before the app says yes, and tells of it from a thread of its own. */
  describe.each(['before', 'after'])('saying yes at every return costs nothing, the module tells %s that', (when) => {
    /** The app comes back, and says yes again. */
    async function comeBack(app: ReturnType<typeof phone>, native: ReturnType<typeof newCaptureModule>, see: (at: number) => void) {
      const at = Date.now();
      if (when === 'before') see(at);
      await app.wait(0.003);
      native.moved('active');
      app.say('active');
      void app.client.setAutomaticEventsEnabled(true);
      await app.wait(0.008);
      if (when === 'after') see(at);
      await app.wait(60);
    }

    it.each<[string, Partial<RevenueHogConfig>, object | undefined, string]>([
      ['everything on', {}, undefined, LINK],
      ['no notifications', { automaticEvents: ['sessions', 'links'] }, undefined, LINK],
      ['no links', { automaticEvents: ['sessions', 'notifications'] }, undefined, NOTIFICATION],
      ['no notifications, says the server', {}, { server: [NOTIFICATION] }, LINK],
    ])('%s', async (_what, config, stored, name) => {
      const native = newCaptureModule();
      const app = phone({ os: 'android', native, config });
      if (stored) await app.storage.setItem('rh_auto_events', JSON.stringify(stored));
      await app.launch();
      for (let i = 0; i < 3; i++) {
        native.moved('background');
        await app.leave();
        await comeBack(app, native, (at) => native.see(name, { cold: false }, at, { id: `${i}` }));
      }
      expect(await app.opens()).toHaveLength(3);
    });

    it('also after a no', async () => {
      const native = newCaptureModule();
      const app = phone({ os: 'android', native });
      await app.launch();
      await app.client.setAutomaticEventsEnabled(false);
      await app.client.setAutomaticEventsEnabled(true);
      await app.leave();
      await comeBack(app, native, (at) => native.see(LINK, { cold: false }, at, { id: '7 myapp://a' }));
      expect(await app.opens()).toHaveLength(1);
    });
  });

  it('the list of the server holds for the next launch too, and nothing is asked then', async () => {
    const app = phone();
    await app.launch();
    await app.storage.setItem('rh_auto_events', JSON.stringify({ server: [NOTIFICATION, LINK] }));
    app.linking.start = 'myapp://a';
    app.notifications.last = tap();
    await app.launch();
    expect(app.linking.asked).toBe(1);
    expect(app.loaded).toEqual(['expo-notifications', 'expo-notifications']);
    expect(await app.opens()).toEqual([]);
  });
});

describe('storage', () => {
  it('that cannot be read yet is asked again, and nothing gets lost', async () => {
    const storage = memoryStorage();
    let locked = true;
    const app = phone({
      storage: {
        ...storage,
        getItem: async (key) => {
          if (locked) throw new Error('locked');
          return storage.getItem(key);
        },
      },
    });
    app.linking.start = 'myapp://a';
    await app.launch();
    expect(app.linking.asked).toBe(0);
    locked = false;
    await app.leave();
    await app.comeBack();
    expect((await app.opens()).map(([name]) => name)).toEqual([LINK]);
  });

  it('that is slow holds back what is recorded, and what arrives meanwhile is told from the time it came', async () => {
    const storage = memoryStorage();
    const slowly = () => new Promise((resolve) => setTimeout(resolve, 3000));
    const app = phone({
      storage: { ...storage, getItem: async (key) => (await slowly(), storage.getItem(key)) },
    });
    app.load();
    app.say('active');
    app.linking.open('myapp://a');
    await app.wait(2.5);
    app.linking.open('myapp://b'); // the app is in use by now
    await app.wait(60);
    const opens = app.opens();
    await app.wait(60);
    expect(await opens).toEqual([[LINK, { cold: true, kind: 'app' }]]);
  });
});

describe('stop()', () => {
  it('leaves no listener and no timer behind', async () => {
    const app = phone();
    app.linking.start = 'myapp://a';
    app.load();
    app.say('active');
    await app.wait(0);
    expect(app.linking.listeners.size).toBe(1);
    app.client.stop();
    expect(app.linking.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    app.notifications.last = tap();
    await app.wait(60);
    expect(app.notifications.asked).toBe(1);
  });
});
