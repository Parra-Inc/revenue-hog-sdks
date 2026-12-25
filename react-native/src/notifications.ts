/**
 * Asks `expo-notifications` which notification was tapped last, in an app that
 * uses it (see "Notifications" in docs/automatic-events.md). It is never more
 * than a question: no listener, because in older versions the first one gets
 * the tap that started the app, and nothing is cleared, because the answer is
 * the app's.
 */
import { withDeadline } from './context';
import { platformOS } from './reactNative';
import { isExpoGo } from './storeLibraries';

/** What is looked at in a tap. Never what the notification says, its data or its category. */
export interface NotificationTap {
  /** Tells this tap from every other one. It stays on the device. */
  id: string;
  /** The button that was used, or undefined for the notification itself. */
  button?: string;
  /** A push from a server, or one the app scheduled itself. Undefined when the library does not know. */
  remote?: boolean;
}

/** Only the parts used here. */
interface ExpoNotifications {
  /** Newer versions. */
  getLastNotificationResponse?: () => unknown;
  /** Older ones. */
  getLastNotificationResponseAsync?: () => Promise<unknown>;
  getNotificationCategoriesAsync?: () => Promise<unknown>;
}

const NO_BUTTON = 'expo.modules.notifications.actions.DEFAULT';
/** Longer than this nobody waits for the library: what the app wants to send waits as well. */
const ANSWER_MS = 2000;

/** The last tap, which the library keeps until somebody clears it. Never rejects. */
export async function lastTap(): Promise<NotificationTap | undefined> {
  try {
    const library = expoNotifications();
    const askNow = library?.getLastNotificationResponse;
    if (askNow) return readTap(askNow());
    const ask = library?.getLastNotificationResponseAsync;
    return ask && readTap(await withDeadline(ask, ANSWER_MS));
  } catch {
    return undefined;
  }
}

/**
 * Whether `button` brings the app to the front. The answer to one that does not
 * stays in the library as well, and hours later somebody opens the app by its
 * icon. The buttons the app has registered tell which is which. One that is not
 * among them, or that is there in both ways, does not count.
 */
export async function opensApp(button: string): Promise<boolean> {
  try {
    const ask = async () => expoNotifications()?.getNotificationCategoriesAsync?.();
    const categories = (await withDeadline(ask, ANSWER_MS)) as {
      actions: { identifier: string; options?: { opensAppToForeground?: boolean } }[];
    }[];
    const found = categories
      .flatMap(({ actions }) => actions)
      .filter(({ identifier }) => identifier === button);
    return found.length > 0 && found.every(({ options }) => options?.opensAppToForeground === true);
  } catch {
    return false;
  }
}

function readTap(response: unknown): NotificationTap | undefined {
  const { actionIdentifier, notification } = (response ?? {}) as {
    actionIdentifier?: unknown;
    notification?: { date?: unknown; request?: { identifier?: unknown; trigger?: unknown } };
  };
  const identifier = notification?.request?.identifier;
  // Some versions make a tap out of any start of the app that brings data along. That one has no ID.
  if (typeof identifier !== 'string' || !identifier) return undefined;
  if (typeof actionIdentifier !== 'string') return undefined;
  const trigger = notification?.request?.trigger;
  const remote = isRemote(trigger);
  return {
    // Firebase's ID never comes twice, and the native module knows the push by it as well.
    id: isFirebases(trigger)
      ? identifier
      : [identifier, notification?.date, actionIdentifier].join('|'),
    ...(actionIdentifier === NO_BUTTON ? {} : { button: actionIdentifier }),
    ...(remote === undefined ? {} : { remote }),
  };
}

function isRemote(trigger: unknown): boolean | undefined {
  if (trigger === null) return false; // the app showed it right away
  const type = (trigger as { type?: unknown } | undefined)?.type;
  return typeof type !== 'string' || type === 'unknown' ? undefined : type === 'push';
}

/** Android: Firebase showed the push by itself. One that the library showed brings its message along. */
function isFirebases(trigger: unknown): boolean {
  const isPush = isRemote(trigger) === true && platformOS() === 'android';
  return isPush && !('remoteMessage' in (trigger as object));
}

/** `expo-notifications`, or undefined when this app, or this build of it, does not have it. */
function expoNotifications(): ExpoNotifications | undefined {
  if (isExpoGo() || !hasNativeCode()) return undefined;
  try {
    return require('expo-notifications') as ExpoNotifications | undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the library's native code is in this build. Without it the library
 * throws as soon as it is loaded, and Metro reports that as a fatal error even
 * inside try/catch. An app gets there when an update over the air brings the
 * library to people whose build is older.
 */
function hasNativeCode(): boolean {
  const { expo } = globalThis as { expo?: { modules?: Record<string, unknown> } };
  const older = expo?.modules?.NativeModulesProxy as
    | { exportedMethods?: Record<string, unknown> }
    | undefined;
  return (
    expo?.modules?.ExpoNotificationsEmitter != null ||
    // On iOS until Expo 52.
    older?.exportedMethods?.ExpoNotificationsEmitter != null
  );
}
