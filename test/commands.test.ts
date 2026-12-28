// Characterization of the commands a person runs: what each one prints today on a fixture library.
// The tests share one library and run in the order written, because the snapshot tests build on each
// other.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import * as sqliteVec from "sqlite-vec";
import { buildFixtureLibrary, FIXTURE_SOURCES, makeTempLibrary } from "./fixtures/library.ts";
import { matchesRecorded, stableJson } from "./helpers/expected.ts";

const ROOT = resolve(import.meta.dirname, "..");

// The fixture questions never show the fusion: for them the text search finds at most chunks that the
// vector search already ranks first, so both modes give the same order. These common words do not.
const FUSION = { query: "warden rain", shelf: "product" };

type Saved = { shelf: string; query: string; vector: { id: string }[]; hybrid: { id: string }[]; fts: string[] };

// The last digit of a score can differ between processor types, so a recording holds only the order.
const withoutScores = (stdout: string) => stdout.replace(/^\[-?\d+\.\d{3}\]/gm, "[#.###]");

// The diff has one line for each shelf, with how many of its queries kept each of the 5 lists, and a
// last line about the hybrid top-5.
function assertAllIdentical(diff: string): void {
  const shelves = [...diff.matchAll(/^\S+: (\d+) queries \| identical (.*) \| largest/gm)];
  assert.ok(shelves.length > 0, diff);
  for (const [, queries, lists] of shelves) {
    assert.deepEqual(lists!.match(/\d+(?=,|$)/g), Array(5).fill(queries), diff);
  }
  assert.match(diff, /^hybrid top-5 identical for every query$/m);
}

describe("the old commands on a fixture library", () => {
  let library: Awaited<ReturnType<typeof makeTempLibrary>>;

  before(async () => {
    library = await makeTempLibrary();
    await buildFixtureLibrary(library.dir);
    // Only in this library, so that the saved snapshot holds one query where the fusion changes the order.
    await appendFile(join(library.dir, "eval", "guard-queries.jsonl"), `${JSON.stringify(FUSION)}\n`);
  });

  after(() => library?.remove());

  function run([script, ...args]: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, [join(ROOT, script!), ...args], {
      encoding: "utf8",
      env: { ...process.env, BOOKS_MCP_HOME: library.dir, BOOKS_MCP_EMBEDDER: "fake", MODE: "", ...env },
    });
  }

  // For a command that has to succeed.
  function printed(command: string[], env?: Record<string, string>): string {
    const result = run(command, env);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  function rowCounts(): number[] {
    const db = new DatabaseSync(join(library.dir, "db", "books.sqlite"), { allowExtension: true, readOnly: true });
    try {
      sqliteVec.load(db);
      return ["chunks", "chunks_vec", "chunks_fts"].map(
        (table) => (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n,
      );
    } finally {
      db.close();
    }
  }

  test("chunk.ts chunks every source, or the one named", async () => {
    await matchesRecorded("commands/chunk-all.txt", printed(["src/ingest/chunk.ts"]));
    await matchesRecorded("commands/chunk-one.txt", printed(["src/ingest/chunk.ts", "inspired"]));
  });

  test("embed.ts embeds every source and takes its progress bar to 100%", async () => {
    const result = run(["src/ingest/embed.ts"]);
    assert.equal(result.status, 0, result.stderr);
    // One line of redraws for each source. Other lines, such as a warning of Node, are not the bar.
    const bars = result.stderr.split("\n").filter((line) => line.includes("\r"));
    assert.equal(bars.length, FIXTURE_SOURCES.length);
    for (const bar of bars) assert.match(bar.slice(bar.lastIndexOf("\r")), / 100% /);
    await matchesRecorded("commands/embed-all.txt", result.stdout.replace(/ in \d+ s$/gm, " in <n> s"));
  });

  test("query.ts prints the hits of a shelf, of one book or of the whole library", async () => {
    const question = "Who trims lantern wick when foghorn sounds?";
    const queries: [string, string[], Record<string, string>?][] = [
      ["query-shelf", [question, "product"]],
      ["query-shelf-vector", [question, "product"], { MODE: "vector" }],
      ["query-book", ["depot headway terminus", "lean-analytics"]],
      ["query-library", ["scythe swath windrow"]],
      ["query-fusion", [FUSION.query, FUSION.shelf]],
      ["query-fusion-vector", [FUSION.query, FUSION.shelf], { MODE: "vector" }],
    ];
    const outputs: Record<string, string> = {};
    for (const [name, args, env] of queries) {
      outputs[name] = withoutScores(printed(["src/query.ts", ...args], env));
      await matchesRecorded(`commands/${name}.txt`, outputs[name]);
    }
    assert.notEqual(outputs["query-fusion"], outputs["query-fusion-vector"]);
  });

  test("eval.ts prints the recall of both modes and the misses", async () => {
    await matchesRecorded("commands/eval.txt", printed(["src/eval.ts"]));
  });

  test("snapshot.ts saves twice and finds both the same", async () => {
    await matchesRecorded("commands/snapshot-save-one.txt", printed(["src/snapshot.ts", "save", "one"]));
    await matchesRecorded("commands/snapshot-save-two.txt", printed(["src/snapshot.ts", "save", "two"]));
    const diff = printed(["src/snapshot.ts", "diff", "one", "two"]);
    assertAllIdentical(diff);
    await matchesRecorded("commands/snapshot-diff.txt", diff);
  });

  // This pins the order in which searchHybrid fuses the vector and the text-search lists.
  test("the snapshot holds the recorded order of ids for every query", async () => {
    const items = JSON.parse(await readFile(join(library.dir, "snapshots", "one.json"), "utf8")) as Saved[];
    const ids = items.map(({ shelf, query, vector, hybrid, fts }) => ({
      shelf,
      query,
      vector: vector.map((hit) => hit.id),
      hybrid: hybrid.map((hit) => hit.id),
      fts,
    }));
    const fused = ids.find((item) => item.query === FUSION.query)!;
    assert.notDeepEqual(fused.hybrid, fused.vector);
    await matchesRecorded("commands/snapshot-ids.json", stableJson(ids));
  });

  test("a wrong call of a command exits with 1 and says why", () => {
    const failure = (command: string[]) => {
      const result = run(command);
      return [result.status, result.stdout, result.stderr.match(/^Error: .*$/m)?.[0]];
    };
    assert.deepEqual(failure(["src/query.ts"]), [
      1,
      "",
      'Error: usage: MODE=vector|hybrid node src/query.ts "question" [shelf or book]',
    ]);
    assert.deepEqual(failure(["src/snapshot.ts"]), [
      1,
      "",
      "Error: usage: node src/snapshot.ts save <name> | diff <before> <after>",
    ]);
    assert.deepEqual(failure(["src/ingest/chunk.ts", "no-such-book"]), [
      1,
      "",
      'Error: no book found for "no-such-book"',
    ]);
  });

  test("a second embed.ts run replaces the rows and adds none", async () => {
    const files = FIXTURE_SOURCES.map((slug) => readFile(join(library.dir, "chunks", `${slug}.jsonl`), "utf8"));
    const chunks = (await Promise.all(files)).join("").split("\n").filter(Boolean).length;
    assert.deepEqual(rowCounts(), [chunks, chunks, chunks]);

    printed(["src/ingest/embed.ts"]);

    assert.deepEqual(rowCounts(), [chunks, chunks, chunks]);
    printed(["src/snapshot.ts", "save", "three"]);
    assertAllIdentical(printed(["src/snapshot.ts", "diff", "one", "three"]));
  });
});

// The rows of this library were written by the script of before the catalog, so they are what the old
// command wrote into the index before it went through a folder of vectors.
test("embed.ts writes the same rows with one backup and a new change id, and refuses a source of a job", async (t) => {
  const { acquireWriterLock, changeIdOf, openIndex } = await import("../src/db.ts");
  const library = await makeTempLibrary();
  t.after(library.remove);
  await buildFixtureLibrary(library.dir);
  const env = { ...process.env, BOOKS_MCP_HOME: library.dir, BOOKS_MCP_EMBEDDER: "fake", MODE: "" };
  const embed = (...args: string[]) =>
    spawnSync(process.execPath, [join(ROOT, "src/ingest/embed.ts"), ...args], { encoding: "utf8", env });
  const read = () => {
    const db = openIndex(join(library.dir, "db", "books.sqlite"));
    try {
      const all = (sql: string) => db.prepare(sql).all();
      return {
        changeId: changeIdOf(db),
        chunks: all("select * from chunks order by id"),
        vectors: all("select id, hex(embedding) as bytes from chunks_vec order by id"),
        texts: all("select id, headings, text from chunks_fts order by id"),
      };
    } finally {
      db.close();
    }
  };
  const backups = () => readdirSync(join(library.dir, "backups")).filter((name) => !name.startsWith("migrate-"));
  const embedFolders = () => readdirSync(join(library.dir, "tmp")).filter((name) => name.startsWith("embed-"));

  const before = read();
  assert.equal(backups().length, 0);
  const run = embed();
  assert.equal(run.status, 0, run.stderr);
  const after = read();
  assert.notEqual(after.changeId, before.changeId);
  assert.deepEqual({ ...after, changeId: "" }, { ...before, changeId: "" });
  assert.equal(backups().length, 1);
  assert.deepEqual(embedFolders(), []);

  // While the vectors are made, another process can take the writer lock.
  const slow = spawn(process.execPath, [join(ROOT, "src/ingest/embed.ts")], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...env, BOOKS_MCP_FAKE_EMBED_MS: "200" },
  });
  const exited = once(slow, "exit");
  t.after(async () => {
    slow.kill();
    await exited;
  });
  await once(slow.stderr, "data");
  acquireWriterLock(join(library.dir, "db", "writer.lock")).release();
  slow.kill();
  await exited;

  const db = openIndex(join(library.dir, "db", "books.sqlite"));
  try {
    db.prepare("update sources set job_id = 'job-1' where slug = 'inspired'").run();
  } finally {
    db.close();
  }
  const unchanged = read();
  const folders = embedFolders();
  const made = backups();
  for (const args of [[], ["inspired"]]) {
    const refused = embed(...args);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /made by an import job: inspired\. Use `node src\/cli\.ts import` for it/);
  }
  assert.deepEqual([read(), embedFolders(), backups()], [unchanged, folders, made]);
});
