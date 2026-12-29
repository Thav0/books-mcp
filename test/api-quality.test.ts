// The quality routes of the app: the eval runs, the golden questions, the proposals, the guard queries, the
// snapshots and the experiments. Every library is a copy of the invented fixture.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import type {
  ApiError,
  ExperimentView,
  GuardQueriesView,
  ProposalView,
  QuestionView,
  RunComparison,
  RunDetail,
  RunSummary,
  SnapshotDiffView,
  SnapshotFile,
} from "../src/app/contract.ts";
import { createEventHub } from "../src/app/events.ts";
import { createApp } from "../src/app/server.ts";
import { readCatalog } from "../src/catalog.ts";
import { openAppDatabase } from "../src/db.ts";
import { proposeQuestion } from "../src/quality/golden.ts";
import { buildFixtureLibrary, makeTempLibrary, PLANNED_MISS } from "./fixtures/library.ts";
import { startAppOnCopy, type App, type EventStream } from "./helpers/app.ts";
import { cli, indexOf, inspect, printed } from "./helpers/library-commands.ts";

// The eval of the app runs in a process of its own, which a busy machine starts slowly.
const EVAL_MS = 60_000;

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

const questionsFile = (library: string) => join(library, "eval", "questions.jsonl");
const linesOf = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, string>);

function evalRun(library: string): string {
  const result = cli(library, "eval");
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const post = (body?: unknown): RequestInit => ({
  method: "POST",
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
});

async function refused(app: App, path: string, status: number, code: string, init?: RequestInit) {
  const response = await app.api(path, init);
  assert.equal(response.status, status, path);
  assert.equal(((await response.json()) as ApiError).error.code, code, path);
}

// The two events of one eval: it started, and how it ended.
async function endOfEval(events: EventStream) {
  assert.deepEqual((await events.next("eval")).data, { state: "running", runId: null, message: null });
  return (await events.next("eval", EVAL_MS)).data;
}

test("a library with no run, question, proposal, snapshot or experiment answers with empty lists", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  for (const path of ["/api/evals", "/api/proposals", "/api/snapshots", "/api/experiments"]) {
    assert.deepEqual(await app.json(path), [], path);
  }
  rmSync(questionsFile(library));
  assert.deepEqual(await app.json("/api/questions"), []);
});

test("the stored runs are listed newest first, opened, pinned and compared", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  evalRun(library);
  const second = evalRun(library);

  const runs = await app.json<RunSummary[]>("/api/evals");
  assert.deepEqual(
    runs.map(({ id, trigger, pinned }) => ({ id, trigger, pinned })),
    [
      { id: 2, trigger: "manual", pinned: false },
      { id: 1, trigger: "manual", pinned: false },
    ],
  );
  for (const mode of ["hybrid", "vector"] as const) {
    const line = new RegExp(`^  ${mode} all: (\\d+)/(\\d+) \\| (\\d+)/\\d+ \\| ([\\d.]+)$`, "m").exec(second)!;
    const { hit1, total, recall5, mrr5 } = runs[0]![mode];
    assert.deepEqual([`${hit1}`, `${total}`, `${recall5}`, mrr5.toFixed(3)], line.slice(1), mode);
  }

  const detail = await app.json<RunDetail>("/api/evals/2");
  assert.equal(detail.id, 2);
  assert.deepEqual([detail.counted, detail.notCounted, detail.questions.length], [12, 0, 12]);
  assert.deepEqual(
    detail.questions.map((entry) => entry.question),
    linesOf(questionsFile(library)).map((line) => line.question),
  );
  const miss = detail.questions.find((entry) => entry.question === PLANNED_MISS)!;
  assert.deepEqual([miss.hybrid.rank, miss.vector.rank], [null, null]);
  assert.ok(miss.hybrid.verdict && miss.vector.verdict);
  assert.deepEqual(detail.shelves.map((shelf) => [shelf.shelfId, shelf.hybrid.total]), [["product", 6], ["ai", 6]]);
  // A run holds ids, books and headings, and no text of a passage.
  for (const { hybrid, vector } of detail.questions) {
    for (const hit of [...hybrid.top, ...vector.top]) {
      assert.deepEqual(Object.keys(hit).sort(), ["book", "headings", "id"]);
    }
  }
  await refused(app, "/api/evals/99", 404, "not-found");
  await refused(app, "/api/evals/first", 404, "not-found");

  const pinnedIds = async () =>
    (await app.json<RunSummary[]>("/api/evals")).filter((run) => run.pinned).map((run) => run.id);
  assert.equal((await app.json<RunSummary>("/api/evals/1/pin", post())).pinned, true);
  assert.deepEqual(await pinnedIds(), [1]);
  assert.equal((await app.json<RunSummary>("/api/evals/2/pin", post())).pinned, true);
  assert.deepEqual(await pinnedIds(), [2]);
  await refused(app, "/api/evals/99/pin", 404, "not-found", post());
  assert.deepEqual(await pinnedIds(), [2]);

  assert.deepEqual(await app.json("/api/evals/compare?before=1&after=2"), { compared: 12, flips: [] });
  // A wrong heading makes the next run miss one question that the runs before found.
  const changed = "hawser splice bollard";
  const lines = linesOf(questionsFile(library)).map((line) =>
    line.question === changed ? { ...line, heading: "No such heading" } : line,
  );
  writeFileSync(questionsFile(library), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  evalRun(library);
  const { flips } = await app.json<RunComparison>("/api/evals/compare?before=2&after=3");
  assert.deepEqual(
    flips.map(({ mode, question, before, after }) => [mode, question, before !== null, after]).sort(),
    [
      ["hybrid", changed, true, null],
      ["vector", changed, true, null],
    ],
  );
  await refused(app, "/api/evals/compare?before=1&after=99", 404, "not-found");
  await refused(app, "/api/evals/compare?before=1", 400, "bad-request");
});

test("an eval that the app starts runs alone and tells the event stream", async (t) => {
  const { app } = await startAppOnCopy(t, template.dir);
  const events = await app.events();
  const answers = await Promise.all([app.api("/api/evals", post()), app.api("/api/evals", post())]);
  const bodies = await Promise.all(answers.map(async (response) => [response.status, await response.json()] as const));
  const [taken, turnedAway] = bodies.sort(([a], [b]) => a - b);
  assert.deepEqual(taken, [202, { started: true }]);
  assert.equal(turnedAway![0], 409);
  assert.equal((turnedAway![1] as ApiError).error.code, "busy");

  assert.deepEqual(await endOfEval(events), { state: "done", runId: 1, message: null });
  assert.deepEqual((await app.json<RunSummary[]>("/api/evals")).map((run) => [run.id, run.trigger]), [[1, "app"]]);
  // The app takes a new run after one that ended well.
  assert.equal((await app.api("/api/evals", post())).status, 202);
  assert.deepEqual(await endOfEval(events), { state: "done", runId: 2, message: null });
});

test("an eval that fails says the last line of standard error, and the next one starts", async (t) => {
  // Every process of this app writes a line to standard error at its start, so the reason is not the only line.
  const env = { NODE_OPTIONS: "--import=data:text/javascript,console.error(1)" };
  const { library, app } = await startAppOnCopy(t, template.dir, { env });
  const file = questionsFile(library);
  const good = readFileSync(file, "utf8");
  writeFileSync(file, `${good}{ not a question\n`);
  const why = cli(library, "eval").stderr.trimEnd().split("\n").at(-1)!;
  assert.ok(why);

  const events = await app.events();
  assert.equal((await app.api("/api/evals", post())).status, 202);
  assert.deepEqual(await endOfEval(events), { state: "failed", runId: null, message: why });
  writeFileSync(file, good);
  assert.equal((await app.api("/api/evals", post())).status, 202);
  assert.deepEqual(await endOfEval(events), { state: "done", runId: 1, message: null });
});

test("an eval whose process cannot start is reported, and the next one starts", { timeout: 30_000 }, async (t) => {
  // The app answers in this process, so the program that it would start can be taken away from it.
  const appDb = new DatabaseSync(":memory:");
  const events = createEventHub();
  const app = createApp(
    { appDb, events, origin: "http://127.0.0.1:4000", startedAt: "2026-01-01T00:00:00.000Z" },
    { port: 4000, token: "lamp", siteDir: join(tmpdir(), `books-mcp-no-screen-${process.pid}`) },
  );
  const program = process.execPath;
  process.execPath = join(tmpdir(), "books-mcp-no-such-program");
  t.after(() => {
    process.execPath = program;
    appDb.close();
  });
  const states: string[] = [];
  let failed = () => {};
  events.subscribe(({ data }) => {
    const { state } = data as { state: string };
    states.push(state);
    if (state === "failed") failed();
  });

  for (let turn = 0; turn < 2; turn++) {
    const ended = new Promise<void>((resolve) => (failed = resolve));
    const headers = { host: "127.0.0.1:4000", authorization: "Bearer lamp" };
    const response = await app.request("/api/evals", { method: "POST", headers });
    assert.equal(response.status, 202);
    await ended;
  }
  assert.deepEqual(states, ["running", "failed", "running", "failed"]);
});

test("the golden questions come in the order of the file, with their ranks in the newest run", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const file = questionsFile(library);
  appendFileSync(file, `${JSON.stringify({ question: "Who keeps the harbour clock?", book: "no-such-book" })}\n`);
  const views = () => app.json<QuestionView[]>("/api/questions");

  assert.deepEqual(
    await views(),
    linesOf(file).map(({ question, book, heading, origin }) => ({
      question,
      book,
      heading: heading ?? null,
      origin: origin ?? null,
      counts: book !== "no-such-book",
      last: null,
    })),
  );
  evalRun(library);
  const detail = await app.json<RunDetail>("/api/evals/1");
  assert.deepEqual(
    (await views()).map((view) => view.last),
    [...detail.questions.map(({ hybrid, vector }) => ({ hybrid: hybrid.rank, vector: vector.rank })), null],
  );

  const added = {
    question: "Which lantern does the warden trim?",
    book: "shape-up",
    heading: "Lighthouse logs",
    origin: "search",
  };
  const response = await app.api("/api/questions", post(added));
  assert.equal(response.status, 201);
  const view = { ...added, counts: true, last: null };
  assert.deepEqual(await response.json(), view);
  assert.equal(linesOf(file).length, 14);
  assert.deepEqual((await views()).at(-1), view);

  await refused(app, "/api/questions", 409, "refused", post({ ...added, book: "no-such-book" }));
  await refused(app, "/api/questions", 400, "bad-request", post({ ...added, origin: "proposed" }));
  await refused(app, "/api/questions", 400, "bad-request", post("{ not json"));
  assert.equal(linesOf(file).length, 14);
  // The newest run holds the new question, and the run before it does not.
  evalRun(library);
  assert.notEqual((await views()).at(-1)!.last, null);
});

test("a proposal is listed, approved into the golden questions, or rejected", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const appDb = openAppDatabase(join(library, "db", "app.sqlite"));
  const catalog = inspect(indexOf(library), readCatalog);
  const dir = join(library, "eval");
  const propose = (question: string, extra: { note?: string; clientName?: string } = {}) =>
    proposeQuestion(appDb, { question, book: "shape-up", ...extra }, catalog, dir);
  const wanted = propose("Which wick does the keeper trim?", { note: "seen in a chat", clientName: "test client" });
  const unwanted = propose("Where is the spare hawser kept?");
  appDb.close();

  assert.deepEqual(await app.json("/api/proposals"), [wanted, unwanted]);
  const approved = await app.json<ProposalView>(`/api/proposals/${wanted.id}/approve`, post());
  assert.deepEqual(approved, { ...wanted, state: "approved" });
  const questions = await app.json<QuestionView[]>("/api/questions");
  assert.equal(questions.find((view) => view.question === wanted.question)?.origin, "proposed");
  const rejected = await app.json<ProposalView>(`/api/proposals/${unwanted.id}/reject`, post());
  assert.deepEqual(rejected, { ...unwanted, state: "rejected" });
  assert.ok(!linesOf(questionsFile(library)).some((line) => line.question === unwanted.question));

  assert.deepEqual(await app.json("/api/proposals?state=proposed"), []);
  assert.deepEqual(await app.json("/api/proposals?state=rejected"), [rejected]);
  assert.deepEqual(await app.json("/api/proposals?state="), [approved, rejected]);
  await refused(app, "/api/proposals?state=other", 400, "bad-request");
  await refused(app, `/api/proposals/${wanted.id}/reject`, 409, "refused", post());
  await refused(app, "/api/proposals/99/approve", 404, "not-found", post());
  await refused(app, "/api/proposals/99/reject", 404, "not-found", post());
});

test("every shelf of the catalog has a row of guard queries, and the guarded ones are marked", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const { shelves } = inspect(indexOf(library), readCatalog);
  const lines = linesOf(join(library, "eval", "guard-queries.jsonl"));
  const view = await app.json<GuardQueriesView>("/api/guard-queries");
  assert.deepEqual(
    view,
    shelves.map(({ id, guarded }) => ({
      shelfId: id,
      guarded,
      queries: lines.filter((line) => line.shelf === id).map((line) => line.query),
    })),
  );
  assert.ok(view.some((row) => !row.guarded && row.queries.length === 0));
  assert.ok(view.some((row) => row.guarded && row.queries.length > 0));
});

test("the saved snapshots are listed newest first and compared by name", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const folder = join(library, "snapshots");
  printed(library, "src/snapshot.ts", "save", "one");
  printed(library, "src/snapshot.ts", "save", "two");
  // The time of the first file is set back, so the order does not depend on how fast the two saves were.
  const old = new Date("2026-01-01T00:00:00.000Z");
  utimesSync(join(folder, "one.json"), old, old);
  writeFileSync(join(folder, "notes.txt"), "not a snapshot");
  writeFileSync(join(folder, "bad name.json"), "[]");

  const list = await app.json<SnapshotFile[]>("/api/snapshots");
  assert.deepEqual(list.map((file) => file.name), ["two", "one"]);
  const { size } = statSync(join(folder, "one.json"));
  assert.deepEqual(list[1], { name: "one", bytes: size, savedAt: old.toISOString() });

  const diff = await app.json<SnapshotDiffView>("/api/snapshots/diff?before=one&after=two");
  assert.ok(diff.shelves.length > 0);
  for (const { shelf, queries, vector10, hybrid5, hybrid10, fts5, fts20, drift } of diff.shelves) {
    const kept = [vector10, hybrid5, hybrid10, fts5, fts20, drift];
    assert.deepEqual(kept, [queries, queries, queries, queries, queries, 0], shelf);
  }
  assert.deepEqual([diff.changed, diff.onlyInAfter], [[], 0]);

  // A list that got shorter has no score to compare, and JSON has no infinite number.
  const items = JSON.parse(readFileSync(join(folder, "one.json"), "utf8")) as { vector: unknown[] }[];
  items[0]!.vector.pop();
  writeFileSync(join(folder, "short.json"), JSON.stringify(items));
  const shorter = await app.json<SnapshotDiffView>("/api/snapshots/diff?before=one&after=short");
  assert.equal(shorter.shelves[0]!.drift, null);

  for (const name of ["../x", "a/b", "a..b"]) {
    const bad = encodeURIComponent(name);
    await refused(app, `/api/snapshots/diff?before=one&after=${bad}`, 400, "bad-request");
    await refused(app, `/api/snapshots/diff?before=${bad}&after=one`, 400, "bad-request");
  }
  await refused(app, "/api/snapshots/diff?before=nobody&after=one", 404, "not-found");
  await refused(app, "/api/snapshots/diff?before=one&after=nobody", 404, "not-found");
  await refused(app, "/api/snapshots/diff?before=one", 400, "bad-request");
});

test("an experiment is listed and opened without the paths of its chunk files", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  // Two small sections under one heading, which the experiment can merge into one chunk.
  const note = (text: string) => `\n### Quay notes\n\n${text}\n`;
  const gulls = note("Gulls nest under the quay and the keeper leaves them be.");
  appendFileSync(join(library, "markdown", "inspired.md"), gulls + note("A coil of old rope dries by the door."));
  printed(library, "src/ingest/chunk.ts", "inspired");
  printed(library, "src/ingest/embed.ts", "inspired");
  const run = cli(library, "experiment", "run", "merge-small-chunks");
  assert.equal(run.status, 0, run.stderr);

  const text = await (await app.api("/api/experiments")).text();
  assert.ok(!text.includes("chunkFile") && !text.includes(".jsonl"), text);
  const [experiment, ...rest] = JSON.parse(text) as ExperimentView[];
  assert.equal(rest.length, 0);
  assert.equal(experiment!.state, "ready");
  assert.deepEqual(experiment!.sources.map((source) => source.slug), ["inspired"]);
  assert.deepEqual(await app.json(`/api/experiments/${experiment!.id}`), experiment);
  await refused(app, "/api/experiments/00000000-0000-0000-0000-000000000000", 404, "not-found");
  await refused(app, "/api/experiments/first", 404, "not-found");
});
