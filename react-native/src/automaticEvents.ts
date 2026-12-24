/**
 * The events the SDK records by itself: their names, the groups an app can
 * switch on and off, and the gate that decides for each one whether it is
 * recorded. The contract for all three SDKs is docs/automatic-events.md.
 */
import { utcDay } from './churnSurvey';
import type { StorageAdapter } from './types';

/** A group of automatic events, switched on and off together. */
export type AutomaticEvent =
  | 'reviewPrompt'
  | 'sessions'
  | 'permissions'
  | 'purchases'
  | 'manageSubscription'
  | 'sharing'
  | 'screenshots';

/** In a list of switches: the daily session totals, which are not an event. */
export const SESSIONS = 'rh_session';
/** In the server's list of switches: every automatic event. */
const EVERYTHING = '*';

const NAMES = {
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
} as const satisfies Record<AutomaticEvent, readonly string[]>;

/** Everything that can be switched: the event names and `rh_session`. */
export type AutomaticSwitch = (typeof NAMES)[AutomaticEvent][number];
/** The events. `track` refuses these names; only the SDK itself uses them. */
export type AutomaticEventName = Exclude<AutomaticSwitch, typeof SESSIONS>;

/** What the native module looks out for. Sessions and purchases are followed in JavaScript. */
export const CAPTURED: readonly AutomaticEventName[] = [
  ...NAMES.reviewPrompt,
  ...NAMES.permissions,
  ...NAMES.manageSubscription,
  ...NAMES.sharing,
  ...NAMES.screenshots,
];

const GROUPS = Object.keys(NAMES) as AutomaticEvent[];
const SWITCHES: readonly AutomaticSwitch[] = GROUPS.flatMap((group) => [...NAMES[group]]);

export const AutomaticEvent: { readonly standard: readonly AutomaticEvent[] } = {
  /**
   * What is recorded unless `automaticEvents` in `configure()` says otherwise:
   * today every group. A group added later can start outside this list.
   */
  standard: Object.freeze([...GROUPS]),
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

const GATE_KEY = 'rh_auto_events';
/** At most this many of one name per install and UTC day. */
const MAX_PER_DAY = 50;
/** The same link opened twice, or seen by the SDK and reported by the app too. */
const COUNTED_ONCE: readonly AutomaticEventName[] = [
  'rh_manage_subscription_opened',
  'rh_review_page_opened',
];
const COUNTED_ONCE_MS = 5000;

/** What is remembered across launches, in one small value. */
interface GateState {
  /** The app called `setAutomaticEventsEnabled(false)`. */
  off?: boolean;
  /** The last `automaticOff` the server sent, without names this version does not know. */
  server?: string[];
  /** The UTC day `counts` belongs to. */
  day?: string;
  counts?: Record<string, number>;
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
 * Every read and write of what automatic events remember, one after the other.
 * Shared by all clients: `configure()` can run again while a choice made a
 * moment ago is still being written, and the new gate must not read past it.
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
    return !server.includes(EVERYTHING) && !server.includes(name);
  }

  /** Whether `name` is certainly not allowed, and not just unknown because storage could not be read. */
  forbids(name: string): boolean {
    return (this.state !== undefined || this.switched === false) && !this.allows(name);
  }

  /** Whether to record one more `name`, which then counts toward its limits. */
  async admit(name: AutomaticEventName, at: number): Promise<boolean> {
    await this.load();
    const { state } = this;
    if (!state || this.stopped || !this.allows(name)) return false;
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
    await this.save();
    return true;
  }

  /** The switch at run time. Holds from this moment; resolves once it is stored. Never rejects. */
  setEnabled(enabled: boolean): Promise<void> {
    this.switched = enabled;
    // Reading first keeps the rest of what was remembered.
    void this.load();
    return this.save();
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
    await this.save();
    return true;
  }

  /** Another client takes over: this gate admits and writes nothing from here on. */
  stop(): void {
    this.stopped = true;
  }

  private async read(): Promise<void> {
    const [raw, supported] = await Promise.all([
      this.deps.storage.getItem(GATE_KEY),
      this.deps.supported(),
    ]);
    this.state = decode(raw);
    this.supported = supported;
  }

  /** Writes the state as it is when its turn comes. */
  private async save(): Promise<void> {
    if (this.stopped) return;
    try {
      await inTurn(() => {
        const { off, server = [], day, counts = {} } = this.state ?? {};
        return this.deps.storage.setItem(
          GATE_KEY,
          JSON.stringify({
            ...((this.switched === undefined ? off : !this.switched) ? { off: true } : {}),
            ...(server.length > 0 ? { server } : {}),
            ...(Object.keys(counts).length > 0 ? { day, counts } : {}),
          })
        );
      });
    } catch {
      // storage failed: it holds for this launch at least
    }
  }
}

function decode(raw: string | null): GateState {
  try {
    const parsed = JSON.parse(raw ?? '{}') as GateState | null;
    if (!parsed || typeof parsed !== 'object') return {};
    const { off, server, day, counts } = parsed;
    return {
      off: off === true,
      server: Array.isArray(server) ? server.filter((name) => typeof name === 'string') : [],
      ...(typeof day === 'string' && counts && typeof counts === 'object' ? { day, counts } : {}),
    };
  } catch {
    return {};
  }
}
