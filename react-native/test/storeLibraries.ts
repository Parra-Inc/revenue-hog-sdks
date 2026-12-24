/**
 * Stand-ins for the store libraries, as strict as the published versions about
 * what an SDK must not do to the app's own listeners.
 */
type Listener = (payload: unknown) => void;

/** react-native's `DeviceEventEmitter`. */
export function deviceEvents() {
  const listeners = new Map<string, Set<Listener>>();
  const of = (event: string) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    return listeners.get(event)!;
  };
  return {
    addListener: (event: string, listener: Listener) => {
      of(event).add(listener);
      return { remove: () => void of(event).delete(listener) };
    },
    emit: (event: string, payload: unknown) => [...of(event)].forEach((l) => l(payload)),
    count: (event: string) => of(event).size,
  };
}

/**
 * react-native-iap 12 and 13. On iOS everything `unfinished` is handed over
 * once, when the first native listener is attached, so `native` lists who
 * attached one.
 */
export function reactNativeIap12(events: ReturnType<typeof deviceEvents>, unfinished: unknown[] = []) {
  const native: string[] = [];
  const attach = (event: string) => (listener: Listener) => {
    native.push(event);
    const subscription = events.addListener(event, listener);
    unfinished.splice(0).forEach((purchase) => events.emit('purchase-updated', purchase));
    return subscription;
  };
  return {
    native,
    module: {
      withIAPContext: () => undefined,
      purchaseUpdatedListener: attach('purchase-updated'),
      purchaseErrorListener: attach('purchase-error'),
      getAvailablePurchases: async (): Promise<unknown[]> => [],
    },
  };
}

/** react-native-iap 14.0 to 14.7.15 on iOS: `remove()` of one listener removes every listener. */
export function reactNativeIap14() {
  const listeners = { updated: [] as Listener[], error: [] as Listener[] };
  const attach = (kind: 'updated' | 'error') => (listener: Listener) => {
    listeners[kind].push(listener);
    return {
      remove: () => {
        listeners[kind] = [];
      },
    };
  };
  return {
    fail: (error: unknown) => listeners.error.forEach((l) => l(error)),
    buy: (purchase: unknown) => listeners.updated.forEach((l) => l(purchase)),
    count: (kind: 'updated' | 'error') => listeners[kind].length,
    module: {
      purchaseUpdatedListener: attach('updated'),
      purchaseErrorListener: attach('error'),
      getAvailablePurchases: async (): Promise<unknown[]> => [],
    },
  };
}

/** react-native-iap 14.7.16 and later: one shared list, emptied by `endConnection()`. */
export function reactNativeIap15() {
  const listeners = { updated: new Set<Listener>(), error: new Set<Listener>() };
  const attach = (kind: 'updated' | 'error') => (listener: Listener) => {
    listeners[kind].add(listener);
    return { remove: () => void listeners[kind].delete(listener) };
  };
  return {
    fail: (error: unknown) => listeners.error.forEach((l) => l(error)),
    buy: (purchase: unknown) => listeners.updated.forEach((l) => l(purchase)),
    count: (kind: 'updated' | 'error') => listeners[kind].size,
    module: {
      purchaseUpdatedListener: attach('updated'),
      purchaseErrorListener: attach('error'),
      getAvailablePurchases: async (): Promise<unknown[]> => [],
      resetListenerState: () => undefined,
      endConnection: async () => {
        listeners.updated.clear();
        listeners.error.clear();
      },
    },
  };
}

/**
 * react-native-iap 16.5 and later on iOS: what nobody hears is kept for the
 * first listener. Listeners that want repeats too are a group of their own.
 */
export function reactNativeIap17() {
  const app = new Set<Listener>();
  const withRepeats = new Set<Listener>();
  const kept: unknown[] = [];
  return {
    buy: (purchase: unknown) => {
      if (app.size === 0) kept.push(purchase);
      [...app, ...withRepeats].forEach((l) => l(purchase));
    },
    /** StoreKit reports a purchase once more. */
    repeat: (purchase: unknown) => withRepeats.forEach((l) => l(purchase)),
    module: {
      purchaseUpdatedListener: (
        listener: Listener,
        options?: { dedupeTransactionIOS?: boolean | null } | null
      ) => {
        const group = options?.dedupeTransactionIOS === false ? withRepeats : app;
        group.add(listener);
        if (group === app) kept.splice(0).forEach((purchase) => listener(purchase));
        return { remove: () => void group.delete(listener) };
      },
      purchaseErrorListener: () => ({ remove: () => undefined }),
      getAvailablePurchases: async (): Promise<unknown[]> => [],
      resetListenerState: () => undefined,
    },
  };
}

/** expo-iap: every listener on `emitter` hears every event. */
export function expoIap(purchases: unknown[] = []) {
  const emitter = deviceEvents();
  let wrapped = 0;
  const own = (event: string) => (listener: Listener) => {
    wrapped++;
    return emitter.addListener(event, listener);
  };
  return {
    emitter,
    /** How many listeners went through the library's own functions. */
    wrapped: () => wrapped,
    module: {
      emitter: { addListener: emitter.addListener },
      purchaseUpdatedListener: own('purchase-updated'),
      purchaseErrorListener: own('purchase-error'),
      getAvailablePurchases: async (): Promise<unknown[]> => purchases,
    },
  };
}
