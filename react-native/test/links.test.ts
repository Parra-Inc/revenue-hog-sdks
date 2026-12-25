import { afterEach, describe, expect, it, vi } from 'vitest';
import { readLink } from '../src/links';
import { readOwnPages } from '../src/ownPages';

describe('readLink', () => {
  it.each([
    ['https://example.com/invite/7f3a?utm_source=newsletter', { kind: 'web', host: 'example.com', source: 'newsletter' }],
    ['HTTPS://Links.Example.com', { kind: 'web', host: 'links.example.com' }],
    ['http://example.com', { kind: 'web', host: 'example.com' }],
    ['https://ann:secret@example.com:8443/a', { kind: 'web', host: 'example.com' }],
    ['https://example.com?utm_campaign=black_friday', { kind: 'web', host: 'example.com', campaign: 'black_friday' }],
    ['https://example.com#a', { kind: 'web', host: 'example.com' }],
    ['myapp://settings', { kind: 'app' }],
    ['myapp:', { kind: 'app' }],
    ['MyApp://open?utm_source=qr&utm_campaign=Poster%20Spring', { kind: 'app', source: 'qr', campaign: 'Poster Spring' }],
    ['com.example.app://paywall', { kind: 'app' }],
  ])('%s', (address, link) => {
    expect(readLink(address)).toEqual(link);
  });

  it('keeps nothing else of an address, whatever is in it', () => {
    const link = readLink(
      'myapp://ann@example.com/reset/hunter2?mail=ann%40example.com&utm_term=x&utm_source=ad#private'
    );
    expect(link).toEqual({ kind: 'app', source: 'ad' });
  });

  it.each([
    ['not an address'],
    [''],
    ['//example.com'],
    ['content://com.android.providers.downloads.documents/document/7'],
    ['file:///var/mobile/Containers/Data/Inbox/a.pdf'],
    ['CONTENT://media/1'],
  ])('is no link that somebody followed: %s', (address) => {
    expect(readLink(address)).toBeUndefined();
  });

  describe('the way back from a sign-in', () => {
    it.each([
      // By the scheme.
      ['fb1234567890://authorize#data'],
      ['fb1234567890mysuffix://authorize'],
      ['com.googleusercontent.apps.123-abc:/oauth2redirect'],
      ['msauth.com.example.app://auth'],
      ['msauth://com.example.app/callback'],
      ['db-abc123://2/token'],
      // By the names of the parameters.
      ['myapp://callback?code=4%2F0AY&state=xyz'],
      ['myapp://callback?state=xyz&error=access_denied'],
      ['https://example.com/auth?STATE=1&Code=2'],
      ['https://example.com/#access_token=eyJ&token_type=bearer'],
      ['myapp://auth#/login?id_token=eyJ'],
      ['myapp://auth?oauth_token=1'],
      ['myapp://auth?oauth_verifier=1'],
      ['https://example.com/sso?SAMLResponse=PHNhbWw'],
      ['myapp://auth?x=1&access_token'],
    ])('%s', (address) => {
      expect(readLink(address)).toBeUndefined();
    });

    it.each([
      ['fbapp://open'],
      ['database://open'],
      ['msauthority://open'],
      ['https://example.com/redeem?code=SPRING'],
      ['https://example.com/orders?state=paid'],
      ['https://example.com/help?error=404'],
      ['https://example.com/code=1&state=2'],
      ['https://example.com/?q=access_token'],
      ['https://example.com/?my_access_token=1'],
    ])('but not %s', (address) => {
      expect(readLink(address)).toBeDefined();
    });
  });

  describe('the addresses Expo develops with', () => {
    it.each([
      ['exp://192.168.1.5:8081'],
      ['exp://192.168.1.5:8081/--/paywall?utm_source=qr'],
      ['exps://u.expo.dev/933fd9c0-1666-11e7-afca-d980795c5824'],
      ['exp+my-slug://expo-development-client/?url=http%3A%2F%2F192.168.1.5%3A8081'],
      ['exp+my-slug://open'],
      ['myapp://expo-development-client/?url=http%3A%2F%2F192.168.1.5%3A8081'],
      ['EXP://192.168.1.5:8081'],
      ['myapp://Expo-Development-Client?url=x'],
    ])('%s', (address) => {
      expect(readLink(address)).toBeUndefined();
    });

    it.each([['expo://open'], ['export://open'], ['experience://x'], ['myapp://open?from=expo-development-client']])(
      'but not %s',
      (address) => {
        expect(readLink(address)).toEqual({ kind: 'app' });
      }
    );
  });

  describe('the domain', () => {
    it.each([
      ['https://localhost:3000/a'],
      ['https://[2001:db8::1]/a'],
      ['https:///a'],
      ['https:example.com'],
      ['https://exa mple.com'],
      ['https://example..com'],
      ['https://.example.com'],
      ['https://münchen.example'],
      [`https://${'a'.repeat(97)}.com/`],
    ])('is left out when it is none: %s', (address) => {
      expect(readLink(address)).toEqual({ kind: 'web' });
    });

    it('can be 100 characters long', () => {
      const host = `${'a'.repeat(96)}.com`;
      expect(readLink(`https://${host}/`)).toEqual({ kind: 'web', host });
    });
  });

  describe('the campaign', () => {
    const source = (value: string) => readLink(`myapp://a?utm_source=${value}`)?.source;

    it('is a name of 1 to 40 letters, digits, spaces and . _ - +', () => {
      expect(source('spring.sale_2026-A')).toBe('spring.sale_2026-A');
      expect(source('google%2Bads')).toBe('google+ads');
      expect(source('x'.repeat(40))).toBe('x'.repeat(40));
      expect(source('%20ad%20')).toBe('ad');
      expect(source('Fr%C3%BChling')).toBe('Frühling');
      expect(source('%E6%98%A5')).toBe('春');
    });

    it('keeps a plus sign, because the server knows what it can mean', () => {
      expect(source('black+friday')).toBe('black+friday');
    });

    it('is left out when it is anything else', () => {
      for (const value of [
        '',
        '%20',
        'x'.repeat(41),
        'ann%40example.com',
        'a%2Fb',
        'a:b',
        '%F0%9F%A6%94',
        'a%0Ab',
        '%E0%A4%A', // a broken escape
        '%',
      ]) {
        expect(source(value)).toBeUndefined();
      }
    });

    it('is the first of its name, in the query only', () => {
      expect(readLink('myapp://a?utm_source=one&utm_source=two')).toEqual({ kind: 'app', source: 'one' });
      expect(readLink('myapp://a?UTM_Source=one')).toEqual({ kind: 'app', source: 'one' });
      expect(readLink('myapp://a#?utm_source=one')).toEqual({ kind: 'app' });
      expect(readLink('myapp://a?utm_source')).toEqual({ kind: 'app' });
    });
  });

  describe('in an engine that does not know the letters of every script', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('takes the ones it knows, and leaves the others out', async () => {
      const Original = RegExp;
      vi.stubGlobal(
        'RegExp',
        new Proxy(Original, {
          construct(target, [pattern, flags]: [string, string?]) {
            if (flags?.includes('u')) throw new SyntaxError('Invalid property name');
            return new target(pattern, flags);
          },
        })
      );
      vi.resetModules();
      const { readLink: read } = await import('../src/links');
      expect(read('myapp://a?utm_source=Black%20Friday%2B1')).toEqual({ kind: 'app', source: 'Black Friday+1' });
      expect(read('myapp://a?utm_source=Fr%C3%BChling')).toEqual({ kind: 'app' });
    });
  });
});

describe('readOwnPages', () => {
  it('takes hosts, and hosts with the start of a path', () => {
    const pages = ['example.com', 'example.com/terms', 'www.example.org/a_b-c/', 'help.example.com', 'example.com/v1.2'];
    expect(readOwnPages(pages)).toEqual({ pages, ignored: [] });
    expect(readOwnPages(undefined)).toEqual({ pages: [], ignored: [] });
    expect(readOwnPages('example.com')).toEqual({ pages: [], ignored: [] });
  });

  it('refuses anything else, and names it', () => {
    const bad = [
      'https://example.com',
      'Example.com',
      '/terms',
      'terms',
      'terms/example.com',
      'example.com/terms?lang=en',
      'example.com/büro',
      '',
      `${'a'.repeat(77)}.com`,
    ];
    expect(readOwnPages([...bad, 'example.com'])).toEqual({ pages: ['example.com'], ignored: bad });
  });

  it('names what is not even text by its type', () => {
    const odd = [7, null, undefined, Symbol('x'), Object.create(null), ['example.com']];
    expect(readOwnPages(odd).ignored).toEqual(['number', 'object', 'undefined', 'symbol', 'object', 'object']);
  });

  it('takes the first 50', () => {
    const many = Array.from({ length: 51 }, (_, i) => `example.com/${i}`);
    expect(readOwnPages(many)).toEqual({ pages: many.slice(0, 50), ignored: ['example.com/50'] });
  });
});
