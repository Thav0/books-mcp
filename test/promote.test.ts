// `node src/cli.ts promote <id>` and `discard <id>` as a person runs them: what goes live, what stays as it
// was, and what is thrown away. Each case runs on a library of its own, with invented text.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, test } from "node:test";
import { readCatalog, readSeed } from "../src/catalog.ts";
import { openAppDatabase, type Db } from "../src/db.ts";
import { createJob, getJob, listJobs } from "../src/pipeline/jobs.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import {
  cli,
  copyOf,
  indexOf,
  inspect,
  journalModeOf,
  printed,
  rankings,
  ROOT,
  stateOf,
} from "./helpers/library-commands.ts";
import { startServer, type Answered } from "./helpers/mcp-client.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

// Three short sections, one chunk each. Their words also answer guard queries, so the new source is ranked.
const NIGHT_LOG = `# Night Log

## Sandbar watch

The night keeper marks the ebb neap sandbar on a slate before the ferry leaves.

## Orchard guest

A guest from the orchard asks about apiary nectar while the kettle boils on the quay.

## Wire check

The porter sees a pantograph spark above the tram line behind the boat house.
`;

// Two chunks, fewer than any source of the fixture has, and without the words of any guard query.
const SHORT_NOTES = `# Harbour Notes

## Slipway

The harbour master paints the slipway rail green before the autumn regatta.

## Chart room

The mate rolls each old chart and ties it with a blue ribbon in the chart room.
`;

function dropped(library: string, slug: string, markdown: string): string {
  const folder = join(library, "dropped");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${slug}.md`);
  writeFileSync(file, markdown);
  return file;
}

// `import` to the end of its stages. It gives the job id.
function importToReview(library: string, slug: string, markdown: string, shelf = "product", ...options: string[]) {
  const result = cli(library, "import", dropped(library, slug, markdown), "--shelf", shelf, ...options);
  assert.equal(result.status, 0, result.stderr);
  return /^job (\S+)$/m.exec(result.stdout)![1]!;
}

// The sources of these tests move guarded lists on purpose, so each promote carries the yes of the owner.
// What the guard does to a promote has its own tests in promote-guard.test.ts.
const ACCEPT = ["--accept", "the lists move on purpose"];

// For a command that has to succeed.
const command = (library: string, ...args: string[]) => printed(library, "src/cli.ts", ...args);

function withJobs<T>(library: string, use: (db: Db) => T): T {
  const db = openAppDatabase(join(library, "db", "app.sqlite"));
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const jobRow = (library: string, id: string) => withJobs(library, (db) => getJob(db, id)!);

// "live" or "not live", as the line of this job in `jobs` ends.
function listed(library: string, id: string): string {
  const line = command(library, "jobs")
    .split("\n")
    .find((row) => row.startsWith(id));
  assert.ok(line, "the job is not listed");
  return line.split("  ").at(-1)!;
}

const jobFolder = (library: string, id: string) => join(library, "jobs", id);

const namesIn = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);

const guardFiles = (library: string, id: string) =>
  namesIn(join(library, "tmp")).filter((name) => name.startsWith(`guard-${id}.sqlite`));

const automaticBackups = (library: string) =>
  namesIn(join(library, "backups")).filter((name) => name.endsWith(".sqlite") && !name.startsWith("migrate-"));

const sourceRow = (library: string, slug: string) =>
  inspect(indexOf(library), (db) => db.prepare("select * from sources where slug = ?").get(slug)) as
    | Record<string, unknown>
    | undefined;

// The rows of one source in the three tables, with its vectors.
const rowsOf = (library: string, book: string) =>
  inspect(indexOf(library), (db) => {
    const ids = "id in (select id from chunks where book = ?)";
    return [
      db.prepare("select * from chunks where book = ? order by id").all(book),
      db.prepare(`select id, embedding from chunks_vec where ${ids} order by id`).all(book),
      db.prepare(`select * from chunks_fts where ${ids} order by id`).all(book),
    ];
  });

const liveState = (library: string) => ({ ...stateOf(indexOf(library)), rankings: rankings(library) });

// A hash for every file under these folders.
function filesUnder(library: string, ...folders: string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const folder of folders) {
    for (const entry of readdirSync(join(library, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      found[relative(library, file)] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  }
  return found;
}

test("promote backs the index up, then makes live what the guard copy holds", async (t) => {
  const library = await copyOf(t, template.dir);
  const before = stateOf(indexOf(library));
  const id = importToReview(library, "night-log", NIGHT_LOG);

  // The guard copy as the index of a library of its own, to rank the guard queries on it.
  const probe = await copyOf(t, library);
  for (const name of readdirSync(join(probe, "db"))) {
    if (name.startsWith("books.sqlite")) rmSync(join(probe, "db", name));
  }
  for (const name of guardFiles(library, id)) {
    cpSync(join(library, "tmp", name), indexOf(probe) + name.slice(`guard-${id}.sqlite`.length));
  }
  const measured = rankings(probe);
  assert.ok(measured.some((row) => row.hybrid.some((hit) => hit.startsWith("night-log#"))));
  assert.deepEqual(stateOf(indexOf(library)), before);
  assert.deepEqual(automaticBackups(library), []);

  const output = command(library, "promote", id, ...ACCEPT);
  const made = automaticBackups(library);
  assert.equal(made.length, 1, String(made));
  assert.match(output, new RegExp(`^backup made: ${made[0]}$`, "m"));
  assert.match(output, /^promoted: night-log, 3 chunks, the index was locked for \d+ ms$/m);
  assert.deepEqual(stateOf(join(library, "backups", made[0]!)), before);

  const now = stateOf(indexOf(library));
  assert.deepEqual(
    now.counts,
    before.counts.map((n) => n + 3),
  );
  assert.notEqual(now.changeId, before.changeId);
  assert.deepEqual(rankings(library), measured);
  assert.ok(readSeed(join(library, "catalog.json")).sources.some((source) => source.slug === "night-log"));
  assert.equal(jobRow(library, id).state, "done");
  assert.equal(listed(library, id), "live");
  assert.deepEqual(guardFiles(library, id), []);
  assert.ok(existsSync(join(jobFolder(library, id), "night-log.jsonl")));
});

test("a promote whose backup cannot be written changes nothing, and the job waits on", async (t) => {
  const library = await copyOf(t, template.dir);
  const id = importToReview(library, "night-log", NIGHT_LOG);
  const before = liveState(library);
  // A plain file where the folder of the backups would be.
  rmSync(join(library, "backups"), { recursive: true });
  writeFileSync(join(library, "backups"), "not a folder");

  const result = cli(library, "promote", id, ...ACCEPT);
  assert.equal(result.status, 1, result.stdout);
  const line = result.stderr.trimEnd();
  assert.ok(line.includes("backups") && !line.includes("\n"), result.stderr);
  assert.deepEqual(liveState(library), before);
  const job = jobRow(library, id);
  assert.deepEqual([job.state, job.error], ["review", line]);

  // With the folder back, the same job goes in and keeps no old line.
  rmSync(join(library, "backups"));
  command(library, "promote", id, ...ACCEPT);
  assert.deepEqual([jobRow(library, id).state, jobRow(library, id).error], ["done", null]);
});

test("promote asks for no marker: a library without one hears that the job is not there", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  const id = randomUUID();
  const result = cli(library.dir, "promote", id);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stderr, `there is no job "${id}"\n`);
  assert.equal(existsSync(indexOf(library.dir)), false);
});

test("discard removes the guard copy and the folder of the job, and nothing of the live source", async (t) => {
  const library = await copyOf(t, template.dir);
  mkdirSync(join(library, "raw"), { recursive: true });
  writeFileSync(join(library, "raw", "shape-up.txt"), "An invented page about a harbour bell.\n");
  const snapshot = () => ({
    state: stateOf(indexOf(library)),
    rows: rowsOf(library, "shape-up"),
    files: filesUnder(library, "raw", "markdown", "chunks", "backups"),
  });
  const before = snapshot();
  assert.ok(before.rows[0]!.length > 2);

  const id = importToReview(library, "shape-up", SHORT_NOTES);
  assert.ok(guardFiles(library, id).length > 0 && existsSync(jobFolder(library, id)));
  command(library, "discard", id);

  assert.deepEqual(guardFiles(library, id), []);
  assert.equal(existsSync(jobFolder(library, id)), false);
  assert.equal(jobRow(library, id).state, "discarded");
  assert.deepEqual(snapshot(), before);
});

test("discard refuses a live job, a queued job and a wrong id, and runs again on a discarded job", async (t) => {
  const library = await copyOf(t, template.dir);
  const live = importToReview(library, "night-log", NIGHT_LOG);
  command(library, "promote", live, ...ACCEPT);
  // The folder that the wrong id below would name as the folder of a job.
  mkdirSync(join(library, "x"));
  writeFileSync(join(library, "x", "keep.txt"), "kept");
  const queued = withJobs(library, (db) =>
    createJob(db, {
      source: {
        slug: "tide-notes",
        shelfId: "product",
        title: "Tide Notes",
        shortTitle: "Tide",
        kind: "notes",
        localOnly: false,
        licenceNote: null,
      },
      shelf: null,
      originName: "tide-notes.md",
      inputPath: dropped(library, "tide-notes", SHORT_NOTES),
    }),
  ).id;

  const state = stateOf(indexOf(library));
  const refused: [string, RegExp][] = [
    [live, /^job \S+ is live: its source is in the index, so nothing was removed\n$/],
    ["../x", /^"\.\.\/x" is not a job id\n$/],
    [queued, new RegExp(`^job ${queued} is queued\\. Cancel it first: node src/cli\\.ts jobs cancel ${queued}\n$`)],
  ];
  for (const [id, message] of refused) {
    const result = cli(library, "discard", id);
    assert.equal(result.status, 1, id);
    assert.match(result.stderr, message);
  }
  assert.ok(existsSync(jobFolder(library, live)));
  assert.ok(existsSync(join(library, "x", "keep.txt")));
  assert.deepEqual([jobRow(library, live).state, jobRow(library, queued).state], ["done", "queued"]);
  assert.deepEqual(stateOf(indexOf(library)), state);

  const waiting = importToReview(library, "bell-notes", SHORT_NOTES);
  command(library, "discard", waiting);
  command(library, "discard", waiting);
  assert.equal(jobRow(library, waiting).state, "discarded");
});

test("a source that a restore took out of the index can be promoted a second time", async (t) => {
  const library = await copyOf(t, template.dir);
  const before = stateOf(indexOf(library));
  const id = importToReview(library, "night-log", NIGHT_LOG);
  const backup = /^backup made: (\S+)$/m.exec(command(library, "promote", id, ...ACCEPT))![1]!;
  assert.equal(listed(library, id), "live");

  command(library, "restore", backup);
  assert.deepEqual(stateOf(indexOf(library)).counts, before.counts);
  assert.equal(listed(library, id), "not live");

  assert.match(command(library, "promote", id, ...ACCEPT), /^staged again: /m);
  assert.deepEqual(
    stateOf(indexOf(library)).counts,
    before.counts.map((n) => n + 3),
  );
  assert.equal(sourceRow(library, "night-log")!.job_id, id);
  assert.equal(listed(library, id), "live");
  assert.equal(jobRow(library, id).state, "done");
  const third = cli(library, "promote", id, ...ACCEPT);
  assert.equal(third.status, 1, third.stdout);
  assert.match(third.stderr, /^job \S+ is live already: its source is in the index\n$/);
});

test("vectors of another model send the job back to the embed stage, and nothing goes live", async (t) => {
  const library = await copyOf(t, template.dir);
  const id = importToReview(library, "night-log", NIGHT_LOG);
  const before = liveState(library);
  const setDtype = (value: string) =>
    inspect(indexOf(library), (db) => db.prepare("update meta set value = ? where key = 'embed_dtype'").run(value));
  setDtype("q8");

  const result = cli(library, "promote", id, ...ACCEPT);
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stderr,
    new RegExp(`^the vectors of job ${id} were made with another embedding model .* jobs resume ${id}\n$`),
  );
  const job = jobRow(library, id);
  assert.deepEqual([job.state, job.error], ["interrupted", result.stderr.trimEnd()]);
  // The guard result and the yes of the owner were about the old vectors, so they are gone as well.
  for (const name of ["night-log.f32", "night-log.ids", "night-log.profile.json", "index.json", "guard.json", "accepted.json"]) {
    assert.equal(existsSync(join(jobFolder(library, id), name)), false, name);
  }
  assert.deepEqual(guardFiles(library, id), []);
  setDtype("none");
  assert.deepEqual(liveState(library), before);

  command(library, "jobs", "resume", id);
  assert.equal(jobRow(library, id).state, "review");
});

test("on a library with no index, promote makes one that the server answers from", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  writeFileSync(join(library.dir, ".fixture-library"), "");
  const id = importToReview(library.dir, "night-log", NIGHT_LOG, "harbour");
  assert.equal(existsSync(indexOf(library.dir)), false);

  command(library.dir, "promote", id, ...ACCEPT);
  assert.equal(inspect(indexOf(library.dir), journalModeOf), "wal");
  assert.deepEqual(stateOf(indexOf(library.dir)).counts, [3, 3, 3]);
  const catalog = inspect(indexOf(library.dir), readCatalog);
  assert.deepEqual(
    [catalog.shelves.map((shelf) => shelf.id), catalog.sources.map((source) => source.slug)],
    [["harbour"], ["night-log"]],
  );
  assert.deepEqual(automaticBackups(library.dir), []);

  const server = startServer(join(ROOT, "src/server.ts"), {
    BOOKS_MCP_HOME: library.dir,
    BOOKS_MCP_EMBEDDER: "fake",
  });
  try {
    await server.initialize();
    const answers = await server.callEach({
      list: { name: "list_library", arguments: {} },
      search: { name: "search_harbour_knowledge", arguments: { query: "pantograph spark tram line" } },
    });
    const textOf = ({ result }: Answered) =>
      (result as { content: { text: string }[] }).content.map((block) => block.text).join("\n");
    assert.equal(textOf(answers.list!), "night-log: Night Log (shelf harbour, tool search_harbour_knowledge)");
    assert.match(textOf(answers.search!), /^Source: night-log > /);
    assert.match(textOf(answers.search!), /pantograph spark above the tram line/);
  } finally {
    await server.close();
  }
});

test("a source of the old scripts is replaced as a whole, and the other sources rank as before", async (t) => {
  const library = await copyOf(t, template.dir);
  const { counts } = stateOf(indexOf(library));
  const old = rowsOf(library, "shape-up")[0]!.length;
  const before = rankings(library);
  assert.ok(old > 2);
  assert.equal(sourceRow(library, "shape-up")!.job_id, null);
  assert.match(JSON.stringify(rowsOf(library, "shape-up")[0]), /lantern/);

  const id = importToReview(library, "shape-up", SHORT_NOTES);
  command(library, "promote", id, ...ACCEPT);

  const expected = counts.map((n) => n - old + 2);
  assert.deepEqual(stateOf(indexOf(library)).counts, expected);
  const distinct = inspect(indexOf(library), (db) =>
    ["chunks", "chunks_vec", "chunks_fts"].map(
      (table) => (db.prepare(`select count(distinct id) as n from ${table}`).get() as { n: number }).n,
    ),
  );
  assert.deepEqual(distinct, expected);
  assert.equal(rowsOf(library, "shape-up")[0]!.length, 2);
  assert.doesNotMatch(JSON.stringify(rowsOf(library, "shape-up")[0]), /lantern/);
  assert.equal(sourceRow(library, "shape-up")!.job_id, id);

  const now = rankings(library);
  // The ai shelf does not hold this source, so its lists are the same to the last place.
  assert.deepEqual(
    now.filter((row) => row.shelf === "ai"),
    before.filter((row) => row.shelf === "ai"),
  );
  // Each of these is answered by one other source of the same shelf only.
  for (const query of ["apiary nectar", "pantograph spark"]) {
    const [was, is] = [before, now].map((rows) => rows.find((row) => row.query === query)!);
    assert.deepEqual([is!.fts, is!.vector[0], is!.hybrid[0]], [was!.fts, was!.vector[0], was!.hybrid[0]], query);
    assert.doesNotMatch(is!.hybrid[0]!, /^shape-up#/);
  }
});

test("an import of a live slug keeps what its catalog row says, and only --title changes the titles", async (t) => {
  const library = await copyOf(t, template.dir);
  // Values that an import of a new source would never give, so a row written from scratch shows.
  inspect(indexOf(library), (db) =>
    db
      .prepare(
        "update sources set short_title = 'Almanac', kind = 'course', local_only = 1, licence_note = ? where slug = 'inspired'",
      )
      .run("Invented licence: for the reading room only"),
  );
  const kept = () => {
    const row = sourceRow(library, "inspired")!;
    return [row.title, row.short_title, row.kind, row.local_only, row.licence_note];
  };
  const before = kept();

  command(library, "promote", importToReview(library, "inspired", SHORT_NOTES), ...ACCEPT);
  assert.deepEqual(kept(), before);

  // The same file under the same slug, so the import has to be told that this is wanted.
  const renamed = importToReview(library, "inspired", SHORT_NOTES, "product", "--title", "Second Almanac", "--allow-duplicate");
  command(library, "promote", renamed, ...ACCEPT);
  assert.deepEqual(kept(), ["Second Almanac", "Second Almanac", ...before.slice(2)]);

  const jobs = () => withJobs(library, (db) => listJobs(db).length);
  const count = jobs();
  const result = cli(library, "import", dropped(library, "inspired", SHORT_NOTES), "--shelf", "ai", "--allow-duplicate");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /^"inspired" is on the shelf "product" in the library\. .*\n$/);
  assert.equal(jobs(), count);
});
