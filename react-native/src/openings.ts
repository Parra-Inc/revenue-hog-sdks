/**
 * What opened the app: a notification or a link (see "Notifications" and
 * "Links" in docs/automatic-events.md). Neither tells the whole story. The
 * library of the notifications answers when it is asked, but nobody says that
 * there is something new, and a link does not say who followed it. So the SDK
 * looks whenever the app becomes active and once more a moment later, and a
 * link waits that long to see whether a notification brought it. On Android the
 * native module says what it saw in the intents, where there is one.
 */
import {
  markOf,
  OPENS,
  type AutomaticEventGate,
  type AutomaticEventName,
  type Sighting,
} from './automaticEvents';
import type { NativeCapture, Seen } from './capture';
import { Echoes } from './echoes';
import { readLink, shortLink, type ShortLink } from './links';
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
  /** Given to one that can be seen again, after a reload for example. */
  sighting?: Sighting;
  short?: ShortLink;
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
  /** When each of them was switched on again last. */
  onSince: Map<string, number>;
}

export function newOpeningProcess(): OpeningProcess {
  return {
    presence: new Presence(),
    echoes: new Echoes(),
    waiting: [],
    off: new Set(),
    onSince: new Map(),
  };
}

const thisProcess = newOpeningProcess();

export interface OpeningsDeps {
  gate: AutomaticEventGate;
  now: () => number;
  log: Logger;
  os: 'ios' | 'android';
  native: Pick<NativeCapture, 'followsApp' | 'followsOpens' | 'isReload' | 'isBrowser'>;
  /**
   * The `sighting` tells whether it is known already, and `short` which short
   * link it was, if it looks like one.
   */
  record: (
    name: AutomaticEventName,
    properties: EventProperties,
    at: number,
    sighting?: Sighting,
    short?: ShortLink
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
    if (!this.deps.gate.configures('links') || this.deps.native.followsOpens) return;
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

  /** The app is `active`, `inactive` or in the `background`. */
  appState(state: string): void {
    const { native, now, os } = this.deps;
    // Without the native module Android's AppState calls a pause leaving. The time is
    // that of JavaScript, because one that is busy hears of a link late as well.
    this.process.presence.appState(state, now(), os === 'android' && !native.followsApp);
    // JavaScript may never run again, so nothing waits any longer. And nothing else
    // tells of a banner that was tapped while the app was in front.
    if (state === 'background') void this.look(true);
  }

  /** AppState says `active`. Looks for what brought the app to the front. */
  becameActive(): Promise<void> {
    if (this.isWanted) this.lookAgainSoon();
    return this.look(false);
  }

  /** The app says that a notification opened it, a push from a server or not, and by one of its buttons or not. */
  notificationOpened(remote?: boolean, button?: boolean): Promise<void> {
    const at = this.deps.now();
    const cold = this.isCold(at);
    return this.run(async () => {
      this.process.opened = { at, cold };
      const { gate, record } = this.deps;
      await gate.load();
      if (!gate.allows(NOTIFICATION)) return;
      // The library may have it as well, and knows more about it.
      await this.lookForTap(at, cold);
      if (this.process.echoes.echoOf(NOTIFICATION, 'app', at)) return;
      record(
        NOTIFICATION,
        {
          cold,
          ...(typeof button === 'boolean' ? { button } : {}),
          ...(typeof remote === 'boolean' ? { remote } : {}),
        },
        at
      );
    });
  }

  /** The native module on Android saw what opened the app, which can be a while ago. */
  seen({ name, properties = {}, at, id = '', mayBeOld = false, isPast }: Seen): Promise<void> {
    return this.run(async () => {
      const { gate } = this.deps;
      const sighting = { mark: markOf(name === LINK ? 'link' : 'notification', id), mayBeOld };
      if (isPast || at < (this.process.onSince.get(name) ?? 0)) await gate.note(sighting.mark);
      else if (name !== LINK) await this.tapped(properties, at, sighting);
      else if (this.isOld(LINK, sighting, properties)) await gate.note(sighting.mark);
      else {
        // The ID is that of the task, a space and the address.
        const short = this.short(id.slice(id.indexOf(' ') + 1));
        await this.expect({ properties, at, sighting, short });
      }
    });
  }

  /** People left for a page or another app that this one opened. */
  leftForLink(at: number): void {
    this.process.leftForLinkAt = at;
  }

  /** The switches changed. What came while something was off stays uncounted. */
  switched(): Promise<void> {
    const { gate, now } = this.deps;
    const { off, onSince } = this.process;
    if (off.size === 0 && !OPENS.some((name) => gate.forbids(name))) return Promise.resolve();
    for (const name of off) if (!gate.forbids(name)) onSince.set(name, now());
    this.followSwitches();
    // By then it is known what came until now, and the next launch recognizes it.
    if (this.isWanted) this.lookAgainSoon();
    return this.look(false);
  }

  /** What arrives now opens the app for the first time since its process began. */
  private isCold(at: number): boolean {
    return this.process.presence.isCold(at) && this.deps.native.isReload !== true;
  }

  /** Keeps `off` up to date. What is on again leaves it with the next look. */
  private followSwitches(): void {
    const { gate, native } = this.deps;
    for (const name of OPENS) if (gate.forbids(name)) this.turnedOff(name);
    // The native module tells of links, so nobody looks for one.
    if (native.followsOpens && !gate.forbids(LINK)) this.process.off.delete(LINK);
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
      OPENS.forEach((name) => this.turnedOff(name));
      return Promise.resolve();
    }
    // Taken now, because the work before it can take a while.
    const at = this.deps.now();
    const cold = this.isCold(at);
    if (isLast) this.clearTimer();
    return this.run(async () => {
      const { gate } = this.deps;
      await gate.load();
      this.followSwitches();
      await this.lookForTap(at, cold);
      // Android without an activity, up to React Native 0.76: one call may wait
      // for it, and the next one is refused. That would be the app's own.
      if (this.process.presence.isInFront) {
        this.lookForStart(at);
        // By now the native module has told what it knows.
        if (isLast) await gate.keepOpens();
      }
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
    if (!this.deps.gate.allows(name)) return 'off';
    return this.process.off.delete(name) ? 'note' : 'count';
  }

  /**
   * Whether it opened the app some other time. An activity on Android keeps the
   * link or the push it was made with, also when the system ends the app or
   * updates it. In the first launch after an update from a version that kept no
   * marks, or after one in which this was off, nobody can tell an old one from
   * a new one, and then neither counts.
   */
  private isOld(
    name: AutomaticEventName,
    { mark, mayBeOld }: Sighting,
    { cold }: EventProperties
  ): boolean {
    const { gate, os } = this.deps;
    if (!mayBeOld) return false;
    return gate.knows(mark) || (os === 'android' && cold === true && gate.mayLack(name));
  }

  private async lookForTap(at: number, cold: boolean): Promise<void> {
    const { gate } = this.deps;
    const mode = this.mode(NOTIFICATION);
    if (mode === 'off') return;
    const tap = await lastTap();
    if (!tap) return;
    const mark = markOf('notification', tap.id);
    if (mode === 'note') return gate.note(mark);
    if (mark === this.lastTap) return;
    const { button, remote } = tap;
    const isOpen = button === undefined || (await opensApp(button));
    if (this.stopped) return;
    const properties = {
      cold,
      button: button !== undefined,
      ...(remote === undefined ? {} : { remote }),
    };
    // The library gives the same answer until there is another one.
    await this.tapped(properties, at, { mark, mayBeOld: true }, isOpen);
  }

  /**
   * Somebody tapped a notification. When Firebase showed it by itself, both the
   * library and the native module can tell. They give it the same mark and say
   * the same about it, so the first word counts.
   */
  private async tapped(
    properties: EventProperties,
    at: number,
    sighting: Sighting,
    isOpen = true
  ): Promise<void> {
    const { gate, now, record } = this.deps;
    const { mark } = sighting;
    if (mark === this.lastTap) return;
    this.lastTap = mark;
    // Also for one from before a reload, because the app may report that again as well.
    const isEcho = this.process.echoes.echoOf(NOTIFICATION, 'sdk', now()) !== undefined;
    if (isEcho || !isOpen || this.isOld(NOTIFICATION, sighting, properties)) return gate.note(mark);
    this.process.opened = { at, cold: properties.cold === true };
    record(NOTIFICATION, properties, at, sighting);
  }

  /** Asks for the link that started the app. Android answers when there is an activity, so nobody waits for it. */
  private lookForStart(at: number): void {
    const { native } = this.deps;
    if (this.startIsRead || native.followsOpens) return;
    const mode = this.mode(LINK);
    if (mode === 'off') return;
    this.startIsRead = true;
    // It has been asked for before after a second configure(), and after a reload.
    const mayBeOld = this.process.start !== undefined || native.isReload !== false;
    this.process.start ??= askForStart();
    void this.process.start.then((address) =>
      this.run(() => this.startedWith(address, at, mayBeOld, mode === 'note'))
    );
  }

  private async startedWith(
    address: string | null | undefined,
    at: number,
    mayBeOld: boolean,
    onlyNote: boolean
  ): Promise<void> {
    const { gate } = this.deps;
    if (address === undefined) return; // nobody knows
    const properties = address ? this.read(address, true) : undefined;
    if (!properties) return gate.startedWith();
    const sighting = { mark: markOf('link', address!), mayBeOld };
    const isNews = !onlyNote && !this.isOld(LINK, sighting, properties);
    await gate.startedWith(sighting.mark);
    if (isNews) await this.expect({ properties, at, sighting, short: this.short(address!) });
    else await gate.note(sighting.mark);
  }

  /** A link arrived while JavaScript was running. */
  private linkArrived(address: unknown): void {
    const { gate, now, os } = this.deps;
    const { presence } = this.process;
    const at = now();
    const cold = this.isCold(at);
    const isInUse = presence.isInUse(at);
    void this.run(async () => {
      await gate.load();
      if (typeof address !== 'string' || !gate.allows(LINK)) return;
      const properties = this.read(address, cold);
      if (!properties) return;
      // Many apps hand it to their activity, and then it looks like the link that started the app.
      if (os === 'android') await gate.note(markOf('link', address));
      if (!isInUse) await this.expect({ properties, at, short: this.short(address) });
    });
  }

  /** What is sent about a link, or undefined for one that nobody followed. */
  private read(address: string, cold: boolean): EventProperties | undefined {
    const { native, os } = this.deps;
    const link = readLink(address);
    if (!link) return undefined;
    const { host, ...rest } = link;
    // In a browser the rest would tell where people go.
    if (rest.kind === 'web' && native.isBrowser) return { cold, kind: rest.kind };
    // Only native code knows which domains an Android app calls its own.
    return { cold, ...rest, ...(host && os === 'ios' ? { host } : {}) };
  }

  /** A browser gets every address there is, and those are nobody's short links. */
  private short(address: string): ShortLink | undefined {
    return this.deps.native.isBrowser ? undefined : shortLink(address);
  }

  private async expect(link: WaitingLink): Promise<void> {
    if (this.isExplained(link)) return this.settle(link);
    this.process.waiting.push(link);
    if (this.timer === undefined) this.lookAgainSoon();
  }

  private async settle(link: WaitingLink): Promise<void> {
    const { gate, record } = this.deps;
    const { properties, at, sighting, short } = link;
    if (!this.isExplained(link)) record(LINK, properties, at, sighting, short);
    else if (sighting) await gate.note(sighting.mark);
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
