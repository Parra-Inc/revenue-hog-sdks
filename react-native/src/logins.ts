/**
 * Who the person behind an ID given to `identify` is. One person who gets two
 * IDs would count as two users, and two people taken for one cannot be told
 * apart again. All three SDKs follow these rules, and their tests run the same
 * cases (`docs/logins.json`).
 */
export type Person =
  /** Nobody had an ID here so far. */
  | 'first'
  /** The one who is known already. */
  | 'known'
  /** The guest of the app who was here until now, and who signed in. */
  | 'guest'
  /**
   * Most likely the one whose ID came a moment ago: an app that has two IDs for
   * a person reports them in one go.
   */
  | 'soon'
  /** A guest after somebody who was none, so that one signed out. */
  | 'signedOut'
  /** Somebody else. */
  | 'another';

/** The user who is known here until now. */
export interface CurrentUser {
  id: string;
  /** Undefined when nobody said it. */
  isGuest?: boolean;
  /** The IDs that this person had on this device before. */
  earlier?: string[];
  /** How long ago this ID came. Undefined when an earlier launch reported it. */
  seconds?: number;
}

export const SECONDS_FOR_SOON = 10;

export function personBehind(
  id: string,
  isGuest: boolean | undefined,
  current: CurrentUser | undefined
): Person {
  if (!current) return 'first';
  if (id === current.id || current.earlier?.includes(id)) return 'known';
  if (current.isGuest) return 'guest';
  if (isGuest) return 'signedOut';
  const { seconds = -1 } = current;
  if (current.isGuest === undefined && seconds >= 0 && seconds <= SECONDS_FOR_SOON) return 'soon';
  return 'another';
}

const NOBODY = new Set([
  '',
  'null',
  '(null)',
  '<null>',
  'nil',
  'none',
  'undefined',
  'unidentified',
  'unknown',
  'nan',
  'no_user',
  'anonymous',
  'guest',
  'true',
  'false',
  '0',
  '-1',
  '[]',
  '{}',
  '[object object]',
  'not_authenticated',
  '\u0000',
  '00000000-0000-0000-0000-000000000000',
]);

/** What code passes when it has no ID. Everybody without one would become the same user. */
export function isNobody(id: string): boolean {
  return NOBODY.has(id.toLowerCase());
}

/** The IDs that RevenueCat and Superwall make up for people without one. */
export function isMadeUp(id: string): boolean {
  return id.startsWith('$RCAnonymousID:') || id.startsWith('$SuperwallAlias:');
}

/** Whether the app's server can have signed an ID with this: an HMAC-SHA256 in hex. */
export function isHash(text: string): boolean {
  return /^[0-9a-f]{64}$/i.test(text);
}

/**
 * What is known about the current user: `yes` and `no` are the app's words, and
 * `found` is a guest that the SDK knows from the ID or from Firebase.
 */
export type Guest = 'yes' | 'no' | 'found';
