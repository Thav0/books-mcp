// An experiment on a fixture library: what a run leaves in the live index (nothing), what its copy holds, and
// what a promote, a discard and the command do. All text is invented. The library has small chunks in one
// source of the old scripts and in one source that a job imported.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Chunk } from "../src/ingest/chunk.ts";
import { makeTempLibrary, writeFixtureFiles } from "./fixtures/library.ts";

const template = await makeTempLibrary();
const library = await makeTempLibrary();
// src/paths.ts reads the folder once, so it is set before the first import of anything in src/.
process.env.BOOKS_MCP_HOME = library.dir;

const { assertKilled, envOf, indexOf, inspect, printed, ROOT, stateOf } = await import("./helpers/library-commands.ts");
const {
  chunkFileOf,
  discardExperiment,
  experimentCommand,
  formatExperiment,
  listExperiments,
  promoteExperiment,
  readExperiment,
  runExperiment,
} = await import("../src/quality/experiment.ts");
const { backupIndex, listBackups } = await import("../src/backup.ts");
const { acquireWriterLock, openAppDatabase, openIndex, readMeta, touchChangeId } = await import("../src/db.ts");
const { getEmbedder } = await import("../src/embedding.ts");
const { runEval } = await import("../src/quality/eval.ts");
const { readGolden } = await import("../src/quality/golden.ts");
const { searchHybrid, searchVector } = await import("../src/search.ts");

const MERGE = { name: "merge-small-chunks", minTokens: 50 } as const;
const PATIENT = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };
const quiet = () => {};

const QUAY_NOTES = `
## Part 4

### Quay notes

Gulls nest under the quay and the keeper leaves them be.

### Quay notes

A coil of old rope dries beside the boat house door.
`;

const HARBOUR_LOG = `# Harbour Log

## Watch

The keeper writes the lamp oil into the blue ledger.

## Watch

The mate paints the slipway rail green before the regatta.

## Chart room

The porter rolls each old chart and ties it with ribbon.
`;

const NIGHT_LOG = `# Night Log

## Sandbar watch

The night keeper marks the ebb neap sandbar on a slate before the ferry leaves.
`;

function importAndPromote(dir: string, slug: string, markdown: string): void {
  const file = join(dir, "dropped", `${slug}.md`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, markdown);
  const output = printed(dir, "src/cli.ts", "import", file, "--shelf", "product");
  // The text answers a guard query on purpose, so the promote carries the yes of the owner.
  printed(dir, "src/cli.ts", "promote", /^job (\S+)$/m.exec(output)![1]!, "--accept", "the lists move on purpose");
}

before(async () => {
  await writeFixtureFiles(template.dir);
  appendFileSync(join(template.dir, "markdown", "inspired.md"), QUAY_NOTES);
  printed(template.dir, "src/ingest/chunk.ts");
  printed(template.dir, "test/old-server/embed.ts");
  printed(template.dir, "src/cli.ts", "migrate");
  importAndPromote(template.dir, "harbour-log", HARBOUR_LOG);
});

// The paths of the library are fixed for this process, so each test gets the same folder made new.
beforeEach(() => {
  rmSync(library.dir, PATIENT);
  cpSync(template.dir, library.dir, { recursive: true });
});

after(async () => {
  await library.remove();
  await template.remove();
});

const live = () => indexOf(library.dir);
const experiments = () => join(library.dir, "experiments");
const copyPath = (id: string) => join(experiments(), id, "index.sqlite");
const madeFile = (id: string, slug: string, extension: string) => join(experiments(), id, slug, `${slug}.${extension}`);
const backups = () => listBackups().map((file) => file.name);

const chunkRows = (file: string) =>
  inspect(file, (db) =>
    db.prepare("select id, book, headings, text, timestamp, tokens from chunks order by book, rowid").all(),
  ) as { id: string; book: string; headings: string; text: string }[];

const vectorsIn = (file: string) =>
  inspect(file, (db) => {
    const rows = db.prepare("select id, embedding from chunks_vec").all() as { id: string; embedding: Uint8Array }[];
    return new Map(rows.map((row) => [row.id, Buffer.from(row.embedding)]));
  });

const chunksIn = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Chunk);

const contentsOf = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [file, readFileSync(file, "base64")]);

test("a run ends ready, lists the sources it changed and shows a Before and an After column", async () => {
  const run = await runExperiment(MERGE);
  const total = chunkRows(live()).length;

  assert.equal(run.state, "ready");
  assert.deepEqual(readExperiment(run.id), run);
  assert.deepEqual(listExperiments().map((e) => e.id), [run.id]);
  assert.deepEqual(
    run.sources.map((s) => [s.slug, s.chunksBefore, s.chunksAfter, s.reused, s.embedded]),
    [["inspired", 11, 10, 9, 1], ["harbour-log", 3, 2, 1, 1]],
  );
  assert.equal(run.sources[0]!.chunkFile, join(library.dir, "chunks", "inspired.jsonl"));
  assert.equal(dirname(dirname(run.sources[1]!.chunkFile)), join(library.dir, "jobs"));
  assert.deepEqual(run.comparison.chunks, { before: total, after: total - 2 });
  assert.equal(run.comparison.compared, 12);
  assert.equal(run.baseChangeId, stateOf(live()).changeId);
  assert.notEqual(run.copyChangeId, run.baseChangeId);

  const table = formatExperiment(run);
  assert.match(table[1]!, /^ +Before +After$/);
  assert.match(table[2]!, new RegExp(`^  chunks +${total} +${total - 2}$`));
  for (const mode of ["vector", "hybrid"]) {
    for (const shelf of ["product", "ai", "all shelves"]) {
      const line = table.find((candidate) => candidate.startsWith(`  ${mode} ${shelf} `));
      assert.match(line ?? "", /( +\d\.\d{3}){6}$/, `${mode} ${shelf}`);
    }
  }
  assert.ok(table.includes("  harbour-log: 3 to 2 chunks, 1 vectors reused, 1 embedded"));
  for (const row of chunkRows(copyPath(run.id))) {
    assert.ok(table.every((line) => !line.includes(row.text.slice(0, 30))), `a line holds the text of ${row.id}`);
  }

  const flip = { question: "which bell is it", book: "inspired", mode: "vector", before: 2, after: null } as const;
  const moved = formatExperiment({ ...run, comparison: { ...run.comparison, flips: [flip] } });
  assert.ok(moved.includes("  vector: which bell is it (2 to miss)"));
  const unmeasured = formatExperiment({ ...run, comparison: { ...run.comparison, compared: 0 } });
  assert.ok(unmeasured.some((line) => line.includes("the eval measured nothing")));
});

test("the first eval measures the index as it was, and the second the copy", async () => {
  // A question that both small quay notes answer better than its own chunk, so the merge moves its rank.
  const question = "gulls nest under quay keeper leaves coil rope boat house door porter ribbon";
  const line = JSON.stringify({ question, book: "harbour-log", heading: "Chart room" });
  appendFileSync(join(library.dir, "eval", "questions.jsonl"), `${line}\n`);
  const measured = async (file: string) => {
    const db = openIndex(file);
    try {
      return (await runEval(db, readGolden())).metrics;
    } finally {
      db.close();
    }
  };

  const run = await runExperiment(MERGE);

  const expected = { before: await measured(live()), after: await measured(copyPath(run.id)) };
  assert.notDeepEqual(expected.before, expected.after);
  assert.deepEqual(run.comparison.metrics, expected);
  assert.equal(run.comparison.compared, 13);
});

test("a run leaves the live index and the chunk files as they were", async () => {
  // The app database holds the cache of query vectors. It is made first, so it does not count as new.
  openAppDatabase().close();
  const snapshot = () => ({
    bytes: readFileSync(live()),
    beside: readdirSync(join(library.dir, "db")).sort(),
    state: stateOf(live()),
    chunks: contentsOf(join(library.dir, "chunks")),
    jobs: contentsOf(join(library.dir, "jobs")),
  });
  const before = snapshot();

  await runExperiment(MERGE);

  assert.deepEqual(snapshot(), before);
});

test("only the changed chunks are embedded, and the others keep their vector byte for byte", async () => {
  // A vector that no embedder makes, on a chunk that moves from place 2 to place 1.
  const marked = new Float32Array(768);
  marked[767] = 1;
  inspect(live(), (db) => {
    db.prepare("delete from chunks_vec where id = ?").run("harbour-log#2");
    db.prepare("insert into chunks_vec (id, embedding) values (?, ?)").run("harbour-log#2", marked);
  });
  const embedder = getEmbedder();
  const original = embedder.embedDocuments;
  const calls: string[][] = [];
  embedder.embedDocuments = (texts) => {
    calls.push(texts);
    return original(texts);
  };

  let run;
  try {
    run = await runExperiment(MERGE);
  } finally {
    embedder.embedDocuments = original;
  }

  const textOf = (headings: string[], text: string) => `${headings.join(" > ")}\n\n${text}`;
  const rows = chunkRows(live());
  const before = vectorsIn(live());
  const after = vectorsIn(copyPath(run.id));
  const known = new Map(rows.map((r) => [textOf(JSON.parse(r.headings) as string[], r.text), before.get(r.id)!]));
  const changed: string[] = [];
  for (const { slug } of run.sources) {
    for (const chunk of chunksIn(madeFile(run.id, slug, "jsonl"))) {
      const text = textOf(chunk.headings, chunk.text);
      const kept = known.get(text);
      if (!kept) changed.push(text);
      const wanted = kept ?? Buffer.from((await original([text]))[0]!.buffer);
      assert.deepEqual(after.get(chunk.id), wanted, chunk.id);
    }
  }
  assert.equal(changed.length, 2);
  assert.deepEqual(calls, changed.map((text) => [text]));
  assert.deepEqual(after.get("harbour-log#1"), Buffer.from(marked.buffer));
});

test("the copy holds one row in each table for each new chunk, and a search finds a merged one", async () => {
  const run = await runExperiment(MERGE);

  const copy = openIndex(copyPath(run.id));
  try {
    for (const { slug } of run.sources) {
      const wanted = chunksIn(madeFile(run.id, slug, "jsonl")).map((chunk) => chunk.id).sort();
      for (const table of ["chunks", "chunks_vec", "chunks_fts"]) {
        const ids = (copy.prepare(`select id from ${table}`).all() as { id: string }[]).map((row) => row.id);
        assert.deepEqual(ids.filter((id) => id.startsWith(`${slug}#`)).sort(), wanted, `${table} of ${slug}`);
      }
    }
    for (const search of [searchVector, searchHybrid]) {
      const [hit] = await search(copy, "keeper lamp oil blue ledger slipway rail regatta", 3, ["harbour-log"]);
      assert.match(hit!.text, /lamp oil into the blue ledger\.\n\nThe mate paints the slipway/);
    }
    assert.equal(readMeta(copy).chunk_merge_under, "50");
  } finally {
    copy.close();
  }
});

test("a promote makes the live index equal to the copy, after a backup, and replaces the chunk files", async () => {
  // Ten backups of older states, so the one that the promote makes is one too many.
  for (let i = 0; i < 10; i++) {
    inspect(live(), touchChangeId);
    await backupIndex();
  }
  inspect(live(), touchChangeId);
  const run = await runExperiment(MERGE);
  const rowsBefore = chunkRows(live());
  const oldFiles = run.sources.map((source) => readFileSync(source.chunkFile));
  const backupsBefore = backups();
  rmSync(join(library.dir, "catalog.json"));

  await promoteExperiment(run.id, quiet);

  assert.equal(listBackups().filter((file) => file.kind === "automatic").length, 10);

  assert.equal(stateOf(live()).changeId, run.copyChangeId);
  assert.deepEqual(chunkRows(live()), chunkRows(copyPath(run.id)));
  assert.deepEqual(vectorsIn(live()), vectorsIn(copyPath(run.id)));
  assert.equal(inspect(live(), readMeta).chunk_merge_under, "50");
  const made = backups().filter((name) => !backupsBefore.includes(name));
  assert.equal(made.length, 1);
  assert.deepEqual(chunkRows(join(library.dir, "backups", made[0]!)), rowsBefore);
  for (const [i, { slug, chunkFile }] of run.sources.entries()) {
    assert.deepEqual(readFileSync(chunkFile), readFileSync(madeFile(run.id, slug, "jsonl")));
    assert.deepEqual(readFileSync(madeFile(run.id, slug, "before.jsonl")), oldFiles[i]);
  }
  const jobFolder = dirname(run.sources[1]!.chunkFile);
  for (const extension of ["ids", "f32", "profile.json"]) {
    const name = `harbour-log.${extension}`;
    assert.deepEqual(readFileSync(join(jobFolder, name)), readFileSync(madeFile(run.id, "harbour-log", extension)), name);
  }
  // The folder of the old scripts gets the chunk file and nothing else.
  assert.deepEqual(readdirSync(join(library.dir, "chunks")).filter((n) => n.startsWith("inspired")), ["inspired.jsonl"]);
  assert.match(readFileSync(join(library.dir, "catalog.json"), "utf8"), /harbour-log/);
  assert.equal(readExperiment(run.id)!.state, "promoted");

  await assert.rejects(promoteExperiment(run.id, quiet), /is promoted already/);
  await assert.rejects(runExperiment(MERGE), /already merges chunks under 50 tokens/);
  // The files and the index agree, so a run with another number passes the check of every source.
  assert.deepEqual((await runExperiment({ ...MERGE, minTokens: 60 })).sources, []);
  discardExperiment(run.id);
  assert.equal(existsSync(join(experiments(), run.id)), false);
});

test("an experiment that changes no source still moves the change id and records the setting", async () => {
  const run = await runExperiment(MERGE, { sources: ["shape-up"] });

  assert.deepEqual(run.sources, []);
  assert.notEqual(run.copyChangeId, run.baseChangeId);
  assert.ok(formatExperiment(run).includes("no source has a chunk to merge"));
  await promoteExperiment(run.id, quiet);
  assert.equal(stateOf(live()).changeId, run.copyChangeId);
  assert.equal(inspect(live(), readMeta).chunk_merge_under, "50");
});

test("an import that went live while the experiment waited makes it stale, and nothing of it is lost", async () => {
  const run = await runExperiment(MERGE);
  importAndPromote(library.dir, "night-log", NIGHT_LOG);
  const snapshot = () => [readFileSync(live()), backups(), contentsOf(join(library.dir, "chunks"))];
  const before = snapshot();

  await assert.rejects(
    promoteExperiment(run.id, quiet),
    /the library changed since experiment \S+ was made, so nothing was promoted\. Run the experiment again/,
  );

  assert.equal(readExperiment(run.id)!.state, "stale");
  assert.deepEqual(snapshot(), before);
  assert.equal(chunkRows(live()).filter((row) => row.book === "night-log").length, 1);
  await assert.rejects(promoteExperiment(run.id, quiet), /is stale/);
});

test("a chunk file that does not hold the rows of the index stops the run before the copy changes", async () => {
  // The last source of the catalog is broken: the one before it has chunks to merge and stays as it is too.
  const file = inspect(live(), (db) => chunkFileOf(db, "harbour-log"));
  const whole = readFileSync(file, "utf8");
  writeFileSync(file, `${whole.split("\n").filter(Boolean).slice(0, -1).join("\n")}\n`);
  const progress: string[] = [];

  await assert.rejects(
    runExperiment(MERGE, { onProgress: (line) => progress.push(line) }),
    /^Error: the chunk file of "harbour-log" .*--only\.$/,
  );

  const id = /^experiment (\S+):/.exec(progress[0]!)![1]!;
  assert.equal(readExperiment(id), null);
  assert.deepEqual(listExperiments(), []);
  assert.deepEqual(chunkRows(copyPath(id)), chunkRows(live()));
  assert.equal(inspect(copyPath(id), readMeta).chunk_merge_under, undefined);
  discardExperiment(id);
  assert.equal(existsSync(join(experiments(), id)), false);

  // A broken line is refused the same way, and the refusal quotes nothing of it.
  writeFileSync(file, whole.replace('"text":"', '"text":'));
  await assert.rejects(runExperiment(MERGE), (error: Error) => {
    assert.match(error.message, /the chunk file of "harbour-log"/);
    assert.doesNotMatch(error.message, /keeper|\n/);
    return true;
  });
  // The same ids with another text would bring a change into the index that nobody asked for.
  writeFileSync(file, whole.replace("lamp oil", "lamp glass"));
  await assert.rejects(runExperiment(MERGE), /"harbour-log"/);
  const only = await runExperiment(MERGE, { sources: ["inspired"] });
  assert.deepEqual(only.sources.map((s) => s.slug), ["inspired"]);
});

test("an unknown source and a library without an index are refused before any copy", async () => {
  await assert.rejects(runExperiment(MERGE, { sources: ["no-such-book"] }), /there is no source "no-such-book"/);
  rmSync(live());
  await assert.rejects(runExperiment(MERGE), /there is no library to try this on yet/);

  assert.equal(existsSync(experiments()), false);
  assert.equal(existsSync(live()), false);
});

// A promote in a process of its own, which dies at the named point.
function promoteKilled(id: string, point: string): void {
  const module = pathToFileURL(join(ROOT, "src/quality/experiment.ts")).href;
  const code = `const { promoteExperiment } = await import(${JSON.stringify(module)});
await promoteExperiment(${JSON.stringify(id)}, () => {});`;
  const env = envOf(library.dir, { BOOKS_MCP_FAIL_AT: point });
  assertKilled(spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" }));
}

test("a promote waits for the writer lock, and lets go of it in every case", async () => {
  const run = await runExperiment(MERGE);
  process.env.BOOKS_MCP_LOCK_WAIT_MS = "300";
  const lock = acquireWriterLock();
  try {
    await assert.rejects(promoteExperiment(run.id, quiet), /another process is writing/);
  } finally {
    lock.release();
    delete process.env.BOOKS_MCP_LOCK_WAIT_MS;
  }
  assert.equal(readExperiment(run.id)!.state, "ready");
  assert.equal(stateOf(live()).changeId, run.baseChangeId);

  await promoteExperiment(run.id, quiet);
  acquireWriterLock().release();
  await assert.rejects(promoteExperiment(run.id, quiet), /promoted already/);
  acquireWriterLock().release();
});

// For each point: whether the index is replaced by then, and how many chunk files are.
for (const [point, replaced, filesDone] of [
  ["experiment:before-replace", false, 0],
  ["experiment:after-replace", true, 0],
  ["experiment:after-source", true, 1],
] as const) {
  test(`a promote killed at ${point} is finished by the next one`, async () => {
    const run = await runExperiment(MERGE);
    const oldFiles = run.sources.map((source) => readFileSync(source.chunkFile));
    const backupsBefore = backups();

    promoteKilled(run.id, point);

    assert.equal(readExperiment(run.id)!.state, "promoting");
    assert.equal(stateOf(live()).changeId, replaced ? run.copyChangeId : run.baseChangeId);
    const isOld = run.sources.map((source, i) => readFileSync(source.chunkFile).equals(oldFiles[i]!));
    assert.deepEqual(isOld, [0, 1].map((i) => i >= filesDone));
    assert.throws(() => discardExperiment(run.id), /in the middle of a promote/);
    const made = backups().filter((name) => !backupsBefore.includes(name));
    assert.equal(made.length, 1);

    await promoteExperiment(run.id, quiet);

    assert.equal(readExperiment(run.id)!.state, "promoted");
    assert.equal(stateOf(live()).changeId, run.copyChangeId);
    assert.deepEqual(chunkRows(live()), chunkRows(copyPath(run.id)));
    for (const [i, { slug, chunkFile }] of run.sources.entries()) {
      assert.deepEqual(readFileSync(chunkFile), readFileSync(madeFile(run.id, slug, "jsonl")));
      assert.deepEqual(readFileSync(madeFile(run.id, slug, "before.jsonl")), oldFiles[i]);
    }
    assert.deepEqual(backups().filter((name) => !backupsBefore.includes(name)), made);
  });
}

test("a killed promote is stale when the library moved on before it was run again", async () => {
  const run = await runExperiment(MERGE);
  promoteKilled(run.id, "experiment:before-replace");
  importAndPromote(library.dir, "night-log", NIGHT_LOG);

  await assert.rejects(promoteExperiment(run.id, quiet), /the library changed/);

  assert.equal(readExperiment(run.id)!.state, "stale");
  assert.equal(chunkRows(live()).filter((row) => row.book === "night-log").length, 1);
});

test("discard removes the folder of that experiment and nothing else", async () => {
  const first = await runExperiment(MERGE);
  const second = await runExperiment(MERGE);
  const others = () => [contentsOf(join(experiments(), second.id)), contentsOf(join(library.dir, "chunks"))];
  const before = others();

  const lock = acquireWriterLock();
  try {
    assert.throws(() => discardExperiment(first.id), /another process is writing/);
  } finally {
    lock.release();
  }
  discardExperiment(first.id);

  assert.deepEqual(readdirSync(experiments()), [second.id]);
  assert.deepEqual(others(), before);
  for (const id of [first.id, "..", "../chunks", ""]) {
    assert.throws(() => discardExperiment(id), /there is no experiment/);
  }
  assert.deepEqual(others(), before);
});

test("the command runs, lists, shows, promotes and discards", async () => {
  const command = async (...args: string[]) => {
    const log: string[] = [];
    await experimentCommand(args, (line) => log.push(line));
    return log.join("\n");
  };
  assert.equal(await command("list"), "there is no experiment yet");

  const output = await command("run", "merge-small-chunks");
  const [first] = listExperiments();
  assert.equal(first!.setting.minTokens, 50);
  assert.match(output, /copying the index\n/);
  assert.match(output, /\n +Before +After\n/);
  assert.ok(output.includes(`node src/cli.ts experiment promote ${first!.id}`));
  assert.ok(output.includes(`node src/cli.ts experiment discard ${first!.id}`));

  await command("run", "merge-small-chunks", "--under", "60", "--only", "harbour-log", "--only", "shape-up");
  const second = listExperiments()[1]!;
  assert.equal(second.setting.minTokens, 60);
  assert.deepEqual(second.sources.map((s) => s.slug), ["harbour-log"]);
  const listed = (await command("list")).split("\n");
  assert.equal(listed.length, 2);
  assert.match(listed[0]!, new RegExp(`^${first!.id}  ready  .*under 50: \\d+ to \\d+ chunks$`));

  assert.equal(await command("show", first!.id), formatExperiment(first!).join("\n"));
  assert.equal(await command("discard", second.id), `discarded experiment ${second.id}`);
  assert.match(await command("promote", first!.id), new RegExp(`promoted experiment ${first!.id}`));
  assert.deepEqual(listExperiments().map((e) => [e.id, e.state]), [[first!.id, "promoted"]]);

  for (const args of [
    [],
    ["run"],
    ["run", "other-setting"],
    ["list", "more"],
    ["show"],
    ["show", first!.id, "--under", "5"],
    ["run", "merge-small-chunks", "--nope"],
    ["run", "merge-small-chunks", "more"],
  ]) {
    await assert.rejects(command(...args), /^Error: usage: node src\/cli\.ts experiment/, args.join(" "));
  }
  for (const under of ["0", "1.5", "many"]) {
    await assert.rejects(command("run", "merge-small-chunks", "--under", under), /--under takes a whole number/);
  }
  await assert.rejects(command("show", "nothing"), /there is no experiment "nothing"/);
});

test("a promote that was killed after it replaced the index finishes its files when the library went on since", async () => {
  for (const point of ["experiment:after-replace", "experiment:after-source"]) {
    rmSync(library.dir, PATIENT);
    cpSync(template.dir, library.dir, { recursive: true });
    const run = await runExperiment(MERGE);
    promoteKilled(run.id, point);
    assert.equal(stateOf(live()).changeId, run.copyChangeId, point);
    importAndPromote(library.dir, "night-log", NIGHT_LOG);

    const lines: string[] = [];
    await promoteExperiment(run.id, (line) => void lines.push(line));

    assert.equal(readExperiment(run.id)!.state, "promoted", point);
    // The index and the chunk file of each source are of one state again.
    for (const { slug, chunksAfter } of run.sources) {
      const file = inspect(live(), (db) => chunkFileOf(db, slug));
      const inIndex = chunkRows(live()).filter((row) => row.book === slug).length;
      assert.deepEqual([chunksIn(file).length, inIndex], [chunksAfter, chunksAfter], `${point} ${slug}`);
    }
    assert.equal(chunkRows(live()).filter((row) => row.book === "night-log").length, 1);
    assert.equal(lines.at(-1), `promoted experiment ${run.id}: the library holds ${chunkRows(live()).length} chunks now`);
    // Nothing stands in the way of the next experiment.
    await runExperiment({ ...MERGE, minTokens: 60 });
  }
});

test("a chunk file that is gone when its promote comes does not stop the promote", async () => {
  const run = await runExperiment(MERGE);
  const { slug, chunkFile, chunksAfter } = run.sources[0]!;
  rmSync(chunkFile);

  await promoteExperiment(run.id, quiet);

  assert.equal(readExperiment(run.id)!.state, "promoted");
  assert.equal(chunksIn(chunkFile).length, chunksAfter);
  assert.equal(existsSync(madeFile(run.id, slug, "before.jsonl")), false);
});

test("a write that does not move the change id makes a waiting experiment stale all the same", async () => {
  const run = await runExperiment(MERGE);
  const before = stateOf(live());
  appendFileSync(join(library.dir, "markdown", "shape-up.md"), "\n\n## Added later\n\nA walnut barometer hangs in the pantry of the lodge.\n");
  printed(library.dir, "src/ingest/chunk.ts", "shape-up");
  printed(library.dir, "test/old-server/embed.ts", "shape-up");
  const after = stateOf(live());
  assert.equal(after.changeId, before.changeId);
  assert.notDeepEqual(after.counts, before.counts);

  await assert.rejects(promoteExperiment(run.id, quiet), /the library changed since experiment/);

  assert.equal(readExperiment(run.id)!.state, "stale");
  assert.deepEqual(stateOf(live()), after);
});
