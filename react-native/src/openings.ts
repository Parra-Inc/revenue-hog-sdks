/**
 * What opened the app: a notification or a link (see "Notifications" and
 * "Links" in docs/automatic-events.md). Neither tells the whole story. The
 * library of the notifications answers when it is asked, but nobody says that
 * there is something new, and a link does not say who followed it. So the SDK
 * looks whenever the app becomes active and once more a moment later, and a
 * link waits that long to see whether a notification brought it.
 */
import { markOf, type AutomaticEventGate, type AutomaticEventName } from './automaticEvents';
import { Echoes } from './echoes';
import { readLink } from './links';
import type { Logger } from './logger';
import { lastTap, opensApp } from './notifications';
import { Presence } from './presence';
import { linking, removing } from './reactNative';
import type { EventProperties } from './types';

const NOTIFICATION = 'rh_notification_opened';
const LINK = 'rh_opened_from_link';

/** The library can hear of a tap a moment after the app became active. */
const LOOK_AGAIN_MS = 1000;
/** A link this close to a tap on a notification belongs to the notification. */
const SAME_OPEN_MS = 5000;
/** Somebody who left the app for a page can come back with a link from there. */
const WAY_BACK_MS = 600_000;

/** A link that brought the app to the front, until it is clear that nothing else did. */
interface WaitingLink {
  properties: EventProperties;
  at: number;
  /** Given to the link that started the app, because it is found again after a reload. */
  mark?: string;
}

/** What belongs to the process and not to one `configure()`: calling that again opens nothing. */
export interface OpeningProcess {
  presence: Presence;
  echoes: Echoes;
  /** The link that started the app. React Native gives the same answer as long as the process lives. */
  start?: Promise<string | null | undefined>;
  waiting: WaitingLink[];
  /** When a notification opened the app last, and whether it started it. */
  opened?: { at: number; cold: boolean };
  /** When people last left for a page or another app that this one opened. */
  leftForLinkAt?: number;
  /** What was off at the last look. What came until it is on again is never counted. */
  off: Set<AutomaticEventName>;
  /** When something was switched on again last. */
  onSince: number;
}

export function newOpeningProcess(): OpeningProcess {
  return {
    presence: new Presence(),
    echoes: new Echoes(),
    waiting: [],
    off: new Set(),
    onSince: 0,
  };
}

const thisProcess = newOpeningProcess();

export interface OpeningsDeps {
  gate: AutomaticEventGate;
  now: () => number;
  log: Logger;
  os: 'ios' | 'android';
  /** Whether the native module tells about links. JavaScript does not look for them then. */
  followsLinks: () => boolean;
  /** One with a `mark` counts once, whatever happens to JavaScript in between. */
  record: (
    name: AutomaticEventName,
    properties: EventProperties,
    at: number,
    mark?: string
  ) => void;
  process?: OpeningProcess;
}

export class Openings {
  private readonly process: OpeningProcess;
  private readonly isWanted: boolean;
  /** The tap this client has dealt with last. */
  private lastTap: string | undefined;
  private startIsRead = false;
  private stopListening: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private work: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: OpeningsDeps) {
    this.process = deps.process ?? thisProcess;
    this.isWanted = deps.gate.configures('notifications') || deps.gate.configures('links');
  }

  /** Hears the links that arrive from now on. */
  start(): void {
    if (!this.deps.gate.configures('links') || this.deps.followsLinks()) return;
    try {
      this.stopListening = removing(
        linking()?.addEventListener?.('url', (event) => this.linkArrived(event?.url))
      );
    } catch {
      // the app has to do without
    }
  }

  /** Another client takes over, and with it the links that still wait. */
  stop(): void {
    this.stopped = true;
    this.stopListening?.();
    this.clearTimer();
  }

  /** The app is `active`, `inactive` or in the `background` since `at`. */
  appState(state: string, at: number): void {
    this.process.presence.appState(state, at);
    // JavaScript may never run again, so nothing waits any longer. And nothing else
    // tells of a banner that was tapped while the app was in front.
    if (state === 'background') void this.look(true);
  }

  /** AppState says `active`. Looks for what brought the app to the front. */
  becameActive(): Promise<void> {
    if (this.isWanted) this.lookAgainSoon();
    return this.look(false);
  }

  /** The app says that a notification opened it. */
  notificationOpened(remote?: boolean): Promise<void> {
    const at = this.deps.now();
    const cold = this.process.presence.isCold(at);
    return this.run(async () => {
      this.process.opened = { at, cold };
      const { gate, record } = this.deps;
      await gate.load();
      if (!gate.allows(NOTIFICATION)) return;
      // The library may have it as well, and knows more about it.
      await this.lookForTap(at, cold);
      if (this.process.echoes.isEcho(NOTIFICATION, 'app', at)) return;
      record(NOTIFICATION, { cold, ...(typeof remote === 'boolean' ? { remote } : {}) }, at);
    });
  }

  /** The native module saw a link that opened the app, which can be a while ago. */
  openedFromLink(properties: EventProperties, at: number): Promise<void> {
    return this.run(async () => {
      if (at >= this.process.onSince) await this.expect({ properties, at });
    });
  }

  /** People left for a page or another app that this one opened. */
  leftForLink(at: number): void {
    this.process.leftForLinkAt = at;
  }

  /** The switches changed. What came while something was off stays uncounted. */
  switched(): Promise<void> {
    const { gate, now } = this.deps;
    if (gate.forbids(NOTIFICATION)) this.turnedOff(NOTIFICATION);
    if (gate.forbids(LINK)) this.turnedOff(LINK);
    if (this.process.off.size === 0) return Promise.resolve();
    this.process.onSince = now();
    return this.look(false);
  }

  private turnedOff(name: AutomaticEventName): void {
    this.process.off.add(name);
    if (name !== LINK) return;
    this.process.waiting = [];
    this.startIsRead = false;
  }

  /** The last look also decides about the links that wait. */
  private look(isLast: boolean): Promise<void> {
    if (!this.isWanted) {
      this.turnedOff(NOTIFICATION);
      this.turnedOff(LINK);
      return Promise.resolve();
    }
    // Taken now, because the work before it can take a while.
    const at = this.deps.now();
    const cold = this.process.presence.isCold(at);
    if (isLast) this.clearTimer();
    return this.run(async () => {
      await this.deps.gate.load();
      await this.lookForTap(at, cold);
      this.lookForStart(at);
      if (isLast) for (const link of this.process.waiting.splice(0)) await this.settle(link);
    });
  }

  private lookAgainSoon(): void {
    this.clearTimer();
    this.timer = setTimeout(() => void this.look(true), LOOK_AGAIN_MS);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** What to do with something new: count it, only note it, or not even look. */
  private mode(name: AutomaticEventName): 'count' | 'note' | 'off' {
    const { gate } = this.deps;
    if (gate.forbids(name)) this.turnedOff(name);
    if (!gate.allows(name)) return 'off';
    return this.process.off.delete(name) ? 'note' : 'count';
  }

  private async lookForTap(at: number, cold: boolean): Promise<void> {
    const { gate, record } = this.deps;
    const mode = this.mode(NOTIFICATION);
    if (mode === 'off') return;
    const tap = await lastTap();
    if (!tap) return;
    const mark = markOf('notification', tap.id);
    if (mode === 'note') return gate.note(mark);
    if (mark === this.lastTap) return;
    const isButton = tap.button !== undefined;
    const opened = tap.button === undefined || (await opensApp(tap.button));
    if (this.stopped) return;
    this.lastTap = mark;
    // Also for one from before a reload, because the app may report that again as well.
    const isEcho = this.process.echoes.isEcho(NOTIFICATION, 'sdk', at);
    if (gate.knows(mark)) return;
    if (isEcho || !opened) return gate.note(mark);
    this.process.opened = { at, cold };
    const { remote } = tap;
    record(
      NOTIFICATION,
      { cold, button: isButton, ...(remote === undefined ? {} : { remote }) },
      at,
      mark
    );
  }

  /** Asks for the link that started the app. Android answers when there is an activity, so nobody waits for it. */
  private lookForStart(at: number): void {
    if (this.startIsRead || this.deps.followsLinks()) return;
    const mode = this.mode(LINK);
    if (mode === 'off') return;
    this.startIsRead = true;
    this.process.start ??= askForStart();
    void this.process.start.then((address) =>
      this.run(() => this.startedWith(address, at, mode === 'note'))
    );
  }

  private async startedWith(
    address: string | null | undefined,
    at: number,
    onlyNote: boolean
  ): Promise<void> {
    const { gate } = this.deps;
    if (address === undefined) return; // nobody knows
    const properties = address ? this.read(address, true) : undefined;
    const mark = properties && markOf('link', address!);
    const isKnown = mark !== undefined && gate.knows(mark);
    await gate.startedWith(mark);
    if (!properties || !mark || isKnown) return;
    if (onlyNote) await gate.note(mark);
    else await this.expect({ properties, at, mark });
  }

  /** A link arrived while JavaScript was running. */
  private linkArrived(address: unknown): void {
    const { gate, now, os } = this.deps;
    const { presence } = this.process;
    const at = now();
    const cold = presence.isCold(at);
    const isInUse = presence.isInUse(at);
    void this.run(async () => {
      await gate.load();
      if (typeof address !== 'string' || !gate.allows(LINK)) return;
      const properties = this.read(address, cold);
      if (!properties) return;
      // Many apps hand it to their activity, and then it looks like the link that started the app.
      if (os === 'android') await gate.note(markOf('link', address));
      if (!isInUse) await this.expect({ properties, at });
    });
  }

  /** What is sent about a link, or undefined for one that nobody followed. */
  private read(address: string, cold: boolean): EventProperties | undefined {
    const link = readLink(address);
    if (!link) return undefined;
    const { host, ...rest } = link;
    // Only native code knows which domains an Android app calls its own.
    return { cold, ...rest, ...(host && this.deps.os === 'ios' ? { host } : {}) };
  }

  private async expect(link: WaitingLink): Promise<void> {
    if (this.isExplained(link)) return this.settle(link);
    this.process.waiting.push(link);
    if (this.timer === undefined) this.lookAgainSoon();
  }

  private async settle(link: WaitingLink): Promise<void> {
    const { gate, record } = this.deps;
    if (!this.isExplained(link)) record(LINK, link.properties, link.at, link.mark);
    else if (link.mark) await gate.note(link.mark);
  }

  /** Whether a notification brought the link, or it is the way back from a page the app opened. */
  private isExplained({ properties, at }: WaitingLink): boolean {
    const { opened, leftForLinkAt } = this.process;
    // An app is started once, however long its JavaScript took to load.
    if (opened?.cold && properties.cold) return true;
    if (opened && Math.abs(at - opened.at) <= SAME_OPEN_MS) return true;
    return leftForLinkAt !== undefined && Math.abs(at - leftForLinkAt) < WAY_BACK_MS;
  }

  /** One thing after the other; never rejects. */
  private run(work: () => Promise<void>): Promise<void> {
    this.work = this.work
      .then(() => (this.stopped ? undefined : work()))
      .catch((e) => {
        this.deps.log.debug(`openings: ${e instanceof Error ? e.message : String(e)}`);
      });
    return this.work;
  }
}

/** Undefined when that did not work. */
async function askForStart(): Promise<string | null | undefined> {
  try {
    return await linking()?.getInitialURL?.();
  } catch {
    return undefined;
  }
}
