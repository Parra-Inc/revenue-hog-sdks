import { describe, expect, it } from 'vitest';
import { Echoes } from '../src/echoes';
import { Presence } from '../src/presence';

const at = (seconds: number) => 1_000_000 + seconds * 1000;

/** What was said about the app, as `[state, seconds]`. `mayBePause` belongs to Android's AppState. */
function after(...said: [state: string, seconds: number, mayBePause?: boolean][]): Presence {
  const presence = new Presence();
  for (const [state, seconds, mayBePause] of said) presence.appState(state, at(seconds), mayBePause);
  return presence;
}

describe('Presence', () => {
  it('what arrives before the app is in front, or within 2 seconds, opens it for the first time', () => {
    const waiting = after();
    expect([waiting.isCold(at(5)), waiting.isInUse(at(5))]).toEqual([true, false]);
    const open = after(['active', 0]);
    expect([open.isCold(at(2)), open.isInUse(at(2))]).toEqual([true, false]);
    expect([open.isCold(at(2.1)), open.isInUse(at(2.1))]).toEqual([false, true]);
  });

  it('what arrives while the app is away brings it back, for as long as a moment after that', () => {
    const away = after(['active', 0], ['background', 60]);
    expect([away.isCold(at(90)), away.isInUse(at(90))]).toEqual([false, false]);
    const back = after(['active', 0], ['background', 60], ['active', 90]);
    expect([back.isCold(at(91)), back.isInUse(at(91))]).toEqual([false, false]);
    expect([back.isCold(at(93)), back.isInUse(at(93))]).toEqual([false, true]);
  });

  it('knows whether the app is in front', () => {
    expect(after().isInFront).toBe(false);
    expect(after(['background', 0]).isInFront).toBe(false);
    expect(after(['active', 0]).isInFront).toBe(true);
    expect(after(['active', 0], ['inactive', 5]).isInFront).toBe(true);
    expect(after(['active', 0], ['background', 5]).isInFront).toBe(false);
    expect(after(['active', 0], ['background', 5, true]).isInFront).toBe(false);
    expect(after(['active', 0], ['background', 5], ['active', 9]).isInFront).toBe(true);
  });

  it('an app that is only inactive is still in front', () => {
    const inactive = after(['active', 0], ['inactive', 60]);
    expect(inactive.isInUse(at(90))).toBe(true);
    const again = after(['active', 0], ['inactive', 60], ['active', 90]);
    expect(again.isInUse(at(91))).toBe(true);
  });

  it('a pause of an instant is no break: Android pauses an app that opens a link to itself', () => {
    const paused = after(['active', 0], ['background', 60, true]);
    expect(paused.isInUse(at(60.1))).toBe(true);
    expect(paused.isInUse(at(61))).toBe(false);
    const resumed = after(['active', 0], ['background', 60, true], ['active', 60.2]);
    expect(resumed.isInUse(at(60.3))).toBe(true);
    expect(after(['active', 0], ['background', 0.5, true], ['active', 0.7]).isCold(at(1.5))).toBe(true);
  });

  it('somebody who left can be back at once', () => {
    const away = after(['active', 0], ['background', 60]);
    expect(away.isInUse(at(60.1))).toBe(false);
    const back = after(['active', 0], ['background', 60], ['active', 60.2]);
    expect([back.isInUse(at(60.3)), back.isCold(at(60.3))]).toEqual([false, false]);
    const sure = after(['active', 0], ['background', 60, true], ['background', 60.1]);
    expect(sure.isInUse(at(60.2))).toBe(false);
  });

  it('counts from when it turned inactive, because JavaScript can hear late that the app was left', () => {
    const late = after(['active', 0], ['inactive', 60], ['background', 7200]);
    expect(late.isInUse(at(7200))).toBe(false);
    expect(after(['active', 0], ['background', 60], ['background', 7200]).isInUse(at(7200))).toBe(false);
  });

  it('is not left before it was there', () => {
    const started = after(['inactive', 0], ['background', 1], ['active', 60]);
    expect(started.isCold(at(61))).toBe(true);
  });

  it('being told twice changes nothing, also by a second configure()', () => {
    expect(after(['active', 0], ['active', 60]).isInUse(at(61))).toBe(true);
  });

  it('a clock that was set back opens nothing twice, and hides nobody who was away', () => {
    const presence = after(['active', 0]);
    expect(presence.isInUse(at(-3600))).toBe(true);
    expect(presence.isCold(at(-3600))).toBe(false);
    expect(after(['active', 0], ['background', 60]).isInUse(at(-3600))).toBe(false);
    expect(after(['active', 0], ['background', 60, true]).isInUse(at(-3600))).toBe(false);
  });
});

describe('Echoes', () => {
  const heard = (echoes: Echoes, what: string, by: 'sdk' | 'app', seconds: number, about?: string) =>
    echoes.echoOf(what, by, at(seconds), about) !== undefined;

  it('the two sides count once, whoever is first', () => {
    const echoes = new Echoes();
    expect(heard(echoes, 'finished', 'sdk', 0, 'google')).toBe(false);
    expect(heard(echoes, 'finished', 'app', 30, 'google')).toBe(true);
    expect(heard(echoes, 'failed', 'app', 40, 'apple')).toBe(false);
    expect(heard(echoes, 'failed', 'sdk', 41, 'apple')).toBe(true);
  });

  it('answers one for one', () => {
    const echoes = new Echoes();
    expect(heard(echoes, 'a', 'sdk', 0)).toBe(false);
    expect(heard(echoes, 'a', 'sdk', 1)).toBe(false);
    expect(heard(echoes, 'a', 'app', 2)).toBe(true);
    expect(heard(echoes, 'a', 'app', 3)).toBe(true);
    expect(heard(echoes, 'a', 'app', 4)).toBe(false);
  });

  it('knows nothing of others, and nothing after 30 seconds', () => {
    const echoes = new Echoes();
    expect(heard(echoes, 'a', 'sdk', 0, 'x')).toBe(false);
    expect(heard(echoes, 'b', 'app', 1, 'x')).toBe(false);
    expect(heard(echoes, 'a', 'app', 2, 'y')).toBe(false);
    expect(heard(echoes, 'a', 'app', 31, 'x')).toBe(false);
  });

  it('what names nobody fits everybody, after the one that fits exactly', () => {
    const echoes = new Echoes();
    echoes.echoOf('a', 'sdk', at(0));
    echoes.echoOf('a', 'sdk', at(1), 'x');
    expect(echoes.echoOf('a', 'app', at(2), 'x')).toMatchObject({ about: 'x', at: at(1) });
    expect(echoes.echoOf('a', 'app', at(3), 'y')).toEqual({ what: 'a', about: undefined, by: 'sdk', at: at(0) });
    expect(heard(echoes, 'a', 'app', 4, 'x')).toBe(false);
    expect(heard(echoes, 'a', 'sdk', 5)).toBe(true);
  });
});
