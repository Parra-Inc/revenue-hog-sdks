import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StorageAdapter } from '../src/types';
import { makeClient, mockFetch, type MockFetch } from './helpers';

// The hash that an app's server signs a user ID with, for an app that has
// identity verification switched on.

const FIRST = 'a1'.repeat(32);
const SECOND = 'B2'.repeat(32);
let values = new Map<string, string>();
let lines: string[] = [];

beforeEach(() => {
  values = new Map();
  lines = [];
  vi.spyOn(console, 'warn').mockImplementation((line) => void lines.push(String(line)));
  vi.spyOn(console, 'log').mockImplementation((line) => void lines.push(String(line)));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const storageOf = (stored: Map<string, string>): StorageAdapter => ({
  getItem: async (key) => stored.get(key) ?? null,
  setItem: async (key, value) => void stored.set(key, value),
  removeItem: async (key) => void stored.delete(key),
});

const launch = (transport: MockFetch, stored = values) =>
  makeClient(transport, { logLevel: 'warn' }, storageOf(stored), undefined, { attestModule: null }).client;

/** What each request says, in order: the endpoint, the ID and the hash. */
const said = (transport: MockFetch) =>
  transport.requests.map((r) => [r.url.split('/').at(-1), r.body.appUserId, r.body.userHash]);
const hashes = (transport: MockFetch) => transport.requests.map((r) => r.body.userHash);

it('goes with everything that writes the profile, at the next launch too', async () => {
  const transport = mockFetch();
  let client = launch(transport);
  await client.identify('user_42', undefined, { userHash: FIRST });
  await client.setUserProperties({ plan: 'pro' });
  await client.setAttributes({ team: 'red' });
  client = launch(transport);
  await client.identify('user_42');
  await client.setUserProperties({ plan: 'free' });
  expect(said(transport)).toEqual(
    ['identify', 'properties', 'identify', 'identify', 'properties'].map((path) => [path, 'user_42', FIRST])
  );
});

it('goes with nothing else', async () => {
  const transport = mockFetch();
  const client = launch(transport);
  await client.identify('user_42', undefined, { userHash: FIRST });
  await client.sendDailyOpen();
  await client.attributePurchase({ originalTransactionId: '1000' });
  await client.track('tap');
  await client.flush();
  const others = transport.requests.filter((r) => !r.url.endsWith('/identify'));
  expect(others.map((r) => r.url.split('/').at(-1))).toEqual(['open', 'attribute', 'events']);
  expect(JSON.stringify(others)).not.toContain(FIRST);
});

it('is replaced by a new one for the same user', async () => {
  const transport = mockFetch();
  const client = launch(transport);
  await client.identify('user_42', undefined, { userHash: FIRST });
  await client.identify('user_42', undefined, { userHash: ` ${SECOND}\n` });
  await client.setUserProperties({ plan: 'pro' });
  expect(hashes(transport)).toEqual([FIRST, SECOND, SECOND]);
});

it('goes with nobody else', async () => {
  const transport = mockFetch();
  const client = launch(transport);
  await client.identify('guest_1', undefined, { isGuest: true, userHash: FIRST });
  await client.identify('user_42');
  await client.setUserProperties({ plan: 'pro' });
  // An ID this person had before says nothing about the one they have now.
  await client.identify('guest_1', undefined, { isGuest: true, userHash: FIRST });
  await client.identify('user_42', undefined, { userHash: SECOND });
  await client.reset();
  await client.setUserProperties({ plan: 'free' });
  expect(hashes(transport)).toEqual([FIRST, undefined, undefined, undefined, SECOND, undefined]);
});

it('comes along with a login that waited', async () => {
  const offline = mockFetch(['network-error']);
  const { fetch } = offline;
  let ended: Map<string, string> | undefined;
  offline.fetch = (url, init) => {
    ended ??= new Map(values);
    return fetch(url, init);
  };
  await launch(offline).identify('user_42', undefined, { userHash: FIRST });
  const transport = mockFetch();
  const next = launch(transport, ended);
  await next.flush();
  await next.setUserProperties({ plan: 'pro' });
  expect(said(transport)).toEqual(['identify', 'properties'].map((path) => [path, 'user_42', FIRST]));
});

it('is left out with a warning when it cannot be one', async () => {
  const transport = mockFetch();
  for (const wrong of ['', 'abc', FIRST.slice(1), `${FIRST.slice(1)}g`, FIRST + FIRST]) {
    lines = [];
    await launch(transport).identify('user_42', undefined, { userHash: wrong });
    expect(lines.filter((line) => line.includes('userHash ignored'))).toHaveLength(1);
    if (wrong) expect(lines.join('\n')).not.toContain(wrong);
  }
  lines = [];
  await launch(transport).identify('user_42', undefined, { userHash: null });
  expect(lines).toEqual([]);
  expect(hashes(transport).every((hash) => hash === undefined)).toBe(true);
});
