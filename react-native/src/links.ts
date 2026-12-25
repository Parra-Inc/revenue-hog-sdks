/**
 * Reads a link that opened the app, as far as it may be known (see "Links" in
 * docs/automatic-events.md). It is taken apart by hand: the `URL` of React
 * Native throws on some of these addresses and misreads others.
 */

/** What is looked at in a link. The rest of it goes no further than `readLink`. */
export interface OpenedLink {
  /** `web` for a web address, `app` for one with the app's own scheme. */
  kind: 'web' | 'app';
  /** The domain of a web address. It is one of the app's own, or the app would not get the link. */
  host?: string;
  source?: string;
  campaign?: string;
}

/** What names a short link, for an address like `https://go.example.com/spring`. */
export interface ShortLink {
  host: string;
  key: string;
  /** The click that a browser counted before it handed over to the app. */
  clickId?: string;
}

/** As the server takes it. */
const DOMAIN = /^(?=.{1,100}$)[a-z0-9_-]+(\.[a-z0-9_-]+)+$/;
const ONE_PART = /^[^/]*:\/\/[^/]*\/([A-Za-z0-9_-]{1,64})$/;
const CLICK_ID = /^[A-Za-z0-9]{26}$/;
const CAMPAIGN = campaignPattern();

/** Undefined when nobody followed `address` from outside. */
export function readLink(address: string): OpenedLink | undefined {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(address)?.[1]?.toLowerCase();
  if (!scheme || scheme === 'content' || scheme === 'file') return undefined;
  const [beforeFragment, fragment] = cut(address, '#');
  const query = cut(beforeFragment, '?')[1];
  const host = hostOf(beforeFragment);
  // Behind the `#` there can be a path and a `?` of its own.
  const names = `${query}&${fragment}`.split(/[&?]/).map((pair) => cut(pair, '=')[0].toLowerCase());
  if (isSignIn(scheme, names) || isDevelopment(scheme, host)) return undefined;
  const isWeb = scheme === 'https' || scheme === 'http';
  const source = campaignTag(query, 'utm_source');
  const campaign = campaignTag(query, 'utm_campaign');
  return {
    kind: isWeb ? 'web' : 'app',
    ...(isWeb && DOMAIN.test(host) ? { host } : {}),
    ...(source ? { source } : {}),
    ...(campaign ? { campaign } : {}),
  };
}

/**
 * Undefined when `address` does not look like a short link. What names one is
 * never part of the event, and the client only sends it when the domain is one
 * that the server named as the app's own.
 */
export function shortLink(address: string): ShortLink | undefined {
  const { kind, host } = readLink(address) ?? {};
  const [page, query] = cut(cut(address, '#')[0], '?');
  const key = ONE_PART.exec(page)?.[1];
  if (kind !== 'web' || !host || !key) return undefined;
  const pairs = query.split('&').map((pair) => cut(pair, '='));
  const clickId = pairs.find(([name]) => name === 'rh_cid')?.[1] ?? '';
  return { host, key, ...(CLICK_ID.test(clickId) ? { clickId } : {}) };
}

/**
 * The way back from a sign-in: known by the schemes the big providers ask for,
 * or by the names of the parameters in OAuth, OpenID Connect and SAML.
 */
function isSignIn(scheme: string, names: string[]): boolean {
  if (/^(fb\d|com\.googleusercontent\.apps\.|msauth(\.|$)|db-)/.test(scheme)) return true;
  if (names.includes('state') && (names.includes('code') || names.includes('error'))) return true;
  return ['access_token', 'id_token', 'oauth_token', 'oauth_verifier', 'samlresponse'].some((name) =>
    names.includes(name)
  );
}

/** How Expo Go and expo-dev-client find the computer that the app is developed on. */
function isDevelopment(scheme: string, host: string): boolean {
  return /^exps?(\+|$)/.test(scheme) || host === 'expo-development-client';
}

function hostOf(address: string): string {
  const authority = /^[^/?]*:\/\/([^/?]*)/.exec(address)?.[1] ?? '';
  return authority.replace(/^.*@/, '').replace(/:\d*$/, '').toLowerCase();
}

/** The first value of `name`, when it looks like the name of a campaign and like nothing else. */
function campaignTag(query: string, name: string): string | undefined {
  const pair = query.split('&').find((one) => cut(one, '=')[0].toLowerCase() === name);
  if (pair === undefined) return undefined;
  try {
    // Only the escapes. A plus sign stays one, the server knows what it can mean.
    const value = decodeURIComponent(cut(pair, '=')[1]).trim();
    return CAMPAIGN.test(value) ? value : undefined;
  } catch {
    return undefined; // a broken escape
  }
}

/**
 * 1 to 40 letters, digits, spaces, dots, underscores, hyphens or plus signs,
 * with the letters of every script where JavaScript knows them. Made from text,
 * because an older engine would refuse the whole app over such a pattern.
 */
function campaignPattern(): RegExp {
  try {
    return new RegExp('^[\\p{L}\\p{M}\\p{N} ._+-]{1,40}$', 'u');
  } catch {
    return /^[a-z0-9 ._+-]{1,40}$/i;
  }
}

/** What stands before and after the first `mark`. */
function cut(text: string, mark: string): [before: string, after: string] {
  const at = text.indexOf(mark);
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
}
