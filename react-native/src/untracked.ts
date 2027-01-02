import { GATE_KEY } from './automaticEvents';
import { withSdkHeader } from './context';
import type { Logger } from './logger';
import { KEYS_KEY } from './messageStore';
import type { FetchLike, StorageAdapter } from './types';

export const UNTRACKED_PATH = '/api/sdk/v1/untracked';
/** Says that the server knows of this install. Holds nothing else. */
export const UNTRACKED_SENT_KEY = 'rh_untracked_sent';

/**
 * Everything the SDK keeps on the device, except `UNTRACKED_SENT_KEY` and what
 * automatic events remember, which `erase` handles by itself.
 */
export const ERASED_KEYS: readonly string[] = [
  'rh_adservices_sent',
  'rh_anon_id',
  'rh_attest_backoff_until',
  'rh_attest_key_id',
  'rh_churn_handled',
  'rh_churn_shown_at',
  'rh_device_token',
  'rh_earlier_ids',
  'rh_event_buffer',
  'rh_guest',
  'rh_install_id',
  'rh_install_source',
  'rh_last_open_day',
  'rh_link_domains',
  'rh_logins',
  'rh_messages',
  'rh_paywall_cache',
  'rh_permission_statuses',
  'rh_purchases',
  'rh_queue',
  'rh_screens',
  'rh_sent_txns',
  'rh_sessions',
  'rh_user_hash',
  'rh_user_id',
];

const LONGEST_WRITE_MS = 2000;

/**
 * Ends clients for good. From then on nothing of them goes out and nothing is
 * written down, also by work that was in the middle of something. All clients
 * share one until it is used.
 */
export class StopSwitch {
  private stopped = false;
  private readonly writes = new Set<Promise<void>>();
  private readonly used = new Set<StorageAdapter>();

  /** Clients behind this switch read and write nothing before `ready`. */
  constructor(private readonly ready?: Promise<void>) {}

  /** Every storage that went through here. */
  get storages(): StorageAdapter[] {
    return [...this.used];
  }

  /** Resolves when no write is under way any more, or hangs. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.writes.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LONGEST_WRITE_MS);
    });
    await Promise.race([Promise.all(this.writes), tooLong]);
    clearTimeout(timer);
  }

  /** Keeps things until the switch is used, and is empty after that. */
  storage(inner: StorageAdapter): StorageAdapter {
    this.used.add(inner);
    return this.guard(inner);
  }

  /** The same for a storage that is erased on its own. */
  guard(inner: StorageAdapter): StorageAdapter {
    return {
      getItem: async (key) => {
        if (this.ready) await this.ready;
        return this.stopped ? null : inner.getItem(key);
      },
      setItem: (key, value) => this.write(() => inner.setItem(key, value)),
      removeItem: (key) => this.write(() => inner.removeItem(key)),
    };
  }

  /** Sends until the switch is used. */
  fetch(inner: FetchLike): FetchLike {
    return async (url, init) => {
      if (this.stopped) throw new Error('the SDK was stopped');
      return inner(url, init);
    };
  }

  private async write(work: () => Promise<void>): Promise<void> {
    if (this.ready) await this.ready;
    if (this.stopped) return;
    const done = work();
    const settled = Promise.resolve(done)
      .catch(() => undefined)
      .then(() => void this.writes.delete(settled));
    this.writes.add(settled);
    await done;
  }
}

/** Takes off the device what the SDK keeps there. Never rejects: the next launch tries again. */
export async function erase(storage: StorageAdapter): Promise<void> {
  await Promise.all([
    ...ERASED_KEYS.map(async (key) => {
      try {
        await storage.removeItem(key);
      } catch {
        // at the next launch
      }
    }),
    forgetAutomaticEvents(storage),
  ]);
}

/** The keys to the messages, which are kept apart from everything else. Never rejects. */
export async function eraseKeys(secrets: StorageAdapter): Promise<void> {
  try {
    await secrets.removeItem(KEYS_KEY);
  } catch {
    // at the next launch
  }
}

/** That the app switched automatic events off is a wish of the person, and stays. */
async function forgetAutomaticEvents(storage: StorageAdapter): Promise<void> {
  try {
    const stored = await storage.getItem(GATE_KEY);
    if (stored === null) return;
    let off = false;
    try {
      off = (JSON.parse(stored) as { off?: unknown } | null)?.off === true;
    } catch {
      // damaged, and it says nothing
    }
    if (off) await storage.setItem(GATE_KEY, JSON.stringify({ off: true }));
    else await storage.removeItem(GATE_KEY);
  } catch {
    // Storage does not answer. It may hold a no, so it is left alone.
  }
}

export interface UntrackedInstall {
  baseUrl: string;
  bundleId: string | undefined;
  platform: string;
  /** Undefined when nothing would outlive the launch. */
  storage: StorageAdapter | undefined;
  fetch: FetchLike;
  log: Logger;
}

/**
 * Tells the server once that there is an install without tracking. Nothing
 * about it, and not why. One attempt: after a failure the next launch tries
 * again. Never rejects.
 */
export async function reportUntracked(install: UntrackedInstall): Promise<void> {
  const { storage, log } = install;
  if (!storage) {
    log.warn('without a storage nobody knows whether this install was counted, so it is not');
    return;
  }
  if (!install.bundleId) {
    log.warn('bundleId not detected, so this install is not counted: pass { bundleId }');
    return;
  }
  try {
    if ((await storage.getItem(UNTRACKED_SENT_KEY)) !== null) return;
    const { status } = await withSdkHeader(install.fetch)(install.baseUrl + UNTRACKED_PATH, {
      method: 'POST',
      // The system would put in its own version, the model of the device and its
      // languages. Saying something else is the only way to leave them out.
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'RevenueHog',
        'Accept-Language': '*',
      },
      body: JSON.stringify({ bundleId: install.bundleId, platform: install.platform }),
      credentials: 'omit',
    });
    if (status >= 200 && status < 300) await storage.setItem(UNTRACKED_SENT_KEY, '1');
    else log.debug(`the count of untracked installs answered ${status}, the next launch tries again`);
  } catch {
    log.debug('the count of untracked installs was not reached, the next launch tries again');
  }
}
