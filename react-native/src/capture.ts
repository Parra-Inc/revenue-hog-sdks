/**
 * The automatic events only native code can see: the rating prompt, answers to
 * permission questions, the share sheet, links to the App Store and
 * screenshots. The native module watches the system with the same code as the
 * Swift and Kotlin SDKs (ios/Capture and android/.../capture) and sends what it
 * sees as device events. This file switches it on and off. It also keeps the
 * permission statuses the module compares with, so nothing is stored natively.
 *
 * On Android the module also says when the app is left and when it comes back,
 * because AppState calls a purchase sheet or a permission question leaving.
 */
import type { AttestModule } from './attestation';
import {
  CAPTURED,
  inTurn,
  SESSIONS,
  type AutomaticEventGate,
  type AutomaticEventName,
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
const STATUSES_KEY = 'rh_permission_statuses';

export interface CaptureDeps {
  module: () => AttestModule | undefined;
  events: () => DeviceEvents | undefined;
  storage: StorageAdapter;
  gate: AutomaticEventGate;
  /** `enableMethodWrapping` in configure(). */
  methodWrapping: boolean;
  log: Logger;
  report: (name: AutomaticEventName, properties: EventProperties | undefined, at: number) => void;
  /** Whether the module is asked about the app too, while sessions are counted. On Android. */
  followApp: boolean;
  /** The app is `active` or in the `background` since `at`, which can be a while ago. */
  moved: (state: string, at: number) => void;
}

export class NativeCapture {
  /** The names the native module watches for right now. */
  private watching: readonly AutomaticSwitch[] = [];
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
    if (this.watching.length === 0) return;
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
    // Compared with statuses from before a pause, old answers would look new.
    if (gate.forbids(PERMISSION_ANSWERED)) await this.forgetStatuses();
    const names: AutomaticSwitch[] = CAPTURED.filter((name) => gate.allows(name));
    if (this.deps.followApp && gate.allows(SESSIONS)) names.push(SESSIONS);
    if (names.join() === this.watching.join()) return;
    if (names.length === 0) {
      this.rest();
      return;
    }
    const statuses = names.includes(PERMISSION_ANSWERED)
      ? await inTurn(() => storage.getItem(STATUSES_KEY))
      : null;
    if (this.stopped) return;
    if (this.listening.length === 0) this.listen(events);
    native.startAutomaticEvents(names, this.deps.methodWrapping, statuses ?? '');
    this.watching = names;
    if (!names.includes(SESSIONS)) this.hearsApp = false;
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
      const { name, properties, at } = payload as {
        name: AutomaticEventName;
        properties?: EventProperties;
        at: number;
      };
      if (CAPTURED.includes(name)) this.deps.report(name, properties, at);
    });
    on(STATUSES_EVENT, (statuses) => {
      if (typeof statuses !== 'string' || !this.deps.gate.allows(PERMISSION_ANSWERED)) return;
      this.mayHoldStatuses = true;
      void inTurn(() => this.deps.storage.setItem(STATUSES_KEY, statuses)).catch(() => undefined);
    });
    on(APP_STATE_EVENT, (payload) => {
      if (!this.watching.includes(SESSIONS)) return; // sent just before it was stopped
      const { state, at } = payload as { state: string; at: number };
      this.hearsApp = true;
      this.deps.moved(state, at);
    });
  }

  private rest(): void {
    this.listening.forEach((stopListening) => stopListening());
    this.listening = [];
    this.hearsApp = false;
    if (this.watching.length === 0) return;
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
