// The event hub and the event stream of the app: what is kept for a new listener, what is throttled, and how a
// change of the index reaches the screen.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppEvent } from "../src/app/contract.ts";
import { createEventHub, type EventHub } from "../src/app/events.ts";
import { createApp } from "../src/app/server.ts";
import { openIndex, touchChangeId } from "../src/db.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { startAppOnCopy } from "./helpers/app.ts";
import { indexOf, stateOf } from "./helpers/library-commands.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

const WINDOW_MS = 100;
const event = (data: unknown, key = "job:1"): AppEvent => ({ type: "job", key, data });

function listen(hub: EventHub) {
  const seen: unknown[] = [];
  const stop = hub.subscribe((sent) => seen.push(sent.data));
  return { seen, stop };
}

test("a sticky event reaches a later listener, a plain one does not, and drop forgets it", () => {
  const hub = createEventHub();
  hub.publish(event("kept", "a"), { sticky: true });
  hub.publish(event("plain", "b"));
  hub.publish(event("newer", "a"), { sticky: true });
  assert.deepEqual(listen(hub).seen, ["newer"]);
  hub.drop("a");
  assert.deepEqual(listen(hub).seen, []);
});

test("a burst of one key sends the first and the last at once and at the end of the window, and no more", async () => {
  const hub = createEventHub();
  const { seen } = listen(hub);
  for (let i = 0; i < 20; i++) hub.publish(event(i), { throttleMs: WINDOW_MS });
  hub.publish(event("other", "job:2"), { throttleMs: WINDOW_MS });
  assert.deepEqual(seen, [0, "other"]);
  await sleep(WINDOW_MS * 4);
  assert.deepEqual(seen, [0, "other", 19]);
  assert.ok(seen.length < 20);
});

test("a plain publish overtakes a waiting one, and drop takes a waiting one with it", async () => {
  const hub = createEventHub();
  const { seen } = listen(hub);
  hub.publish(event("first"), { throttleMs: WINDOW_MS });
  hub.publish(event("waiting"), { throttleMs: WINDOW_MS });
  hub.publish(event("final"));
  hub.publish(event("again", "job:2"), { sticky: true, throttleMs: WINDOW_MS });
  hub.publish(event("late", "job:2"), { sticky: true, throttleMs: WINDOW_MS });
  hub.drop("job:2");
  await sleep(WINDOW_MS * 4);
  assert.deepEqual(seen, ["first", "final", "again"]);
  assert.deepEqual(listen(hub).seen, []);
});

test("an unsubscribed listener gets nothing more, and a listener that throws stops no other one", () => {
  const hub = createEventHub();
  hub.subscribe(() => {
    throw new Error("broken listener");
  });
  const next = listen(hub);
  const gone = listen(hub);
  gone.stop();
  hub.publish(event(1));
  hub.publish(event(2));
  assert.deepEqual(next.seen, [1, 2]);
  assert.deepEqual(gone.seen, []);
  assert.equal(hub.listeners(), 1);
});

test("the stream starts with hello, and a new change id of the index reaches the open and the next stream", async (t) => {
  const { app, library } = await startAppOnCopy(t, template.dir);
  const events = await app.events();
  const hello = await events.next();
  assert.equal(hello.type, "hello");
  assert.equal(hello.key, undefined);
  const data = hello.data as { startedAt: string; changeId: string };
  assert.equal(data.changeId, stateOf(indexOf(library)).changeId);
  assert.equal(new Date(data.startedAt).toISOString(), data.startedAt);

  const db = openIndex(indexOf(library));
  const changeId = touchChangeId(db);
  db.close();
  assert.deepEqual(await events.next("library"), { type: "library", key: "library", data: { changeId } });

  const later = await app.events();
  assert.equal(((await later.next()).data as { changeId: string }).changeId, changeId);
  assert.deepEqual(await later.next("library"), { type: "library", key: "library", data: { changeId } });
});

test("a ping comes every 15 seconds, and a stream that is closed unsubscribes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const events = createEventHub();
  const appDb = new DatabaseSync(":memory:");
  const ctx = { appDb, events, origin: "http://127.0.0.1:4319", startedAt: "2026-01-01T00:00:00.000Z" };
  const app = createApp(ctx, { port: 4319, token: "lamp", siteDir: "no-screen" });
  const answer = await app.request("/api/events", { headers: { host: "127.0.0.1:4319", authorization: "Bearer lamp" } });
  assert.match(answer.headers.get("content-type")!, /^text\/event-stream/);
  assert.equal(answer.headers.get("cache-control"), "no-store");

  const reader = answer.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value!, /^event: hello\ndata: \{"data":\{"startedAt":"2026/);
  assert.equal(events.listeners(), 1);
  t.mock.timers.tick(15_000);
  assert.match((await reader.read()).value!, /^event: ping\n/);

  await reader.cancel();
  for (let turns = 0; turns < 500 && events.listeners() > 0; turns++) await sleep(10);
  assert.equal(events.listeners(), 0);
  appDb.close();
});
