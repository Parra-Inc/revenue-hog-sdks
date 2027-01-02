import { describe, expect, it } from 'vitest';
import { messageLabels } from '../src/messageLabels';
import {
  beginsDay,
  covered,
  dayOf,
  linkParts,
  readableOn,
  shortDate,
  spoken,
  stateLabel,
  timeOf,
  unreadNumber,
} from '../src/messageTexts';

const labels = messageLabels('en');
// Around a change of the clocks, where a day has no 24 hours.
const now = new Date(2027, 2, 15, 0, 30);

describe('dates', () => {
  it('names today and yesterday by the calendar', () => {
    expect(dayOf(new Date(2027, 2, 15, 23, 59), labels, 'en-US', now)).toBe('Today');
    expect(dayOf(new Date(2027, 2, 14, 0, 1), labels, 'en-US', now)).toBe('Yesterday');
    expect(dayOf(new Date(2027, 2, 13, 23, 59), labels, 'en-US', now)).toBe('Mar 13, 2027');
    expect(dayOf(new Date(2027, 2, 14), messageLabels('de'), 'de', now)).toBe('Gestern');
  });

  it('gives the time today, and the day before that', () => {
    expect(shortDate(new Date(2027, 2, 15, 0, 5), labels, 'en-GB', now)).toBe('0:05');
    expect(shortDate(new Date(2027, 2, 14, 23, 55), labels, 'en-GB', now)).toBe('Yesterday');
  });

  it('puts a heading above each new day', () => {
    expect(beginsDay(now, undefined)).toBe(true);
    expect(beginsDay(now, new Date(2027, 2, 15, 0, 1))).toBe(false);
    expect(beginsDay(now, new Date(2027, 2, 14, 23, 59))).toBe(true);
  });

  it('does not fail on a locale that nobody knows', () => {
    expect(timeOf(new Date(2027, 2, 15, 9, 41), 'not a locale')).toBe('09:41');
  });
});

describe('links', () => {
  const urls = (text: string) => linkParts(text).flatMap(({ url }) => url ?? []);

  it('finds pages and e-mail, without what belongs to the sentence', () => {
    expect(linkParts('See https://a.example/b?c=1. Thanks!')).toEqual([
      { text: 'See ' },
      { text: 'https://a.example/b?c=1', url: 'https://a.example/b?c=1' },
      { text: '. Thanks!' },
    ]);
    expect(urls('(https://a.example/x) and https://a.example/y_(z), www.b.example!')).toEqual([
      'https://a.example/x',
      'https://a.example/y_(z)',
      'https://www.b.example',
    ]);
    expect(urls('Write to help+app@a-b.example.')).toEqual(['mailto:help+app@a-b.example']);
  });

  it('opens nothing else, and loses no text', () => {
    for (const text of ['', 'javascript:alert(1)', 'app://open tel:123 version 1.2.3 a@b', 'https://']) {
      expect(urls(text)).toEqual([]);
      expect(linkParts(text).map((part) => part.text).join('')).toBe(text);
    }
    const mixed = 'a https://x.example\nb me@y.example c';
    expect(linkParts(mixed).map((part) => part.text).join('')).toBe(mixed);
  });
});

it('speaks a message as a whole', () => {
  const message = { id: 'm', author: 'team', text: 'Hello', date: new Date(2020, 0, 5), state: 'sent' } as const;
  expect(spoken(message, labels, 'en-US')).toBe('Team, Jan 5, 2020, Hello');
  expect(stateLabel('sent', labels)).toBeUndefined();
  expect(stateLabel('notSent', labels)).toBe('Not sent');
});

it('knows how much the keyboard covers', () => {
  // Down to the edge of the screen, above a tab bar, and not at all.
  expect(covered({ y: 100, height: 744 }, 508)).toBe(336);
  expect(covered({ y: 100, height: 661 }, 508)).toBe(253);
  expect(covered({ y: 0, height: 500 }, 508)).toBe(0);
  // A sheet that begins 62 points further down.
  expect(covered({ y: 50, height: 732 }, 508, 62)).toBe(336);
});

it('stays readable on any tint', () => {
  expect(readableOn('#007aff')).toBe('#ffffff');
  expect(readableOn('#ffd60a')).toBe('#000000');
  expect(readableOn('#fff')).toBe('#000000');
  expect(readableOn({ semantic: ['systemBlue'] })).toBe('#ffffff');
  expect(unreadNumber(99)).toBe('99');
  expect(unreadNumber(100)).toBe('99+');
});
