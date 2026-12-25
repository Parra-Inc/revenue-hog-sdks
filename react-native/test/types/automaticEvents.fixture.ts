// Type-level test: compiled by `npm run test:types` against the built
// declarations, as an app would consume them.
import RevenueHog, { AutomaticEvent } from '../../dist/index';
import type { RevenueHogConfig, SignInProvider, SignInResult } from '../../dist/index';

// The name is a type and a value.
const own: AutomaticEvent[] = ['reviewPrompt', 'sessions'];
const fewer = AutomaticEvent.standard.filter((group) => group !== 'permissions');
const every = [
  'reviewPrompt',
  'sessions',
  'permissions',
  'purchases',
  'manageSubscription',
  'sharing',
  'screenshots',
  'notifications',
  'links',
  'signIn',
  'leaving',
  'reinstalls',
  'widgets',
  'screens',
  'launchTime',
  'stability',
  'copies',
] as const;
const pages = ['example.com/terms', 'help.example.com'] as const;

export const configs: RevenueHogConfig[] = [
  { enableAutomaticEvents: false },
  { automaticEvents: own, enableMethodWrapping: false },
  { automaticEvents: fewer },
  { automaticEvents: every },
  { automaticEvents: AutomaticEvent.standard },
  { automaticEvents: [...AutomaticEvent.standard, 'screens'] },
  { ownPages: pages },
  { ownPages: ['example.com'] },
  // @ts-expect-error a group the SDK does not have
  { automaticEvents: ['revewPrompt'] },
];

// Every group of the type is in the list above, and the other way round.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const complete: Same<AutomaticEvent, (typeof every)[number]> = true;

// @ts-expect-error the standard list is the same for everyone
AutomaticEvent.standard.push('screenshots');

const provider: SignInProvider = 'google';
const result: SignInResult = 'cancelled';

export const calls: Promise<void>[] = [
  RevenueHog.identify('user_42'),
  RevenueHog.identify('user_42', { isGuest: true }),
  // What Supabase has, for example: a field that can be missing.
  RevenueHog.identify('user_42', { isGuest: undefined as boolean | undefined }),
  // @ts-expect-error a guest or none
  RevenueHog.identify('user_42', { isGuest: 'yes' }),
  RevenueHog.setAutomaticEventsEnabled(false),
  RevenueHog.reviewPromptRequested(),
  RevenueHog.purchaseStarted('pro.monthly'),
  RevenueHog.purchaseCancelled(),
  RevenueHog.purchaseCancelled('pro.monthly'),
  RevenueHog.purchaseFailed(),
  RevenueHog.purchaseFailed('pro.monthly', new Error('declined')),
  RevenueHog.purchaseFailed(undefined, 'E_NETWORK_ERROR'),
  RevenueHog.restoreFinished(true),
  RevenueHog.manageSubscriptionOpened(),
  RevenueHog.screen('Paywall'),
  RevenueHog.signInFinished('apple', 'finished'),
  RevenueHog.signInFinished(provider, result),
  RevenueHog.notificationOpened(),
  RevenueHog.notificationOpened({ remote: true }),
  RevenueHog.notificationOpened({ remote: false, button: true }),
  // @ts-expect-error a purchase starts with a product
  RevenueHog.purchaseStarted(),
  // @ts-expect-error a screen has a name
  RevenueHog.screen(),
  // @ts-expect-error a provider without a name of its own is 'other'
  RevenueHog.signInFinished('okta', 'finished'),
  // @ts-expect-error a sign-in ends in one of three ways
  RevenueHog.signInFinished('apple'),
];
