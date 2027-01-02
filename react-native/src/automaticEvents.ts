/**
 * The events the SDK records by itself: their names, the groups an app can
 * switch on and off, and the gate that decides for each one whether it is
 * recorded. The contract for all three SDKs is docs/automatic-events.md.
 */
import { fnv1a, utcDay } from './churnSurvey';
import type { StorageAdapter } from './types';

/** A group of automatic events, switched on and off together. */
export type AutomaticEvent =
  | 'reviewPrompt'
  | 'sessions'
  | 'permissions'
  | 'purchases'
  | 'manageSubscription'
  | 'sharing'
  | 'screenshots'
  | 'notifications'
  | 'links'
  | 'signIn'
  | 'leaving'
  | 'reinstalls'
  | 'widgets'
  | 'screens'
  | 'launchTime'
  | 'stability'
  | 'copies';

/** In a list of switches: the daily session totals, which are not an event. */
export const SESSIONS = 'rh_session';
/** Three parts of the totals with switches of their own. They need the sessions too. */
export const WIDGETS = 'rh_widgets';
export const SCREENS = 'rh_screens';
export const LAUNCH_TIME = 'rh_launch_time';
/** In the server's list of switches: every automatic event. */
const EVERYTHING = '*';

export const NAMES = {
  reviewPrompt: [
    'rh_review_prompt_shown',
    'rh_review_prompt_closed',
    'rh_review_prompt_not_shown',
    'rh_review_page_opened',
  ],
  sessions: [SESSIONS],
  permissions: ['rh_permission_answered'],
  purchases: [
    'rh_purchase_started',
    'rh_purchase_cancelled',
    'rh_purchase_failed',
    'rh_restore_finished',
  ],
  manageSubscription: ['rh_manage_subscription_opened'],
  sharing: ['rh_shared'],
  screenshots: ['rh_screenshot_taken'],
  notifications: ['rh_notification_opened'],
  links: ['rh_opened_from_link'],
  signIn: ['rh_sign_in_finished'],
  leaving: ['rh_settings_opened', 'rh_app_store_page_opened', 'rh_outside_link_opened'],
  reinstalls: ['rh_app_reinstalled'],
  widgets: [WIDGETS],
  screens: [SCREENS],
  launchTime: [LAUNCH_TIME],
  stability: ['rh_app_crashed', 'rh_app_hung', 'rh_app_out_of_memory'],
  copies: ['rh_content_copied'],
} as const satisfies Record<AutomaticEvent, readonly string[]>;

/** Everything that can be switched: the event names, `rh_session` and the parts of the totals. */
export type AutomaticSwitch = (typeof NAMES)[AutomaticEvent][number];
export type SessionPart = (typeof NAMES)['widgets' | 'screens' | 'launchTime'][number];
/** The events. `track` refuses these names; only the SDK itself uses them. */
export type AutomaticEventName = Exclude<AutomaticSwitch, typeof SESSIONS | SessionPart>;

const PARTS: readonly string[] = [WIDGETS, SCREENS, LAUNCH_TIME];
/** What can open the app. */
export const OPENS: readonly AutomaticEventName[] = [...NAMES.notifications, ...NAMES.links];

/**
 * What the native module looks out for. Sessions, screens and purchases are
 * followed in JavaScript, and so are notifications and links, unless the module
 * can do that itself (see `followsOpens` in capture.ts).
 */
export const CAPTURED: readonly AutomaticSwitch[] = [
  ...NAMES.reviewPrompt,
  ...NAMES.permissions,
  ...NAMES.manageSubscription,
  ...NAMES.sharing,
  ...NAMES.screenshots,
  ...NAMES.signIn,
  ...NAMES.leaving,
  ...NAMES.reinstalls,
  ...NAMES.widgets,
  ...NAMES.launchTime,
  ...NAMES.stability,
  ...NAMES.copies,
];

const GROUPS = Object.keys(NAMES) as AutomaticEvent[];
const SWITCHES: readonly AutomaticSwitch[] = GROUPS.flatMap((group) => [...NAMES[group]]);
/** An app has to ask for these. */
const NOT_STANDARD: readonly AutomaticEvent[] = ['screens', 'launchTime', 'stability', 'copies'];

export const AutomaticEvent: { readonly standard: readonly AutomaticEvent[] } = {
  /**
   * What is recorded unless `automaticEvents` in `configure()` says otherwise:
   * every group but `screens`, `launchTime`, `stability` and `copies`. One more
   * is `[...AutomaticEvent.standard, 'screens']`.
   */
  standard: Object.freeze(GROUPS.filter((group) => !NOT_STANDARD.includes(group))),
};

/** Whether an event is one of ours. An app cannot send these names with `track`. */
export function isAutomatic(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith('rh_');
}

/** What `supportsAutomaticEvents` looks at, as a slice of the `react-native` package. */
export interface ReactNativePlatform {
  Platform?: { OS?: string; isTV?: boolean; isVision?: boolean; isMacCatalyst?: boolean };
  AppState?: { currentState?: string | null };
}

/**
 * Automatic events are recorded on iPhone, iPad and Android only: not on the
 * web, a desktop, tvOS, visionOS or Mac Catalyst, and not in an app extension.
 */
export function isSupportedPlatform(rn: ReactNativePlatform | undefined): boolean {
  const platform = rn?.Platform;
  if (rn?.AppState?.currentState === 'extension') return false;
  if (platform?.OS === 'android') return true;
  return (
    platform?.OS === 'ios' && !platform.isTV && !platform.isVision && !platform.isMacCatalyst
  );
}

/** `isSupportedPlatform` for the running app. True outside React Native (tests, node). */
export function trySupportedPlatform(): boolean {
  try {
    return isSupportedPlatform(require('react-native') as ReactNativePlatform | undefined);
  } catch {
    return true;
  }
}

export const GATE_KEY = 'rh_auto_events';
/** The day of the last open ping, which the client writes. Every version did. */
export const LAST_OPEN_KEY = 'rh_last_open_day';
/** At most this many of one name per install and UTC day. */
const MAX_PER_DAY = 50;
/** The same link opened twice, or seen by the SDK and reported by the app too. */
const COUNTED_ONCE: readonly AutomaticEventName[] = [
  'rh_manage_subscription_opened',
  'rh_review_page_opened',
  'rh_settings_opened',
  'rh_app_store_page_opened',
  'rh_notification_opened',
  'rh_opened_from_link',
];
const COUNTED_ONCE_MS = 5000;
/** So many notifications and links are remembered. */
const MAX_SEEN = 20;

/** What is remembered across launches, in one small value. */
interface GateState {
  /** The app called `setAutomaticEventsEnabled(false)`. */
  off?: boolean;
  /** The last `automaticOff` the server sent, without names this version does not know. */
  server?: string[];
  /** The UTC day `counts` belongs to. */
  day?: string;
  counts?: Record<string, number>;
  /** The notifications and links that opened the app last, as `markOf` writes them. */
  seen?: string[];
  /**
   * The names of `OPENS` that `seen` is complete for. One that was off is not
   * among them until `keepOpens`, because nobody noted what came. Missing until
   * a version has run that keeps them, the first is 0.12.0.
   */
  kept?: string[];
}

export interface GateDeps {
  /** `enableAutomaticEvents` in configure(). */
  enabled?: boolean;
  /** `automaticEvents` in configure(). */
  events?: readonly AutomaticEvent[];
  storage: StorageAdapter;
  now: () => number;
  /** Whether this device is one automatic events are recorded on. */
  supported: () => Promise<boolean>;
}

/**
 * For everything that is read from storage, changed and written back, one after
 * the other: what automatic events remember, the events that wait and the queue.
 * Shared by all clients: `configure()` can run again while the client before it
 * is still writing, and the new one must neither read past that nor write over
 * it. Never called from inside itself.
 */
let storageAccess: Promise<unknown> = Promise.resolve();

export function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const done = storageAccess.then(work);
  storageAccess = done.catch(() => undefined);
  return done;
}

/**
 * Decides per name whether something is recorded. Four things have to agree:
 * the options in `configure()`, the switch at run time, the server's list, and
 * the kind of device. What was remembered comes from storage, so nothing is
 * allowed before `load` has finished, or while it fails: the person may have
 * said no.
 */
export class AutomaticEventGate {
  private readonly configured: ReadonlySet<string>;
  /** Undefined until it was read. */
  private state: GateState | undefined;
  private supported = false;
  private stopped = false;
  /** What storage has as `kept`. */
  private storedKept: string | undefined;
  /** The names that were not among `kept` when this launch began. */
  private lacking: readonly string[] = [];
  private loading: Promise<void> | undefined;
  /** Set by a call in this process, which counts more than what storage still says. */
  private switched: boolean | undefined;
  private readonly lastAt = new Map<string, number>();

  constructor(private readonly deps: GateDeps) {
    const groups = deps.enabled === false ? [] : (deps.events ?? AutomaticEvent.standard);
    this.configured = new Set(
      GROUPS.filter((group) => groups.includes(group)).flatMap((group) => [...NAMES[group]])
    );
  }

  /** Whether `configure()` asked for this group, whatever the other switches say. */
  configures(group: AutomaticEvent): boolean {
    return NAMES[group].some((name) => this.configured.has(name));
  }

  /**
   * Reads what was remembered, once. Never rejects: a secure store cannot be
   * read while the phone is locked, so a read that failed is tried again by the
   * next call.
   */
  load(): Promise<void> {
    this.loading ??= inTurn(() => this.read()).catch(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  /** Whether `name` may be recorded and sent right now. */
  allows(name: string): boolean {
    if (!this.state || !this.supported || !this.configured.has(name)) return false;
    const { off, server = [] } = this.state;
    if (this.switched === undefined ? off : !this.switched) return false;
    if (server.includes(EVERYTHING) || server.includes(name)) return false;
    return !PARTS.includes(name) || this.allows(SESSIONS);
  }

  /** Whether it is certain what is allowed. It is not before `load` is done, or when storage did not answer. */
  get isKnown(): boolean {
    return this.state !== undefined || this.switched === false;
  }

  /** Whether `name` is certainly not allowed, and not just unknown because storage could not be read. */
  forbids(name: string): boolean {
    return this.isKnown && !this.allows(name);
  }

  /**
   * Whether to record one more `name`, which then counts toward its limits. An
   * open has a `sighting` as well. One that may be old counts only when its mark
   * is new. None counts when the mark cannot be stored: one that is missing is
   * better than one that counts at every launch.
   */
  async admit(name: AutomaticEventName, at: number, sighting?: Sighting): Promise<boolean> {
    await this.load();
    const { state } = this;
    if (!state || this.stopped || !this.allows(name)) return false;
    if (sighting && !remember(state, sighting.mark) && sighting.mayBeOld) return false;
    const counts = this.count(state, name, at);
    const stored = (counts || sighting !== undefined) && (await this.save());
    return counts && (stored || sighting === undefined);
  }

  /**
   * Whether an open of this `name` from before may be missing from the list: it
   * was off when that came, or a version of the SDK ran here that keeps none.
   * Holds for the whole launch.
   */
  mayLack(name: AutomaticEventName): boolean {
    return this.lacking.includes(name);
  }

  /**
   * Everything that opened the app until now and could be seen again is known,
   * for the names that are on. From the next launch on the list lacks nothing.
   */
  async keepOpens(): Promise<void> {
    if (!this.state || this.stopped) return;
    this.state.kept = OPENS.filter((name) => this.allows(name));
    if (this.state.kept.join() !== this.storedKept) await this.save();
  }

  /** Whether the notification or link behind `mark` is known, from this launch or an earlier one. */
  knows(mark: string): boolean {
    return this.state?.seen?.includes(mark) === true;
  }

  /** From now on it is known, without being counted. */
  async note(mark: string): Promise<void> {
    if (this.state && !this.stopped && remember(this.state, mark)) await this.save();
  }

  /**
   * The app was started with the link behind `mark`, or without one. Links from
   * before are forgotten, so that somebody who opens the same one again counts.
   */
  async startedWith(mark?: string): Promise<void> {
    if (!this.state || this.stopped) return;
    const { seen = [] } = this.state;
    const left = seen.filter((known) => known === mark || !known.startsWith(LINK_MARK));
    if (left.length === seen.length) return;
    this.state.seen = left;
    await this.save();
  }

  /** The switch at run time. Holds from this moment; resolves once it is stored. Never rejects. */
  async setEnabled(enabled: boolean): Promise<void> {
    this.switched = enabled;
    // Reading first keeps the rest of what was remembered.
    void this.load();
    this.dropKept();
    await this.save();
  }

  /**
   * The `automaticOff` of an answer. Resolves with whether anything changed. An
   * answer without the list changes nothing, an empty one switches everything
   * back on.
   */
  async serverSaid(list: unknown): Promise<boolean> {
    if (!Array.isArray(list)) return false;
    await this.load();
    // What could not be read must not be written over: it may be a no. The
    // server says it again with every answer.
    if (!this.state) return false;
    // Our own order and only names we know: easy to compare, and it stays small.
    const next = [EVERYTHING, ...SWITCHES].filter((name) => list.includes(name));
    if (next.join() === (this.state.server ?? []).join()) return false;
    this.state.server = next;
    this.dropKept();
    await this.save();
    return true;
  }

  /** Another client takes over: this gate admits and writes nothing from here on. */
  stop(): void {
    this.stopped = true;
  }

  /** Whether one more is within the limits, and then counts it. */
  private count(state: GateState, name: AutomaticEventName, at: number): boolean {
    if (COUNTED_ONCE.includes(name)) {
      const last = this.lastAt.get(name);
      if (last !== undefined && Math.abs(at - last) < COUNTED_ONCE_MS) return false;
    }
    const day = utcDay(this.deps.now());
    if (state.day !== day) {
      state.day = day;
      state.counts = {};
    }
    const counts = (state.counts ??= {});
    const count = counts[name] ?? 0;
    if (count >= MAX_PER_DAY) return false;
    counts[name] = count + 1;
    this.lastAt.set(name, at);
    return true;
  }

  private async read(): Promise<void> {
    const { storage } = this.deps;
    const [raw, supported] = await Promise.all([
      storage.getItem(GATE_KEY),
      this.deps.supported(),
    ]);
    const state = decode(raw);
    this.storedKept = state.kept?.join();
    if (!state.kept && OPENS.some((name) => this.configured.has(name))) {
      const isNew = raw === null && (await storage.getItem(LAST_OPEN_KEY)) === null;
      state.kept = isNew ? [...OPENS] : [];
    }
    this.lacking = OPENS.filter((name) => !state.kept?.includes(name));
    this.state = state;
    this.supported = supported;
    if (this.dropKept()) void this.save(); // its turn is after this one
  }

  /** From now on nobody notes what comes under the names that are off. Returns whether there is one. */
  private dropKept(): boolean {
    const { state } = this;
    const kept = state?.kept?.filter((name) => this.allows(name));
    if (!state || !kept || kept.length === state.kept?.length) return false;
    state.kept = kept;
    return true;
  }

  /** Writes the state as it is when its turn comes. Returns whether that worked. */
  private async save(): Promise<boolean> {
    if (this.stopped) return false;
    try {
      await inTurn(async () => {
        const { off, server = [], day, counts = {}, seen = [], kept } = this.state ?? {};
        await this.deps.storage.setItem(
          GATE_KEY,
          JSON.stringify({
            ...((this.switched === undefined ? off : !this.switched) ? { off: true } : {}),
            ...(server.length > 0 ? { server } : {}),
            ...(Object.keys(counts).length > 0 ? { day, counts } : {}),
            ...(seen.length > 0 ? { seen } : {}),
            ...(kept ? { kept } : {}),
          })
        );
        this.storedKept = kept?.join();
      });
      return true;
    } catch {
      // storage failed: it holds for this launch at least
      return false;
    }
  }
}

/** How an open is recognized when it is seen once more, after a reload of JavaScript for example. */
export interface Sighting {
  mark: string;
  /** Nobody can tell whether it happened just now. */
  mayBeOld: boolean;
}

const LINK_MARK = 'l';
const NOTIFICATION_MARK = 'n';

/** What is remembered of a notification or a link: a short number in its place, so that neither is kept. */
export function markOf(kind: 'link' | 'notification', id: string): string {
  return (kind === 'link' ? LINK_MARK : NOTIFICATION_MARK) + fnv1a(id).toString(36);
}

/** Notes the mark as the latest one. Returns whether it is new. */
function remember(state: GateState, mark: string): boolean {
  const { seen = [] } = state;
  const others = seen.filter((known) => known !== mark);
  state.seen = [...others, mark].slice(-MAX_SEEN);
  return others.length === seen.length;
}

function decode(raw: string | null): GateState {
  try {
    const parsed = JSON.parse(raw ?? '{}') as GateState | null;
    if (!parsed || typeof parsed !== 'object') return {};
    const { off, server, day, counts, seen, kept } = parsed;
    return {
      off: off === true,
      server: texts(server),
      ...(typeof day === 'string' && counts && typeof counts === 'object' ? { day, counts } : {}),
      seen: texts(seen),
      ...(Array.isArray(kept) ? { kept: texts(kept) } : {}),
    };
  } catch {
    return {};
  }
}

function texts(stored: unknown): string[] {
  return Array.isArray(stored) ? stored.filter((text) => typeof text === 'string') : [];
}
