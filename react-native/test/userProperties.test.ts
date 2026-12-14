import { describe, expect, it } from 'vitest';
import { makeClient, mockFetch } from './helpers';

describe('setUserProperties', () => {
  it('posts typed values, string lists and null clears', async () => {
    const transport = mockFetch();
    const { client } = makeClient(transport);

    await client.setUserProperties({
      cook_frequency: 'daily',
      sells_on: ['app_store', 'stripe'],
      level: 3,
      pro: true,
      old_key: null,
      gone: undefined,
      'Bad Key': 'dropped',
    });

    const request = transport.requests.find((r) => r.url.endsWith('/api/sdk/v1/properties'));
    expect(request?.url).toBe('https://example.test/api/sdk/v1/properties');
    expect(typeof request?.body.appUserId).toBe('string');
    expect(request?.body.bundleId).toBeTruthy();
    expect(request?.body.properties).toEqual({
      cook_frequency: 'daily',
      sells_on: ['app_store', 'stripe'],
      level: 3,
      pro: true,
      old_key: null,
      gone: null,
    });
  });

  it('sends nothing when every key is invalid', async () => {
    const transport = mockFetch();
    const { client } = makeClient(transport);
    await client.setUserProperties({ rh_reserved: 'x' });
    expect(transport.requests.filter((r) => r.url.endsWith('/properties'))).toHaveLength(0);
  });

  it('track keeps a string list answer', async () => {
    const transport = mockFetch();
    const { client } = makeClient(transport);
    await client.track('onboarding_step', { step: 'goals', index: 1, answer: ['a', 'b'] });
    await client.flush();
    const events = transport.requests.find((r) => r.url.endsWith('/events'))?.body.events as Array<{
      properties?: Record<string, unknown>;
    }>;
    expect(events[0]?.properties?.answer).toEqual(['a', 'b']);
  });
});
