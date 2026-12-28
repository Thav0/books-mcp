// `loadSource` and the index stage: a job puts its source into a copy of the live index, and the live index
// stays as it was. Also the checks that keep a half made or unfit folder out of an index.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Shelf } from "../src/catalog.ts";
import type { Db } from "../src/db.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

// The template is never changed. `home` is the library of the job that runs in this process.
const template = await makeTempLibrary();
await buildFixtureLibrary(template.dir);
const home = await makeTempLibrary();
cpSync(template.dir, home.dir, { recursive: true });
process.env.BOOKS_MCP_HOME = home.dir;
const { openAppDatabase, openIndex, readMeta } = await import("../src/db.ts");
const { DIMENSIONS } = await import("../src/embedding.ts");
const { claimJob, createJob } = await import("../src/pipeline/jobs.ts");
const { loadSource, VectorProfileMismatch } = await import("../src/pipeline/load.ts");
const { runJob } = await import("../src/pipeline/runner.ts");
const { searchHybrid } = await import("../src/search.ts");
const { runJobProcess, sections } = await import("./helpers/job-runs.ts");
const { assertKilled, copyOf, indexOf, inspect, rankings, stateOf } = await import("./helpers/library-commands.ts");
const { rowsOf } = await import("./helpers/drop-and-inspect.ts");

after(async () => {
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

function newJob(
  library: string,
  { slug = "harbour-log", chunks = 4, shelf = null as Omit<Shelf, "position"> | null } = {},
) {
  const input = join(library, `${slug}.dropped.md`);
  writeFileSync(input, sections(chunks));
  const db = openAppDatabase(join(library, "db", "app.sqlite"));
  try {
    return createJob(db, {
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
    db.close();
  }
}

async function review(library: string, id: string) {
  const run = await runJobProcess(library, id);
  assert.deepEqual(run.result, { state: "review" }, run.stderr);
  return run;
}

const guardOf = (library: string, id: string) => join(library, "tmp", `guard-${id}.sqlite`);
const jobFile = (library: string, id: string, name: string) => join(library, "jobs", id, name);
const recordOf = (library: string, id: string) => JSON.parse(readFileSync(jobFile(library, id, "index.json"), "utf8"));

const sourceRow = (file: string, slug: string) =>
  inspect(file, (db) => db.prepare("select * from sources where slug = ?").get(slug)) as
    | Record<string, unknown>
    | undefined;

const distinctIds = (db: Db) =>
  ["chunks", "chunks_vec", "chunks_fts"].map(
    (table) => (db.prepare(`select count(distinct id) as n from ${table}`).get() as { n: number }).n,
  );

const bookRows = (file: string, slug: string) =>
  inspect(file, (db) => (db.prepare("select count(*) as n from chunks where book = ?").get(slug) as { n: number }).n);

test("a job in review changed nothing in the live index, and its guard copy holds the source too", async (t) => {
  const library = await copyOf(t, template.dir);
  const before = { ...stateOf(indexOf(library)), rankings: rankings(library) };
  const job = newJob(library);
  const run = await review(library, job.id);
  assert.deepEqual(run.stages.slice(-4), ["start index", "done index", "start guard", "done guard"]);
  assert.deepEqual({ ...stateOf(indexOf(library)), rankings: rankings(library) }, before);
  assert.equal(sourceRow(indexOf(library), "harbour-log"), undefined);

  const guard = guardOf(library, job.id);
  assert.deepEqual([recordOf(library, job.id).baseChangeId, recordOf(library, job.id).chunks], [before.changeId, 4]);
  assert.match(recordOf(library, job.id).filesSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(stateOf(guard).changeId, before.changeId);
  assert.deepEqual(
    stateOf(guard).counts,
    before.counts.map((n) => n + 4),
  );
  const row = sourceRow(guard, "harbour-log")!;
  assert.deepEqual(
    [row.job_id, row.origin_name, row.origin_sha256, row.converter, row.converter_version, row.settings_json],
    [job.id, "Harbour Log.md", createHash("sha256").update(sections(4)).digest("hex"), "markdown", null, "{}"],
  );
  const db = openIndex(guard);
  try {
    const hits = await searchHybrid(db, "keeper writes the lamp oil and tide into the blue ledger", 5);
    assert.ok(hits.some((hit) => hit.book === "harbour-log"));
  } finally {
    db.close();
  }
});

test("a live source imported again replaces its rows in the guard copy only", async (t) => {
  const library = await copyOf(t, template.dir);
  const live = stateOf(indexOf(library));
  const old = bookRows(indexOf(library), "shape-up");
  assert.ok(old > 2);
  const job = newJob(library, { slug: "shape-up", chunks: 2 });
  await review(library, job.id);

  const guard = guardOf(library, job.id);
  const expected = live.counts.map((n) => n - old + 2);
  assert.deepEqual(stateOf(guard).counts, expected);
  assert.deepEqual(inspect(guard, distinctIds), expected);
  assert.equal(bookRows(guard, "shape-up"), 2);
  assert.deepEqual(stateOf(indexOf(library)), live);
  const [was, now] = [sourceRow(indexOf(library), "shape-up")!, sourceRow(guard, "shape-up")!];
  assert.deepEqual([now.title, now.job_id, now.added_at], ["Harbour Log", job.id, was.added_at]);
  assert.notEqual(now.updated_at, was.updated_at);
});

test("an import of a new shelf adds the shelf to the guard copy only", async (t) => {
  const library = await copyOf(t, template.dir);
  const job = newJob(library, { shelf: HARBOUR });
  await review(library, job.id);
  const shelf = (file: string) => inspect(file, (db) => db.prepare("select title from shelves where id = 'harbour'").get());
  assert.equal((shelf(guardOf(library, job.id)) as { title: string }).title, "Harbour");
  assert.equal(shelf(indexOf(library)), undefined);
});

test("on a library with no index the guard copy holds only the new source", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  writeFileSync(join(library.dir, ".fixture-library"), "");
  mkdirSync(join(library.dir, "db"));
  const job = newJob(library.dir, { shelf: HARBOUR });
  await review(library.dir, job.id);

  assert.equal(existsSync(indexOf(library.dir)), false);
  const guard = guardOf(library.dir, job.id);
  assert.deepEqual(stateOf(guard).counts, [4, 4, 4]);
  assert.equal(stateOf(guard).state, "current");
  const record = recordOf(library.dir, job.id);
  assert.deepEqual([record.baseChangeId, record.baseRows, record.chunks], [null, null, 4]);
  const count = (table: string) =>
    inspect(guard, (db) => (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n);
  assert.deepEqual([count("shelves"), count("sources")], [1, 1]);
});

test("loadSource refuses a folder that does not fit, and writes nothing", async (t) => {
  const library = await copyOf(t, template.dir);
  const job = newJob(library);
  await review(library, job.id);
  const good = join(library, "jobs", job.id);
  const name = (file: string) => `harbour-log.${file}`;
  const rewrite = (file: string, change: (text: string) => string) =>
    writeFileSync(file, change(readFileSync(file, "utf8")));

  const cases: [string, (dir: string) => void, RegExp][] = [
    [
      "dtype",
      (dir) => rewrite(join(dir, name("profile.json")), (text) => text.replace('"none"', '"q8"')),
      /^the vectors do not fit this index: dtype "q8" where the index has "none"$/,
    ],
    [
      "short",
      (dir) => truncateSync(join(dir, name("f32")), 3 * DIMENSIONS * 4),
      /does not hold one vector for each of its 4 chunks/,
    ],
    [
      "order",
      (dir) => rewrite(join(dir, name("ids")), (text) => `${text.trimEnd().split("\n").reverse().join("\n")}\n`),
      /does not hold the ids of its chunks in their order/,
    ],
    [
      "changed",
      (dir) => rewrite(join(dir, name("jsonl")), (text) => text.replace("lamp oil", "lamp wax")),
      /changed after they were embedded/,
    ],
  ];
  const before = stateOf(indexOf(library));
  const db = openIndex(indexOf(library));
  try {
    for (const [label, change, message] of cases) {
      const dir = join(library, "broken", label);
      cpSync(good, dir, { recursive: true });
      change(dir);
      assert.throws(
        () => loadSource(db, "harbour-log", dir),
        (error: Error) => message.test(error.message) && error instanceof VectorProfileMismatch === (label === "dtype"),
        label,
      );
    }
    assert.deepEqual(stateOf(indexOf(library)), before);
    // The untouched folder loads, so each case above failed for its own change.
    const loaded = loadSource(db, "harbour-log", good);
    assert.deepEqual([loaded.chunks, loaded.changeId], [4, readMeta(db).change_id]);
  } finally {
    db.close();
  }
});

test("vectors that no longer fit the index are removed, and a resume embeds again", async () => {
  const setDtype = (value: string) =>
    inspect(indexOf(home.dir), (db) => db.prepare("update meta set value = ? where key = 'embed_dtype'").run(value));
  const job = newJob(home.dir);
  const db = openAppDatabase();
  const run = async (onDone: () => void) => {
    const stages: string[] = [];
    assert.equal(claimJob(db, job.id), true);
    const result = await runJob(db, job.id, {
      signal: new AbortController().signal,
      report: () => {},
      onStage(stage, status) {
        stages.push(`${status} ${stage}`);
        if (stage === "embed" && status === "done") onDone();
      },
    });
    return { result, stages };
  };
  try {
    const failed = await run(() => setDtype("fp32"));
    assert.equal(failed.result.state, "failed");
    assert.match(failed.result.error!, /^these vectors were made with another model .* Resume the job and it embeds again\.$/);
    for (const file of ["harbour-log.f32", "harbour-log.ids", "harbour-log.profile.json", "index.json"]) {
      assert.equal(existsSync(jobFile(home.dir, job.id, file)), false, file);
    }
    assert.equal(existsSync(guardOf(home.dir, job.id)), false);

    setDtype("none");
    const again = await run(() => {});
    assert.deepEqual(again.result, { state: "review" });
    assert.ok(again.stages.includes("start embed"), String(again.stages));
  } finally {
    db.close();
  }
});

test("a job killed inside the load has a complete guard copy after a resume", async (t) => {
  const library = await copyOf(t, template.dir);
  const live = stateOf(indexOf(library));
  const job = newJob(library);
  assertKilled(await runJobProcess(library, job.id, { BOOKS_MCP_FAIL_AT: "load:in-transaction" }));
  assert.equal(existsSync(jobFile(library, job.id, "index.json")), false);

  const run = await review(library, job.id);
  assert.deepEqual(run.stages.slice(-5), ["skip embed", "start index", "done index", "start guard", "done guard"]);
  const guard = guardOf(library, job.id);
  assert.deepEqual(
    stateOf(guard).counts,
    live.counts.map((n) => n + 4),
  );
  assert.equal(sourceRow(guard, "harbour-log")!.job_id, job.id);
  assert.deepEqual(stateOf(indexOf(library)), live);
});

// Puts the files of a reviewed job into the live index of its library.
function intoLive(library: string, id: string, slug: string): void {
  const db = openIndex(indexOf(library));
  try {
    loadSource(db, slug, join(library, "jobs", id));
  } finally {
    db.close();
  }
}

// A source that is in the live index before the case starts.
async function liveSource(library: string, slug: string, chunks: number): Promise<void> {
  const job = newJob(library, { slug, chunks });
  await review(library, job.id);
  intoLive(library, job.id, slug);
}

// Two sections that share no sentence with `sections`, so a new row is told from an old one.
const COOPER_NOTES = `# Cooper Notes

## Staves

The cooper soaks the oak staves in the rain barrel overnight.

## Hoops

The cooper hammers each iron hoop until the seam stops weeping.
`;

test("replacing a source leaves a source whose slug starts the same way", async (t) => {
  const library = await copyOf(t, template.dir);
  const index = indexOf(library);
  await liveSource(library, "alpha", 4);
  await liveSource(library, "alpha-2", 3);
  const neighbour = rowsOf(index, "alpha-2");
  assert.deepEqual([neighbour.chunks.length, neighbour.vectors.length, neighbour.texts.length], [3, 3, 3]);
  const counts = stateOf(index).counts;

  const job = newJob(library, { slug: "alpha", chunks: 2 });
  writeFileSync(join(library, "alpha.dropped.md"), COOPER_NOTES);
  await review(library, job.id);
  intoLive(library, job.id, "alpha");

  assert.deepEqual(rowsOf(index, "alpha-2"), neighbour);
  const now = rowsOf(index, "alpha");
  assert.deepEqual([now.chunks.length, now.vectors.length, now.texts.length], [2, 2, 2]);
  assert.ok(now.chunks.every((row) => String(row.text).includes("cooper")));
  // Four old rows left and two came, so no old row of alpha stays in any of the three tables.
  assert.deepEqual(
    stateOf(index).counts,
    counts.map((n) => n - 2),
  );
});

test("a job never moves a source to another shelf", async (t) => {
  const library = await copyOf(t, template.dir);
  const index = indexOf(library);
  await liveSource(library, "tide-notes", 3);
  const job = newJob(library, { slug: "tide-notes", chunks: 2 });
  await review(library, job.id);

  // The job is made to name another shelf, as when the library moved on while the job waited.
  const described = jobFile(library, job.id, "source.json");
  const made = readFileSync(described, "utf8");
  const moved = JSON.parse(made);
  assert.equal(moved.jobId, job.id);
  moved.source.shelfId = "ai";
  moved.shelf = { ...HARBOUR, id: "ai", toolName: "search_ai_knowledge", title: "AI" };
  writeFileSync(described, JSON.stringify(moved));

  const kept = () => ({
    rows: rowsOf(index, "tide-notes"),
    row: sourceRow(index, "tide-notes"),
    shelves: inspect(index, (db) => db.prepare("select * from shelves order by position").all()),
  });
  const before = kept();
  assert.equal(before.row!.shelf_id, "product");
  assert.throws(
    () => intoLive(library, job.id, "tide-notes"),
    /is on the shelf "product" in the library, and this job would move it to "ai"/,
  );
  assert.deepEqual(kept(), before);

  writeFileSync(described, made);
  intoLive(library, job.id, "tide-notes");
  assert.equal(rowsOf(index, "tide-notes").chunks.length, 2);
  assert.equal(sourceRow(index, "tide-notes")!.job_id, job.id);
});
