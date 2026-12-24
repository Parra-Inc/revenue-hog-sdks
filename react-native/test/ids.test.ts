import { afterEach, describe, expect, it, vi } from 'vitest';
import { hexKey, uuid } from '../src/ids';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const VERSION_4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** With the runtime's own generator, and on one that has none. */
describe.each([
  ['with crypto', () => undefined],
  ['without crypto', () => vi.stubGlobal('crypto', undefined)],
])('%s', (_name, prepare) => {
  it('uuid() is a lowercase UUID, another one each time', () => {
    prepare();
    const ids = Array.from({ length: 200 }, uuid);
    for (const id of ids) expect(id).toMatch(VERSION_4);
    expect(new Set(ids).size).toBe(200);
  });

  it('hexKey() is random in each of its 16 characters', () => {
    prepare();
    const keys = Array.from({ length: 200 }, hexKey);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{16}$/);
    for (let i = 0; i < 16; i++) {
      expect(new Set(keys.map((key) => key[i])).size).toBeGreaterThan(8);
    }
  });
});

it('two phones whose Math.random starts the same do not make the same ids', () => {
  vi.stubGlobal('crypto', undefined);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_798_113_600_000);
  const one = uuid();
  clock.mockReturnValue(1_798_113_600_001);
  expect(uuid()).not.toBe(one);
});
