// Type-level test: compiled by `npm run test:types` against the built
// declarations, as an app would consume them.
import RevenueHog, { AutomaticEvent } from '../../dist/index';
import type { RevenueHogConfig } from '../../dist/index';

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
] as const;

export const configs: RevenueHogConfig[] = [
  { enableAutomaticEvents: false },
  { automaticEvents: own, enableMethodWrapping: false },
  { automaticEvents: fewer },
  { automaticEvents: every },
  { automaticEvents: AutomaticEvent.standard },
  // @ts-expect-error a group the SDK does not have
  { automaticEvents: ['revewPrompt'] },
];

// Every group of the type is in the list above, and the other way round.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const complete: Same<AutomaticEvent, (typeof every)[number]> = true;

// @ts-expect-error the standard list is the same for everyone
AutomaticEvent.standard.push('screenshots');

export const calls: Promise<void>[] = [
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
  // @ts-expect-error a purchase starts with a product
  RevenueHog.purchaseStarted(),
];
