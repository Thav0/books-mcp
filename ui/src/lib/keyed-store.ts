// Values by key, where a listener hears about its own key only. So one row is drawn again when one job moves,
// and not the whole list. The functions fit `useSyncExternalStore`.
export type KeyedStore<T> = {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  remove(key: string): void;
  keys(): string[]; // the same array until a key comes or goes
  subscribe(key: string, listener: () => void): () => void;
  subscribeKeys(listener: () => void): () => void;
};

export function createKeyedStore<T>(): KeyedStore<T> {
  const values = new Map<string, T>();
  const listeners = new Map<string, Set<() => void>>();
  const keyListeners = new Set<() => void>();
  let keys: string[] = [];

  const tell = (set: Set<() => void> | undefined) => {
    for (const listener of [...(set ?? [])]) listener();
  };
  const listen = (set: Set<() => void>, listener: () => void) => {
    set.add(listener);
    return () => void set.delete(listener);
  };
  const keysChanged = () => {
    keys = [...values.keys()];
    tell(keyListeners);
  };

  return {
    get: (key) => values.get(key),
    set(key, value) {
      const added = !values.has(key);
      values.set(key, value);
      if (added) keysChanged();
      tell(listeners.get(key));
    },
    remove(key) {
      if (!values.delete(key)) return;
      keysChanged();
      tell(listeners.get(key));
    },
    keys: () => keys,
    subscribe(key, listener) {
      let set = listeners.get(key);
      if (!set) listeners.set(key, (set = new Set()));
      return listen(set, listener);
    },
    subscribeKeys: (listener) => listen(keyListeners, listener),
  };
}
