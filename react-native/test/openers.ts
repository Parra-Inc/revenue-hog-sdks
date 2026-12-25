/** Fakes of what tells how the app was opened: `Linking` and `expo-notifications`. */

const never = (what: string) => () => {
  throw new Error(`the SDK must not ${what}`);
};

/** React Native's `Linking`, with the link that started the app. */
export function fakeLinking(start: string | null = null) {
  const listeners = new Set<(event: { url: unknown }) => void>();
  const fake = {
    start,
    /** How often somebody asked for the link that started the app. */
    asked: 0,
    listeners,
    /** A link arrives while the app runs. */
    open: (url: unknown) => listeners.forEach((listener) => listener({ url })),
    module: {
      getInitialURL: async (): Promise<string | null> => {
        fake.asked++;
        return fake.start;
      },
      addEventListener: (type: string, listener: (event: { url: unknown }) => void) => {
        if (type !== 'url') throw new Error(type);
        listeners.add(listener);
        return { remove: () => void listeners.delete(listener) };
      },
    },
  };
  return fake;
}

export const NO_BUTTON = 'expo.modules.notifications.actions.DEFAULT';

interface Tapped {
  id?: string;
  button?: string;
  trigger?: unknown;
  date?: number;
}

/** What the library says about a tap. Nobody may look at what the notification says. */
export function tap({ id = 'one', button = NO_BUTTON, trigger = { type: 'push' }, date = 1 }: Tapped = {}) {
  const request = { identifier: id, trigger };
  Object.defineProperty(request, 'content', { get: never('read a notification'), enumerable: true });
  return { actionIdentifier: button, notification: { date, request } };
}

/** `expo-notifications`: since Expo 53 it answers at once, before that with a promise. */
export function fakeNotifications({ older = false } = {}) {
  const fake = {
    /** The last tap. The library keeps it until somebody clears it. */
    last: null as unknown,
    /** The buttons the app has registered, and whether they open it. */
    buttons: {} as Record<string, boolean>,
    asked: 0,
    module: {} as Record<string, unknown>,
  };
  const answer = () => {
    fake.asked++;
    return fake.last;
  };
  fake.module = {
    ...(older ? {} : { getLastNotificationResponse: answer }),
    getLastNotificationResponseAsync: async () => answer(),
    getNotificationCategoriesAsync: async () =>
      Object.entries(fake.buttons).map(([identifier, opensAppToForeground]) => ({
        identifier: `with ${identifier}`,
        actions: [{ identifier, buttonTitle: 'x', options: { opensAppToForeground } }],
      })),
    addNotificationResponseReceivedListener: never('listen'),
    addNotificationReceivedListener: never('listen'),
    clearLastNotificationResponse: never('clear anything'),
    clearLastNotificationResponseAsync: never('clear anything'),
    setNotificationCategoryAsync: never('register anything'),
  };
  return fake;
}

/** What Expo's native code puts into every build that has the library. */
export const expoWithNotifications = { modules: { ExpoNotificationsEmitter: {} } };
