// What every route gets: the app database, the event hub, one read of the live index, and the stop that the
// screen shows as it is.
import { changeIdOf, indexExists, openDatabase, type Db } from "../db.ts";
import type { EventHub } from "./events.ts";

export type AppContext = {
  appDb: Db; // one connection to app.sqlite for the life of the process
  events: EventHub;
  origin: string; // "http://127.0.0.1:4319"
  startedAt: string; // ISO time
};

// Opens the live index read-only for one read and closes it. The index is null when the library has no index
// file. The read has to be synchronous, because the connection closes right after it returns.
export function withIndex<T>(read: (db: Db | null) => T): T {
  const db = indexExists() ? openDatabase({ readOnly: true }) : null;
  try {
    return read(db);
  } finally {
    db?.close();
  }
}

// These are mistakes in the code. Any other Error is a stop of the library, whose one sentence a person can
// act on.
const BUGS = [TypeError, RangeError, ReferenceError, SyntaxError];
export const isBug = (thrown: unknown): boolean => BUGS.some((kind) => thrown instanceof kind);

export class ApiFailure extends Error {
  status: number;
  code: string;
  detail?: string[];

  constructor(status: number, code: string, message: string, detail?: string[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function readChangeId(): string {
  return withIndex((db) => (db ? changeIdOf(db) : ""));
}

// The change id that each hub heard of last, so that the timer and a route never send the same one twice.
const announced = new WeakMap<EventHub, string>();

// The app calls this at its start, so that the first timer tick does not send the id that `hello` already holds.
export function rememberLibrary(events: EventHub): void {
  announced.set(events, readChangeId());
}

// Sends `library` when the change id of the index moved. A route calls it right after it changed the index,
// and the app calls it on a timer.
export function announceLibrary(events: EventHub): void {
  const changeId = readChangeId();
  if (announced.get(events) === changeId) return;
  announced.set(events, changeId);
  events.publish({ type: "library", key: "library", data: { changeId } }, { sticky: true });
}
