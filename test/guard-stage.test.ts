// The guard as the last stage of a job: what it writes, when it runs again, and that it changes no index.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Shelf } from "../src/catalog.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const template = await makeTempLibrary();
await buildFixtureLibrary(template.dir);
const home = await makeTempLibrary();
cpSync(template.dir, home.dir, { recursive: true });
process.env.BOOKS_MCP_HOME = home.dir;
const { openAppDatabase, openIndex, touchChangeId } = await import("../src/db.ts");
const { guardCopyOf, liveStateNow } = await import("../src/pipeline/index.ts");
const { sourceFilesSha256 } = await import("../src/pipeline/load.ts");
const { guardFileOf, guardJob, guardStage, isGuardFresh, readGuardResult } = await import("../src/pipeline/guard.ts");
const { createJob, getJob, jobDir } = await import("../src/pipeline/jobs.ts");
const { runJobProcess, sections } = await import("./helpers/job-runs.ts");
const { indexOf, stateOf } = await import("./helpers/library-commands.ts");

const db = openAppDatabase();
after(async () => {
  db.close();
  await home.remove();
  await template.remove();
});

const HARBOUR: Omit<Shelf, "position"> = {
  id: "harbour",
  toolName: "search_harbour_knowledge",
  title: "Harbour",
  description: "Invented harbour notes",
  guarded: false,
};

// Eight short sections that are all about one golden question, so its own passage leaves the top 5.
const CROWD = `# Rope Diary\n\n${Array.from(
  { length: 8 },
  (_, i) => `## Splice ${i + 1}\n\nhawser splice bollard, hawser splice bollard, entry ${i + 1}.`,
).join("\n\n")}\n`;

function newJob(slug: string, text: string, { library = home.dir, shelf = null as Omit<Shelf, "position"> | null } = {}) {
  const input = join(library, `${slug}.dropped.md`);
  writeFileSync(input, text);
  const appDb = openAppDatabase(join(library, "db", "app.sqlite"));
  try {
    return createJob(appDb, {
      source: {
        slug,
        shelfId: shelf?.id ?? "product",
        title: "Harbour Log",
        shortTitle: "Harbour",
        kind: "notes",
        localOnly: true,
        licenceNote: null,
      },
      shelf,
      originName: "Harbour Log.md",
      inputPath: input,
    });
  } finally {
    appDb.close();
  }
}

async function review(id: string, library = home.dir) {
  const run = await runJobProcess(library, id);
  assert.deepEqual(run.result, { state: "review" }, run.stderr);
  return run;
}

// A job that waits for review is not run again, so the test puts it back to where a stopped job is.
async function reviewAgain(id: string, library = home.dir) {
  const appDb = openAppDatabase(join(library, "db", "app.sqlite"));
  appDb.prepare("update jobs set state = 'interrupted' where id = ?").run(id);
  appDb.close();
  return (await review(id, library)).stages.slice(-4);
}

test("a source that pushes a golden question out blocks, and its job still reaches review", async () => {
  const job = newJob("rope-diary", CROWD);
  await review(job.id);
  assert.equal(getJob(db, job.id)!.state, "review");
  const result = readGuardResult(jobDir(job.id))!;
  const lost = result.findings.filter((f) => f.rule === "golden-lost" && f.query === "hawser splice bollard");
  assert.deepEqual(lost.map((f) => [f.level, f.shelf]), [["block", "product"]]);
  assert.ok(result.blocks >= 1);
  assert.deepEqual([result.slug, result.shelfId], ["rope-diary", "product"]);
});

test("the guard is the last stage, and runs again only when something that it measured changed", async () => {
  const job = newJob("harbour-log", sections(4));
  const dir = jobDir(job.id);
  const run = await review(job.id);
  assert.deepEqual(run.stages.slice(-4), ["start index", "done index", "start guard", "done guard"]);
  const first = readGuardResult(dir)!;
  const progress = run.lines.flatMap((line) => (line.type === "progress" && line.stage === "guard" ? [line] : []));
  assert.ok(progress.every((line) => line.unit === "queries"));
  const last = progress.at(-1)!;
  assert.deepEqual([last.done, last.total], [last.total, first.compared.golden + first.compared.guardQueries]);
  assert.equal(first.liveChangeId, stateOf(indexOf(home.dir)).changeId);
  const files = sourceFilesSha256("harbour-log", dir);
  const fresh = (result: typeof first) => isGuardFresh(result, liveStateNow(), files);
  assert.equal(fresh(first), true);
  // Each of the three says by itself that the result is of another state: the change id, the rows, the files.
  assert.equal(isGuardFresh(first, { ...liveStateNow(), changeId: "another" }, files), false);
  assert.equal(isGuardFresh(first, { ...liveStateNow(), rows: "another" }, files), false);
  assert.equal(isGuardFresh(first, liveStateNow(), "another"), false);
  // The number for the report of this work.
  console.log(`guard of the fixture library: ${first.ms} ms`);

  assert.deepEqual(await reviewAgain(job.id), ["skip chunk", "skip embed", "skip index", "skip guard"]);
  assert.equal(readGuardResult(dir)!.at, first.at);

  const questions = join(home.dir, "eval", "questions.jsonl");
  appendFileSync(questions, `${JSON.stringify({ question: "keeper lamp oil blue ledger", book: "harbour-log" })}\n`);
  assert.equal(fresh(first), false);
  assert.deepEqual((await reviewAgain(job.id)).slice(-3), ["skip index", "start guard", "done guard"]);
  const second = readGuardResult(dir)!;
  assert.deepEqual(second.incoming.map((i) => [i.question, i.rank]), [["keeper lamp oil blue ledger", 1]]);

  appendFileSync(join(home.dir, "eval", "guard-queries.jsonl"), `${JSON.stringify({ query: "tide", shelf: "product" })}\n`);
  assert.equal(fresh(second), false);
  assert.deepEqual((await reviewAgain(job.id)).slice(-3), ["skip index", "start guard", "done guard"]);

  // Another import went live: the copy of the older state is made again, and then measured.
  const live = openIndex(indexOf(home.dir));
  const changeId = touchChangeId(live);
  live.close();
  assert.deepEqual(await reviewAgain(job.id), ["start index", "done index", "start guard", "done guard"]);
  assert.equal(readGuardResult(dir)!.liveChangeId, changeId);
});

test("a guard leaves the live index as it was", async () => {
  const job = newJob("harbour-still", sections(3));
  await review(job.id);
  const stateNow = () => ({
    ...stateOf(indexOf(home.dir)),
    files: readdirSync(join(home.dir, "db")).filter((name) => name.startsWith("books.sqlite")),
    sha256: createHash("sha256").update(readFileSync(indexOf(home.dir))).digest("hex"),
  });
  const before = stateNow();
  rmSync(guardFileOf(jobDir(job.id)));
  db.exec("delete from query_vectors");
  const result = await guardJob(getJob(db, job.id)!, jobDir(job.id));
  assert.ok(result.compared.golden > 0);
  assert.deepEqual(readGuardResult(jobDir(job.id)), result);
  assert.deepEqual(stateNow(), before);
  // The query vectors are kept, so the next run embeds none of them again.
  assert.ok((db.prepare("select count(*) as n from query_vectors").get() as { n: number }).n > 0);
});

test("a stop of the worker ends the guard without a result, and a missing guard copy is an error", async () => {
  const job = newJob("harbour-stop", sections(3));
  await review(job.id);
  const dir = jobDir(job.id);
  rmSync(guardFileOf(dir));
  const abort = new AbortController();
  abort.abort();
  const context = {
    job: getJob(db, job.id)!,
    slug: job.slug,
    input: job.inputPath,
    settings: job.settings,
    dir,
    report: () => {},
    signal: abort.signal,
  };
  await assert.rejects(guardStage.run(context), (error) => error === abort.signal.reason);
  assert.equal(existsSync(guardFileOf(dir)), false);

  rmSync(guardCopyOf(job.id));
  await assert.rejects(guardJob(context.job, dir), /this job has no guard copy/);
  assert.equal(existsSync(guardCopyOf(job.id)), false);
});

test("a result that cannot be read is made again", async () => {
  const job = newJob("harbour-broken", sections(3));
  await review(job.id);
  const file = guardFileOf(jobDir(job.id));
  for (const text of ["{", JSON.stringify({ version: 2 })]) {
    writeFileSync(file, text);
    assert.equal(readGuardResult(jobDir(job.id)), null);
  }
  assert.deepEqual((await reviewAgain(job.id)).slice(-3), ["skip index", "start guard", "done guard"]);
  assert.equal(readGuardResult(jobDir(job.id))!.version, 1);
});

test("on a library with no live index the guard compares nothing and finds nothing", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  writeFileSync(join(library.dir, ".fixture-library"), "");
  mkdirSync(join(library.dir, "db"));
  const job = newJob("harbour-log", sections(4), { library: library.dir, shelf: HARBOUR });
  const run = await review(job.id, library.dir);
  assert.deepEqual(run.stages.slice(-2), ["start guard", "done guard"]);
  const result = readGuardResult(join(library.dir, "jobs", job.id))!;
  assert.deepEqual(
    [result.liveChangeId, result.compared, result.incoming, result.findings],
    [null, { golden: 0, guardQueries: 0 }, [], []],
  );
  // No live index counts as the same state as before, so nothing is made again.
  assert.deepEqual((await reviewAgain(job.id, library.dir)).slice(-2), ["skip index", "skip guard"]);
});

test("a copy and a guard result of other vectors than the job has now are made again", async () => {
  const job = newJob("tide-table", sections(4));
  const dir = jobDir(job.id);
  await review(job.id);
  const first = readGuardResult(dir)!;
  assert.deepEqual(await reviewAgain(job.id), ["skip chunk", "skip embed", "skip index", "skip guard"]);

  // What a resume that embedded again leaves behind: the same chunks with other vectors.
  const file = join(dir, "tide-table.f32");
  const bytes = readFileSync(file);
  const half = bytes.length / 2;
  writeFileSync(file, Buffer.concat([bytes.subarray(half), bytes.subarray(0, half)]));

  assert.deepEqual(await reviewAgain(job.id), ["start index", "done index", "start guard", "done guard"]);
  const second = readGuardResult(dir)!;
  assert.notEqual(second.filesSha256, first.filesSha256);
  assert.equal(second.filesSha256, sourceFilesSha256("tide-table", dir));
  // The copy holds the vectors that the job has now, in the order of its chunks.
  const copy = openIndex(guardCopyOf(job.id));
  try {
    const vector = copy.prepare("select embedding from chunks_vec where id = ?");
    const rows = [0, 1, 2, 3].map((i) => vector.get(`tide-table#${i}`) as { embedding: Uint8Array });
    const held = Buffer.concat(rows.map((row) => Buffer.from(row.embedding)));
    assert.ok(held.equals(readFileSync(file)));
  } finally {
    copy.close();
  }
});

test("a chunk file with a broken line stops the guard without quoting the line", async () => {
  const job = newJob("ledger-notes", sections(4));
  const dir = jobDir(job.id);
  await review(job.id);
  const file = join(dir, "ledger-notes.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").replace('"text":"', '"text":'));

  await assert.rejects(guardJob(getJob(db, job.id)!, dir), {
    message: 'line 1 of the chunk file of "ledger-notes" is not valid JSON, so the guard cannot count its chunks.',
  });
});
