import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  frameworkString,
  readNativeContext,
  sanitizeNativeContext,
  SDK_HEADER_VALUE,
} from '../src/context';
import { memoryStorage } from '../src/storage';
import { SDK_VERSION } from '../src/version';
import RevenueHog from '../src/index';
import { fakeAttest, makeClient, mockFetch, type Recorded } from './helpers';

const OPEN = '/api/sdk/v1/open';
const openBody = (requests: Recorded[]) => requests.find((r) => r.url.endsWith(OPEN))?.body ?? {};
const fixedRuntime = () => ({ timeZone: 'America/New_York', framework: 'react-native/0.79.2 expo/54.0.0' });

describe('sdk version', () => {
  it('matches package.json and names the react native sdk', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(SDK_VERSION).toBe(pkg.version);
    expect(SDK_HEADER_VALUE).toBe(`react-native/${pkg.version}`);
    expect(RevenueHog.sdkVersion).toBe(SDK_VERSION);
  });
});

describe('sdk header', () => {
  it('rides on every request, GETs included', async () => {
    const transport = mockFetch([200, 200, { status: 200, json: '{}' }]);
    const { client } = makeClient(transport, {}, undefined, undefined, { attestModule: null });
    await client.sendDailyOpen();
    await client.identify('user_1');
    await client.churnSurvey();
    expect(transport.requests.map((r) => r.method)).toContain('GET');
    for (const request of transport.requests) {
      expect(request.headers['X-RevenueHog-SDK']).toBe(`react-native/${SDK_VERSION}`);
    }
  });

  it('rides on attestation requests', async () => {
    const transport = mockFetch([
      { status: 200, json: JSON.stringify({ challenge: 'aGVsbG8' }) },
      { status: 200, json: JSON.stringify({ deviceToken: 'dt_new' }) },
    ]);
    const { client } = makeClient(transport, {}, undefined, undefined, { attestModule: fakeAttest() });
    await client.identify('user_1');
    const attest = transport.requests.filter((r) => r.url.includes('/attest'));
    expect(attest).toHaveLength(2);
    for (const request of attest) expect(request.headers['X-RevenueHog-SDK']).toBe(SDK_HEADER_VALUE);
  });
});

describe('where the app was installed from', () => {
  const EVENTS = '/api/sdk/v1/events';
  const eventBody = (requests: Recorded[]) => requests.filter((r) => r.url.endsWith(EVENTS)).at(-1)?.body;
  const installedFrom = (installSource: unknown) => {
    const getDeviceContext = vi.fn(async () => ({ installSource, deviceClass: 'phone' }));
    return Object.assign(fakeAttest(), { getDeviceContext, automaticEventsSupported: async () => true });
  };

  // A tester who signs in with another account has no open that day, and only
  // the open said TestFlight.
  it('goes along with the events after an open, also at the next launch', async () => {
    const transport = mockFetch();
    const storage = memoryStorage();
    const attestModule = installedFrom('testflight');
    const launch = () => makeClient(transport, { storage }, undefined, undefined, { attestModule }).client;
    const first = launch();
    await first.sendDailyOpen();
    await first.track('first');
    await first.flush();
    expect(eventBody(transport.requests)).toMatchObject({ installSource: 'testflight' });
    expect(eventBody(transport.requests)).not.toHaveProperty('deviceClass');
    const second = launch();
    await second.sendDailyOpen();
    await second.track('second');
    await second.flush();
    expect(eventBody(transport.requests)).toMatchObject({
      installSource: 'testflight',
      events: [{ name: 'second' }],
    });
    // Once a day is enough: the native module also asks the App Store for it.
    expect(attestModule.getDeviceContext).toHaveBeenCalledTimes(1);
  });

  it('changes when the next open finds another one', async () => {
    const transport = mockFetch();
    const storage = memoryStorage();
    await storage.setItem('rh_install_source', 'testflight');
    const { client } = makeClient(transport, { storage }, undefined, undefined, {
      attestModule: installedFrom('app_store'),
    });
    await client.sendDailyOpen();
    await client.track('first');
    await client.flush();
    expect(eventBody(transport.requests)).toMatchObject({ installSource: 'app_store' });
    expect(await storage.getItem('rh_install_source')).toBe('app_store');
  });

  it('is known until the app is closed when storage does not take it', async () => {
    const refuses = memoryStorage();
    const { getItem, setItem } = refuses;
    const locked = (key: string) => {
      if (key === 'rh_install_source') throw new Error('locked');
    };
    refuses.getItem = async (key) => (locked(key), getItem(key));
    refuses.setItem = async (key, value) => (locked(key), setItem(key, value));
    const transport = mockFetch();
    const { client } = makeClient(transport, { storage: refuses }, undefined, undefined, {
      attestModule: installedFrom('testflight'),
    });
    await client.sendDailyOpen();
    await client.track('first');
    await client.flush();
    expect(transport.requests.map((r) => r.url.split('/v1/')[1])).toContain('open');
    expect(eventBody(transport.requests)).toMatchObject({ installSource: 'testflight', events: [{ name: 'first' }] });
  });

  it('is left out where nobody knows it, and the events still go out', async () => {
    const forgetful = memoryStorage();
    const read = forgetful.getItem;
    forgetful.getItem = async (key) => {
      if (key === 'rh_install_source') throw new Error('locked');
      return read(key);
    };
    for (const [storage, source] of [[memoryStorage(), undefined], [forgetful, undefined]] as const) {
      const transport = mockFetch();
      const { client } = makeClient(transport, { storage }, undefined, undefined, {
        attestModule: installedFrom(source),
      });
      await client.sendDailyOpen();
      await client.track('first');
      await client.flush();
      expect(eventBody(transport.requests)).toMatchObject({ events: [{ name: 'first' }] });
      expect(eventBody(transport.requests)).not.toHaveProperty('installSource');
    }
  });
});

describe('open ping context', () => {
  it('carries the native and runtime fields', async () => {
    const transport = mockFetch();
    const attest = Object.assign(fakeAttest(), {
      getDeviceContext: async () => ({
        buildNumber: '79',
        storefront: 'USA',
        appLanguage: 'pt-BR',
        pushPermission: 'provisional',
        deviceClass: 'tablet',
        installSource: 'testflight',
        somethingElse: 'ignored',
      }),
    });
    const { client } = makeClient(transport, {}, undefined, undefined, {
      attestModule: attest,
      runtimeContext: fixedRuntime,
    });
    await client.sendDailyOpen();
    expect(openBody(transport.requests)).toMatchObject({
      appVersion: '2.1.0',
      buildNumber: '79',
      storefront: 'USA',
      timeZone: 'America/New_York',
      framework: 'react-native/0.79.2 expo/54.0.0',
      appLanguage: 'pt-BR',
      pushPermission: 'provisional',
      deviceClass: 'tablet',
      installSource: 'testflight',
    });
    expect(openBody(transport.requests)).not.toHaveProperty('somethingElse');
  });

  it('sends only what JavaScript can read where the native module is missing (Expo Go)', async () => {
    const transport = mockFetch();
    const { client } = makeClient(transport, {}, undefined, undefined, {
      attestModule: null,
      runtimeContext: fixedRuntime,
      device: { bundleId: 'com.example.app', platform: 'android', appVersion: '2.1.0', buildNumber: '41' },
    });
    await client.sendDailyOpen();
    const body = openBody(transport.requests);
    expect(body).toMatchObject({ buildNumber: '41', timeZone: 'America/New_York' });
    for (const key of ['storefront', 'appLanguage', 'pushPermission', 'deviceClass', 'installSource']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it('omits unknown and blank values', async () => {
    const transport = mockFetch();
    const attest = Object.assign(fakeAttest(), {
      getDeviceContext: async () => ({ buildNumber: ' ', pushPermission: 3, deviceClass: null }),
    });
    const { client } = makeClient(transport, {}, undefined, undefined, {
      attestModule: attest,
      runtimeContext: () => ({ timeZone: '' }),
    });
    await client.sendDailyOpen();
    const body = openBody(transport.requests);
    for (const key of ['buildNumber', 'storefront', 'timeZone', 'framework', 'appLanguage', 'pushPermission', 'deviceClass', 'installSource']) {
      expect(body).not.toHaveProperty(key);
    }
    expect(body.appVersion).toBe('2.1.0');
  });

  it('does not hold the ping for a native read that never answers', async () => {
    const transport = mockFetch();
    const attest = Object.assign(fakeAttest(), {
      getDeviceContext: () => new Promise<Record<string, unknown>>(() => {}),
    });
    const { client } = makeClient(transport, {}, undefined, undefined, {
      attestModule: attest,
      runtimeContext: fixedRuntime,
      nativeContextWaitMs: 20,
    });
    await client.sendDailyOpen();
    const body = openBody(transport.requests);
    expect(body.timeZone).toBe('America/New_York');
    expect(body).not.toHaveProperty('deviceClass');
  });

  it('survives a native read that rejects', async () => {
    const attest = Object.assign(fakeAttest(), {
      getDeviceContext: async () => {
        throw new Error('boom');
      },
    });
    expect(await readNativeContext(attest, 50)).toEqual({});
    expect(await readNativeContext(undefined, 50)).toEqual({});
  });
});

describe('mappers', () => {
  it('builds the framework string', () => {
    expect(frameworkString({ major: 0, minor: 79, patch: 2 })).toBe('react-native/0.79.2');
    expect(frameworkString({ major: 0, minor: 79, patch: 2 }, '54.0.0')).toBe(
      'react-native/0.79.2 expo/54.0.0'
    );
    expect(frameworkString({ major: 0, minor: 80, patch: 0, prerelease: 'rc.1' })).toBe(
      'react-native/0.80.0-rc.1'
    );
    expect(frameworkString({ major: 0, minor: 79, patch: 2, prerelease: null }, ' ')).toBe(
      'react-native/0.79.2'
    );
    expect(frameworkString(undefined, '54.0.0')).toBeUndefined();
    expect(frameworkString({ minor: 79 })).toBeUndefined();
  });

  it('keeps only known non-empty string fields', () => {
    expect(sanitizeNativeContext({ buildNumber: ' 79 ', deviceClass: '', storefront: 5, other: 'x' })).toEqual({
      buildNumber: '79',
    });
    expect(sanitizeNativeContext(null)).toEqual({});
    expect(sanitizeNativeContext('nope')).toEqual({});
  });
});
