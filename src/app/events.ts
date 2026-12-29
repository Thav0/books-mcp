// The event hub. It holds no HTTP: the event stream is one of its listeners.
import type { AppEvent } from "./contract/common.ts";

export type { AppEvent };

export type EventHub = {
  // sticky: the last event of this key is kept and replayed to every new listener. throttleMs: at most one
  // event of this key in that time, and the last one of a busy stretch is still sent at its end.
  publish(event: AppEvent, options?: { sticky?: boolean; throttleMs?: number }): void;
  drop(key: string): void; // forget a sticky event
  subscribe(listener: (event: AppEvent) => void): () => void; // a new listener first gets every sticky event
  listeners(): number;
};

type Window = { timer: NodeJS.Timeout; pending: AppEvent | null };

export function createEventHub(): EventHub {
  const listeners = new Set<(event: AppEvent) => void>();
  const kept = new Map<string, AppEvent>();
  const windows = new Map<string, Window>();

  // A listener that throws is removed, so it never stops the others.
  const deliver = (listener: (event: AppEvent) => void, event: AppEvent) => {
    try {
      listener(event);
    } catch {
      listeners.delete(listener);
    }
  };
  const send = (event: AppEvent) => {
    for (const listener of listeners) deliver(listener, event);
  };

  const openWindow = (key: string, ms: number) => {
    const window: Window = {
      pending: null,
      timer: setTimeout(() => {
        windows.delete(key);
        if (!window.pending) return;
        send(window.pending);
        openWindow(key, ms);
      }, ms),
    };
    window.timer.unref();
    windows.set(key, window);
  };
  const closeWindow = (key: string) => {
    clearTimeout(windows.get(key)?.timer);
    windows.delete(key);
  };

  return {
    publish(event, { sticky = false, throttleMs = 0 } = {}) {
      // An event without a key is throttled by its type.
      const key = event.key ?? event.type;
      if (sticky) kept.set(key, event);
      const window = windows.get(key);
      if (throttleMs > 0 && window) {
        window.pending = event;
        return;
      }
      // A plain publish overtakes a waiting one, so an older state is never sent after a newer one.
      closeWindow(key);
      send(event);
      if (throttleMs > 0) openWindow(key, throttleMs);
    },
    drop(key) {
      kept.delete(key);
      // A waiting event of a dropped key would bring it back.
      closeWindow(key);
    },
    subscribe(listener) {
      listeners.add(listener);
      for (const event of kept.values()) deliver(listener, event);
      return () => {
        listeners.delete(listener);
      };
    },
    listeners: () => listeners.size,
  };
}
