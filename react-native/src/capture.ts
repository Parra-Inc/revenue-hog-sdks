/**
 * The automatic events only native code can see: the rating prompt, answers to
 * permission questions, the share sheet, the ways out of the app, sign-ins,
 * widgets, crashes and more. The native module watches the system with the same
 * code as the Swift and Kotlin SDKs (ios/Capture and android/.../capture) and
 * sends what it sees as device events. This file switches it on and off. It also
 * keeps the permission statuses the module compares with. Since 0.12.0 the module
 * remembers a few things by itself, the number of widgets for example, and
 * forgets them when it is told to watch for something else.
 *
 * On Android the module also says when the app is left and when it comes back,
 * because AppState calls a purchase sheet or a permission question leaving. Since
 * 0.12.0 it tells there what opened the app too, a link or a push that Firebase
 * showed: it sees which activity gets it, who sent it, and which domains are the
 * app's own.
 */
import type { AttestModule } from './attestation';
import {
  CAPTURED,
  inTurn,
  SESSIONS,
  type AutomaticEventGate,
  type AutomaticSwitch,
} from './automaticEvents';
import type { Logger } from './logger';
import { removing, type DeviceEvents } from './reactNative';
import type { EventProperties, StorageAdapter } from './types';

/** Device events of the native module, spelled the same in its iOS and Android code. */
export const SEEN_EVENT = 'RevenueHogAutomaticEvent';
export const STATUSES_EVENT = 'RevenueHogPermissionStatuses';
/** Android only. Sent when the app is left or comes back, and once at the start, to say how things stand. */
export const APP_STATE_EVENT = 'RevenueHogAppState';

const PERMISSION_ANSWERED = 'rh_permission_answered';
/** What the module on Android tells about since 0.12.0. */
const OPENS: readonly AutomaticSwitch[] = ['rh_notification_opened', 'rh_opened_from_link'];
const STATUSES_KEY = 'rh_permission_statuses';

/** What the module saw: an event, a part of the session totals, or on Android what opened the app. */
export interface Seen {
  name: AutomaticSwitch;
  properties?: EventProperties;
  at: number;
  /** Of an open: tells it from others, and stays on the device. */
  id?: string;
  /** Of an open: nobody can tell whether it happened just now. */
  mayBeOld?: boolean;
}

export interface CaptureDeps {
  module: () => AttestModule | undefined;
  events: () => DeviceEvents | undefined;
  storage: StorageAdapter;
  gate: AutomaticEventGate;
  /** When `configure()` was called, which is where the time a launch took ends. */
  configuredAt: number;
  /** `enableMethodWrapping` in configure(). */
  methodWrapping: boolean;
  /** `ownPages` in configure(), those that can be sent. */
  ownPages: string[];
  log: Logger;
  report: (seen: Seen) => void;
  /** There the module is also asked when the app is left, while sessions are counted, and what opened it. */
  isAndroid: boolean;
  /** The app is `active` or in the `background` since `at`, which can be a while ago. */
  moved: (state: string, at: number) => void;
}

export class NativeCapture {
  /** The names the native module watches for right now. Undefined until it was told. */
  private watching: readonly AutomaticSwitch[] | undefined;
  private saidConfigured = false;
  /** The module has said how things stand with the app, so it is there and is heard. */
  private hearsApp = false;
  private listening: (() => void)[] = [];
  /** Storage may hold statuses, also ones from an earlier launch. */
  private mayHoldStatuses = true;
  private work: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: CaptureDeps) {}

  /**
   * Starts and stops the native module to match what the gate allows now.
   * Does nothing in Expo Go and in a build made before 0.11.0. Never rejects.
   */
  update(): Promise<void> {
    this.work = this.work
      .then(() => this.follow())
      .catch((e) => {
        this.deps.log.debug(`capture: ${e instanceof Error ? e.message : String(e)}`);
      });
    return this.work;
  }

  /** Whether the module says when the app is left and comes back. Until then, and without it, AppState does. */
  get followsApp(): boolean {
    return this.hearsApp;
  }

  /** Whether the module tells what opened the app. Without it, or before 0.12.0, JavaScript looks for links. */
  get followsOpens(): boolean {
    return this.deps.isAndroid && typeof this.deps.module()?.configured === 'function';
  }

  /** Whether an earlier JavaScript of this process has set the SDK up. Undefined when nobody knows. */
  get isReload(): boolean | undefined {
    try {
      return this.deps.module()?.isReload?.();
    } catch {
      return undefined;
    }
  }

  /** Whether the app opens every web address, like a browser. False when nobody knows. */
  get isBrowser(): boolean {
    try {
      return this.deps.module()?.isBrowser?.() === true;
    } catch {
      return false;
    }
  }

  /** Another client takes over, and starts the module again if it needs it. */
  stop(): void {
    this.stopped = true;
    this.rest();
  }

  /**
   * Android: the app is about to ask Google for the rating prompt. Passed on
   * right away or never: late, a prompt that is up already looks like one that
   * did not come.
   */
  reviewPromptRequested(): void {
    if (!this.watching?.length) return;
    try {
      this.deps.module()?.reviewPromptRequested?.();
    } catch {
      // the prompt matters more than the record of it
    }
  }

  private async follow(): Promise<void> {
    const { gate, storage } = this.deps;
    await gate.load();
    const native = this.deps.module();
    const events = this.deps.events();
    if (typeof native?.startAutomaticEvents !== 'function' || !events?.addListener) return;
    if (!gate.isKnown) return; // storage did not answer, and that is not a no
    // Compared with statuses from before a pause, old answers would look new.
    if (gate.forbids(PERMISSION_ANSWERED)) await this.forgetStatuses();
    const names: AutomaticSwitch[] = CAPTURED.filter((name) => gate.allows(name));
    if (this.followsOpens) names.push(...OPENS.filter((name) => gate.allows(name)));
    if (this.deps.isAndroid && gate.allows(SESSIONS)) names.push(SESSIONS);
    if (names.length === 0 && !native.configured) {
      this.rest(); // before 0.12.0 it has nothing to forget
      return;
    }
    if (names.join() !== this.watching?.join()) {
      const statuses = names.includes(PERMISSION_ANSWERED)
        ? await inTurn(() => storage.getItem(STATUSES_KEY))
        : null;
      if (this.stopped) return;
      if (names.length === 0) this.stopListening();
      else if (this.listening.length === 0) this.listen(events);
      native.setOwnPages?.(this.deps.ownPages);
      native.startAutomaticEvents(names, this.deps.methodWrapping, statuses ?? '');
      this.watching = names;
      if (!names.includes(SESSIONS)) this.hearsApp = false;
    }
    if (this.stopped || this.saidConfigured) return;
    this.saidConfigured = true;
    native.configured?.(this.deps.configuredAt);
  }

  private listen(events: DeviceEvents): void {
    const on = (event: string, heard: (payload: unknown) => void): void => {
      const subscription = events.addListener?.(event, (payload) => {
        try {
          heard(payload);
        } catch {
          // never throw into React Native
        }
      });
      this.listening.push(removing(subscription));
    };
    on(SEEN_EVENT, (payload) => {
      const seen = payload as Seen;
      if (this.watching?.includes(seen.name)) this.deps.report(seen);
    });
    on(STATUSES_EVENT, (statuses) => {
      if (typeof statuses !== 'string' || !this.deps.gate.allows(PERMISSION_ANSWERED)) return;
      this.mayHoldStatuses = true;
      void inTurn(() => this.deps.storage.setItem(STATUSES_KEY, statuses)).catch(() => undefined);
    });
    on(APP_STATE_EVENT, (payload) => {
      if (!this.watching?.includes(SESSIONS)) return; // sent just before it was stopped
      const { state, at } = payload as { state: string; at: number };
      this.hearsApp = true;
      this.deps.moved(state, at);
    });
  }

  private stopListening(): void {
    this.listening.forEach((end) => end());
    this.listening = [];
    this.hearsApp = false;
  }

  private rest(): void {
    this.stopListening();
    if (!this.watching?.length) return;
    this.watching = [];
    try {
      this.deps.module()?.stopAutomaticEvents?.();
    } catch {
      // nobody listens any more, so it does not matter
    }
  }

  private async forgetStatuses(): Promise<void> {
    if (!this.mayHoldStatuses) return;
    const { storage } = this.deps;
    try {
      await inTurn(async () => {
        if ((await storage.getItem(STATUSES_KEY)) !== null) await storage.removeItem(STATUSES_KEY);
      });
      this.mayHoldStatuses = false;
    } catch {
      // the next update tries again
    }
  }
}
