// The plain modules of the screen: the addresses, the key of a start, the event stream, the numbers as words,
// the job store, the requests, the drag over the window and the two choices that a browser keeps.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { ApiFailure, createApi, type UploadRequest } from "../ui/src/lib/api.ts";
import { watchDrags } from "../ui/src/lib/drag.ts";
import * as format from "../ui/src/lib/format.ts";
import { createKeyedStore } from "../ui/src/lib/keyed-store.ts";
import { createLive, followStream } from "../ui/src/lib/live.ts";
import { saveLearn, saveTheme, themeOf } from "../ui/src/lib/preferences.ts";
import { formatRoute, pageOf, parseRoute, type Route } from "../ui/src/lib/routes.ts";
import { createEventParser, type ServerEvent } from "../ui/src/lib/sse.ts";
import { takeToken } from "../ui/src/lib/token.ts";
import { ROOT } from "./helpers/library-commands.ts";

const TOKEN = "Ab0_-".repeat(8) + "xyz"; // 43 characters, invented

test("every address of the screen is read back as it was written", () => {
  const addresses: [string, Route][] = [
    ["#/library", { view: "library", path: [], query: {} }],
    ["#/imports", { view: "imports", path: [], query: {} }],
    ["#/imports/new", { view: "imports", path: ["new"], query: {} }],
    ["#/imports/job-12", { view: "imports", path: ["job-12"], query: {} }],
    ...["shape-up", "shape-up/overview", "shape-up/structure", "shape-up/chunks", "shape-up/quality", "shape-up/history"].map(
      (rest): [string, Route] => [`#/item/${rest}`, { view: "item", path: rest.split("/"), query: {} }],
    ),
    ["#/item/shape-up/chunks?chunk=c-7", { view: "item", path: ["shape-up", "chunks"], query: { chunk: "c-7" } }],
    [
      "#/search?q=&shelf=&book=&mode=&limit=",
      { view: "search", path: [], query: { q: "", shelf: "", book: "", mode: "", limit: "" } },
    ],
    ...["scoreboard", "misses", "golden", "guard", "experiments"].map(
      (tab): [string, Route] => [`#/quality/${tab}`, { view: "quality", path: [tab], query: {} }],
    ),
    ["#/connect", { view: "connect", path: [], query: {} }],
    ["#/activity", { view: "activity", path: [], query: {} }],
    ...["library", "guardrails", "performance", "converters", "model", "backups", "privacy"].map(
      (section): [string, Route] => [`#/settings/${section}`, { view: "settings", path: [section], query: {} }],
    ),
  ];
  for (const [hash, route] of addresses) {
    assert.deepEqual(parseRoute(hash), route, hash);
    assert.equal(formatRoute(route.view, route.path, route.query), hash);
  }
});

test("a slug and a question with the marks of an address survive a round trip", () => {
  const odd = "a/b?c#d&e f=g+h%i é";
  const hash = formatRoute("item", [odd, "chunks"], { q: odd, [odd]: "1" });
  assert.deepEqual(parseRoute(hash), { view: "item", path: [odd, "chunks"], query: { q: odd, [odd]: "1" } });
  assert.deepEqual(parseRoute("#/item/100%/x"), { view: "item", path: ["100%", "x"], query: {} });
});

test("an unknown view, no hash and the hash of a key are the library", () => {
  const library = { view: "library", path: [], query: {} };
  for (const hash of ["", "#", "#/", "#/nowhere/x?q=1", "#content", `#token=${TOKEN}`]) {
    assert.deepEqual(parseRoute(hash), library, hash);
  }
});

test("a tab and a query belong to the same page, another source or job does not", () => {
  const page = (hash: string) => pageOf(parseRoute(hash));
  assert.equal(page("#/quality/scoreboard"), page("#/quality/misses"));
  assert.equal(page("#/search?q=a"), page("#/search?q=b"));
  assert.equal(page("#/item/shape-up/overview"), page("#/item/shape-up/chunks?chunk=1"));
  assert.notEqual(page("#/item/shape-up"), page("#/item/inspired"));
  assert.notEqual(page("#/imports"), page("#/imports/job-1"));
  assert.notEqual(page("#/library"), page("#/quality"));
});

test("the key comes from the address when it holds one, else from the tab", () => {
  assert.equal(TOKEN.length, 43);
  assert.deepEqual(takeToken(`#token=${TOKEN}`, "older"), { token: TOKEN, fromAddress: true });
  assert.deepEqual(takeToken("#/library", "older"), { token: "older", fromAddress: false });
  assert.deepEqual(takeToken("#/library", null), { token: null, fromAddress: false });
  assert.deepEqual(takeToken(`#token=${TOKEN.slice(1)}`, null), { token: null, fromAddress: false });
  assert.deepEqual(takeToken(`#token=${TOKEN}x`, "older"), { token: "older", fromAddress: false });
});

function parsed(pieces: string[]): ServerEvent[] {
  const events: ServerEvent[] = [];
  const feed = createEventParser((event) => events.push(event));
  for (const piece of pieces) feed(piece);
  return events;
}

test("the event parser reads events from pieces that end anywhere", () => {
  const one = 'event: job\ndata: {"key":"j1","data":{"n":1}}\n\n';
  const two = 'event: ping\ndata: {"data":null}\n\n';
  const both: ServerEvent[] = [
    { type: "job", key: "j1", data: { n: 1 } },
    { type: "ping", key: undefined, data: null },
  ];
  assert.deepEqual(parsed([one + two]), both);
  assert.deepEqual(parsed([...(one + two)]), both);
  assert.deepEqual(parsed([...(one + two).replaceAll("\n", "\r\n")]), both);
  assert.deepEqual(parsed([`: a comment\n${one}:\n\n${two}`]), both);
  assert.deepEqual(parsed(['event: job\ndata: {"key":"j1",\ndata: "data":{"n":1}}\n\n']), [both[0]]);
  const broken = "event: job\ndata: {not json\n\n";
  assert.deepEqual(parsed([one + broken + "data: 7\n\n" + two]), both);
});

test("numbers, sizes and times read as a person says them", () => {
  assert.equal(format.formatNumber(12503), "12,503");
  assert.equal(format.plural(1, "chunk"), "1 chunk");
  assert.equal(format.plural(1200, "chunk"), "1,200 chunks");

  assert.equal(format.formatBytes(0), "0 B");
  assert.equal(format.formatBytes(1023), "1023 B");
  assert.equal(format.formatBytes(1024), "1.0 KB");
  assert.equal(format.formatBytes(10 * 1024), "10 KB");
  assert.equal(format.formatBytes(1024 * 1024 - 1), "1.0 MB");
  assert.equal(format.formatBytes(117 * 1024 * 1024), "117 MB");

  assert.equal(format.formatDuration(0), "0 s");
  assert.equal(format.formatDuration(300), "0.3 s");
  assert.equal(format.formatDuration(42_000), "42 s");
  assert.equal(format.formatDuration(59_000), "59 s");
  assert.equal(format.formatDuration(59_600), "1 min");
  assert.equal(format.formatDuration(60_000), "1 min");
  assert.equal(format.formatDuration(200_000), "3 min 20 s");
  assert.equal(format.formatDuration(3_599_600), "1 h");
  assert.equal(format.formatDuration(3_900_000), "1 h 5 min");

  const noon = new Date(2026, 11, 20, 12, 0, 0).getTime();
  const ago = (ms: number) => format.formatRelative(new Date(noon - ms).toISOString(), noon);
  assert.equal(ago(59_000), "just now");
  assert.equal(ago(-60_000), "just now");
  assert.equal(ago(60_000), "1 minute ago");
  assert.equal(ago(3 * 60_000), "3 minutes ago");
  assert.equal(ago(59 * 60_000), "59 minutes ago");
  assert.equal(ago(60 * 60_000), "1 hour ago");
  assert.equal(ago(11 * 3_600_000), "11 hours ago");
  assert.equal(ago(13 * 3_600_000), "yesterday");
  assert.equal(ago(35 * 3_600_000), "yesterday");
  assert.equal(ago(37 * 3_600_000), "18 Dec 2026");
  assert.equal(format.formatRelative("not a date", noon), "not a date");

  assert.equal(format.formatPercent(0, 0), "0%");
  assert.equal(format.formatPercent(1, 3), "33%");
  assert.equal(format.formatPercent(999, 1000), "99%");
  assert.equal(format.formatPercent(5, 4), "100%");
  assert.equal(format.formatPercent(5, null), "");
});

test("the line under the navigation says what the index is, and why it cannot be used", () => {
  const line = (indexState: "current" | "empty" | "legacy" | "newer", sources = 36, chunks = 12503) =>
    format.indexLine({ indexState, sources, chunks });
  assert.equal(line("current"), "36 sources, 12,503 chunks, index current");
  assert.equal(line("current", 1, 1), "1 source, 1 chunk, index current");
  assert.match(line("empty", 0, 0), /^No sources yet\./);
  assert.match(line("legacy"), /older version.*migrate/);
  assert.match(line("newer"), /newer version.*Update the app/);
  assert.equal(format.stageWord("guard"), "Checking");
  assert.equal(format.stageWord(null), "Starting");
});

test("the keyed store tells the listeners of one key, and the listeners of the keys when one comes or goes", () => {
  const store = createKeyedStore<number>();
  const told: string[] = [];
  store.subscribe("a", () => told.push("a"));
  const stopB = store.subscribe("b", () => told.push("b"));
  store.subscribeKeys(() => told.push("keys"));

  const empty = store.keys();
  store.set("a", 1);
  assert.deepEqual(told.splice(0), ["keys", "a"]);
  const one = store.keys();
  assert.notEqual(one, empty);
  store.set("a", 2);
  assert.deepEqual(told.splice(0), ["a"]);
  assert.equal(store.keys(), one);
  assert.equal(store.get("a"), 2);

  stopB();
  store.set("b", 3);
  assert.deepEqual(told.splice(0), ["keys"]);
  store.remove("nothing");
  assert.deepEqual(told.splice(0), []);
  store.remove("a");
  assert.deepEqual(told.splice(0), ["keys", "a"]);
  assert.deepEqual(store.keys(), ["b"]);
  assert.equal(store.get("a"), undefined);
});

function liveWithLog() {
  const asked: string[] = [];
  const live = createLive((prefix) => asked.push(prefix ?? "all"));
  const send = (type: string, data: unknown) => live.handle({ type, data });
  return { live, send, asked: () => asked.splice(0) };
}

const job = (id: string, state: string, stage: string | null, done = 0) => ({ id, state, stage, progress: { done } });

test("a job asks the lists again when its state or stage changes, and everything when it ends", () => {
  const { live, send, asked } = liveWithLog();
  send("job", job("j1", "queued", null));
  assert.deepEqual(asked(), ["/api/jobs", "/api/library"]);
  assert.equal(live.active.get("active"), undefined);
  send("job", job("j1", "running", "chunk"));
  assert.deepEqual(asked(), ["/api/jobs", "/api/library"]);
  send("job", job("j1", "running", "embed", 1));
  assert.deepEqual(asked(), ["/api/jobs", "/api/library"], "a new stage in the same state");
  send("job", job("j1", "running", "embed", 2));
  assert.deepEqual(asked(), []);
  assert.equal(live.active.get("active")?.progress?.done, 2);
  send("job", job("j1", "done", null));
  assert.deepEqual(asked(), ["all"]);
  assert.equal(live.active.get("active"), undefined);
  send("job", job("j1", "discarded", null));
  assert.deepEqual(asked(), ["all"]);
});

test("a changed library, a finished eval and a return of the server ask for everything", () => {
  const { live, send, asked } = liveWithLog();
  send("hello", { changeId: "one" });
  send("library", { changeId: "one" });
  assert.deepEqual(asked(), []);
  send("library", { changeId: "two" });
  assert.deepEqual(asked(), ["all"]);
  send("eval", { state: "running", runId: null, message: null });
  assert.deepEqual(asked(), []);
  send("eval", { state: "failed", runId: null, message: "No." });
  assert.deepEqual(asked(), ["all"]);
  assert.equal(live.evals.get("eval")?.state, "failed");

  send("job", job("j1", "running", "embed"));
  asked();
  live.lost();
  send("hello", { changeId: "two" });
  assert.deepEqual(asked(), ["all"]);
  assert.deepEqual(live.jobs.keys(), [], "a job that ended while the stream was down must not stay");
  assert.equal(live.active.get("active"), undefined);
  send("hello", { changeId: "two" });
  assert.deepEqual(asked(), []);
});

test("the log of a job keeps its last 200 lines", () => {
  const { live, send } = liveWithLog();
  for (let i = 1; i <= 201; i++) send("job-log", { id: "j1", line: `line ${i}` });
  const lines = live.logs.get("j1")!;
  assert.equal(lines.length, 200);
  assert.deepEqual([lines[0], lines.at(-1)], ["line 2", "line 201"]);
});

test("the stream is opened again after 1, 2 and then 5 seconds, and starts over after a hello", async () => {
  const bytes = new TextEncoder().encode('event: hello\ndata: {"data":{"changeId":"é"}}\n\n');
  const cut = bytes.indexOf(0xc3) + 1; // inside the two bytes of the accented letter
  const answering = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut));
      controller.enqueue(bytes.slice(cut));
      controller.close();
    },
  });
  const opens = [null, null, null, null, answering, null];
  const waits: number[] = [];
  const events: ServerEvent[] = [];
  let up = 0;
  let down = 0;
  const stop = new AbortController();
  await followStream({
    async open() {
      const next = opens.shift();
      if (!next) throw new Error("no answer");
      return next;
    },
    async wait(ms) {
      waits.push(ms);
      if (!opens.length || waits.length > 9) stop.abort();
    },
    onEvent: (event) => events.push(event),
    onUp: () => up++,
    onDown: () => down++,
    signal: stop.signal,
  });
  assert.deepEqual(waits, [1000, 2000, 5000, 5000, 1000, 2000]);
  assert.deepEqual([up, down], [1, 6]);
  assert.deepEqual((events[0]!.data as { changeId: string }).changeId, "é");
});

type Sent = { url: string; init: RequestInit };

function apiWith(...answers: (Response | Error)[]) {
  const sent: Sent[] = [];
  let stale = 0;
  // A browser throws "Illegal invocation" when its `fetch` is called on another object.
  const fake = async function (this: unknown, url: string, init: RequestInit) {
    assert.equal(this, undefined, "fetch must be called as a plain function");
    sent.push({ url, init });
    const next = answers.shift()!;
    if (next instanceof Error) throw next;
    return next;
  };
  const api = createApi({ origin: "http://app.test", token: TOKEN, fetch: fake as typeof fetch, onStale: () => stale++ });
  return { api, sent, stale: () => stale };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
// The server writes this sentence with a small first letter, as its command line does, and the screen shows
// it as a sentence.
const refusal = (status: number, code: string) =>
  json({ error: { code, message: "that slug is taken.", detail: ["Pick another one."] } }, status);
const failureOf = async (work: Promise<unknown>) => {
  const failure = await work.then(() => assert.fail("it did not throw"), (error: unknown) => error);
  assert.ok(failure instanceof ApiFailure, String(failure));
  const { status, code, message, detail } = failure;
  return { status, code, message, detail };
};

test("every request carries the key, and a body is sent as JSON", async () => {
  const stream = new Response("event: ping\n\n");
  const { api, sent } = apiWith(json({ n: 1 }), json({ n: 2 }), json({ n: 3 }), new Response(null, { status: 204 }), stream);
  assert.deepEqual(await api.get("/api/a"), { n: 1 });
  assert.deepEqual(await api.post("/api/b", { slug: "x" }), { n: 2 });
  assert.deepEqual(await api.put("/api/c", [1]), { n: 3 });
  assert.equal(await api.del("/api/d"), undefined);
  await api.stream("/api/events", new AbortController().signal);
  assert.deepEqual(sent.map((one) => `${one.init.method ?? "GET"} ${one.url.slice("http://app.test".length)}`), [
    "GET /api/a",
    "POST /api/b",
    "PUT /api/c",
    "DELETE /api/d",
    "GET /api/events",
  ]);
  for (const { init } of sent) assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${TOKEN}`);
  assert.equal(sent[1]!.init.body, '{"slug":"x"}');
  assert.equal(new Headers(sent[1]!.init.headers).get("content-type"), "application/json");
  assert.equal(new Headers(sent[0]!.init.headers).get("content-type"), null);
});

test("a refusal keeps what the server said, and anything else is the code network", async () => {
  const { api, stale } = apiWith(
    refusal(409, "refused"),
    new Response("<!doctype html><p>a proxy</p>", { status: 200 }),
    new TypeError("fetch failed"),
    json({ oops: true }, 500),
    refusal(403, "origin"),
    refusal(409, "refused"),
  );
  assert.deepEqual(await failureOf(api.post("/api/jobs", {})), {
    status: 409,
    code: "refused",
    message: "That slug is taken.",
    detail: ["Pick another one."],
  });
  for (const expected of [200, 0, 500]) {
    const failure = await failureOf(api.get("/api/a"));
    assert.deepEqual([failure.status, failure.code], [expected, "network"]);
    assert.match(failure.message, /^The app .*\.$/);
  }
  assert.equal((await failureOf(api.get("/api/a"))).code, "origin");
  assert.equal((await failureOf(api.stream("/api/events", new AbortController().signal))).code, "refused");
  assert.equal(stale(), 0);
});

test("a key that opens nothing any more is reported once", async () => {
  const { api, stale } = apiWith(refusal(403, "token"), refusal(403, "token"));
  assert.equal((await failureOf(api.get("/api/a"))).code, "token");
  assert.equal((await failureOf(api.get("/api/b"))).code, "token");
  assert.equal(stale(), 1);
});

test("a request that the caller gave up keeps its own error", async () => {
  const stop = new AbortController();
  stop.abort();
  const { api } = apiWith(new DOMException("Aborted", "AbortError"));
  await assert.rejects(api.get("/api/a", stop.signal), { name: "AbortError" });
});

function fakeRequest() {
  const seen: string[] = [];
  const request: UploadRequest = {
    open: (method, url) => seen.push(`${method} ${url}`),
    setRequestHeader: (name, value) => seen.push(`${name}: ${value}`),
    send: (body) => seen.push(`send ${body.size}`),
    abort: () => {
      seen.push("abort");
      request.onabort!();
    },
    upload: { onprogress: null },
    onload: null,
    onerror: null,
    onabort: null,
    status: 0,
    responseText: "",
  };
  const answer = (status: number, body: unknown) => {
    Object.assign(request, { status, responseText: JSON.stringify(body) });
    request.onload!();
  };
  return { request, seen, answer };
}

test("an upload sends the key and the file, tells how much is sent and turns a refusal into a failure", async () => {
  const { api, stale } = apiWith();
  const file = new Blob(["# Invented"]);
  const path = "/api/uploads?name=a%20b.md";

  const ok = fakeRequest();
  const sent: number[] = [];
  const done = api.upload(ok.request, path, file, (bytes) => sent.push(bytes));
  ok.request.upload.onprogress!({ loaded: 4 });
  ok.answer(201, { id: "u1" });
  assert.deepEqual(await done, { id: "u1" });
  assert.deepEqual(sent, [4]);
  assert.deepEqual(ok.seen, [`POST http://app.test${path}`, `authorization: Bearer ${TOKEN}`, "send 10"]);

  const big = fakeRequest();
  const refused = api.upload(big.request, path, file, () => {});
  big.answer(413, { error: { code: "too-large", message: "The file is too large." } });
  assert.equal((await failureOf(refused)).code, "too-large");

  const lost = fakeRequest();
  const failed = api.upload(lost.request, path, file, () => {});
  lost.request.onerror!();
  assert.equal((await failureOf(failed)).code, "network");

  const given = fakeRequest();
  const stop = new AbortController();
  const gone = api.upload(given.request, path, file, () => {}, stop.signal);
  stop.abort();
  assert.ok(given.seen.includes("abort"), "the request was not stopped");
  await assert.rejects(gone, { name: "AbortError" });

  const old = fakeRequest();
  const late = api.upload(old.request, path, file, () => {});
  old.answer(403, { error: { code: "token", message: "Open the new link." } });
  assert.equal((await failureOf(late)).code, "token");
  assert.equal(stale(), 1);
});

test("the overlay shows for dragged files only, and a drop hands them over once", () => {
  const window = new EventTarget();
  const seen: boolean[] = [];
  const drops: string[][] = [];
  const stop = watchDrags(window, { over: (over) => seen.push(over), drop: (files) => drops.push(files.map((file) => file.name)) });
  const fire = (type: string, types: string[] = ["Files"], extra: object = {}) => {
    const dataTransfer = { types, files: [new File(["x"], "notes.md")], dropEffect: "none" };
    const event = Object.assign(new Event(type, { cancelable: true }), { dataTransfer, ...extra });
    window.dispatchEvent(event);
    return event;
  };
  const over = () => seen.splice(0).at(-1);

  // A dragged text or link from outside.
  fire("dragenter", ["text/plain", "text/uri-list"]);
  assert.equal(fire("drop", ["text/plain"]).defaultPrevented, false);
  assert.deepEqual([seen, drops], [[], []]);

  // A picture of the page itself, which a browser also offers as a file.
  fire("dragstart");
  fire("dragenter");
  assert.deepEqual(seen, []);
  fire("dragend");
  seen.splice(0);

  fire("dragenter");
  assert.equal(over(), true, "it shows as soon as the drag enters");
  fire("dragenter");
  fire("dragleave");
  assert.equal(over(), true, "moving from one element to the next keeps it");
  assert.equal(fire("dragover").defaultPrevented, true);
  fire("dragleave");
  assert.equal(over(), false, "leaving the window hides it");

  fire("dragenter");
  fire("keydown", [], { key: "Escape" });
  assert.equal(over(), false);

  fire("dragenter");
  assert.equal(fire("drop").defaultPrevented, true);
  assert.equal(over(), false);
  assert.deepEqual(drops, [["notes.md"]]);

  stop();
  fire("dragenter");
  assert.deepEqual(seen, []);
});

test("the theme and the hints are kept where the page reads them before its first paint", () => {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
  const nextPage = () => {
    const dataset: Record<string, string> = {};
    const code = readFileSync(join(ROOT, "ui/public/theme.js"), "utf8");
    runInNewContext(code, { localStorage: storage, document: { documentElement: { dataset } } });
    return { ...dataset };
  };
  const now: Record<string, string | undefined> = {};

  saveTheme("dark", now, storage);
  saveLearn(false, now, storage);
  assert.deepEqual([now.theme, now.learn, themeOf(now)], ["dark", "off", "dark"]);
  assert.deepEqual(nextPage(), { theme: "dark", learn: "off" });

  saveTheme("auto", now, storage);
  saveLearn(true, now, storage);
  assert.deepEqual([now.theme, now.learn, themeOf(now)], [undefined, undefined, "auto"]);
  assert.deepEqual(nextPage(), {});

  const refusing = {
    setItem: () => assert.fail("refused"),
    removeItem: () => assert.fail("refused"),
  };
  saveTheme("light", now, refusing);
  assert.equal(now.theme, "light");
});
