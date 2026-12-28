// `node src/cli.ts migrate` as a person runs it, and the old embed script before and after it. Each case
// runs on a library of its own.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { readCatalog, readSeed } from "../src/catalog.ts";
import { changeIdOf, createCatalogTables, createSchema, indexState, openIndex, readMeta, type Db } from "../src/db.ts";
import { getEmbedder } from "../src/embedding.ts";
import { buildLegacyLibrary, fillLargeIndex, FIXTURE_SOURCES, makeTempLibrary } from "./fixtures/library.ts";

const ROOT = resolve(import.meta.dirname, "..");
const HELPER = join(import.meta.dirname, "helpers", "index-process.ts");

// Built once and copied for every case. Its index is in no WAL mode and nothing has it open.
let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildLegacyLibrary(template.dir);
});
after(() => template.remove());

async function emptyLibrary(t: TestContext): Promise<string> {
  const library = await makeTempLibrary();
  t.after(library.remove);
  writeFileSync(join(library.dir, ".fixture-library"), "");
  return library.dir;
}

async function legacyLibrary(t: TestContext): Promise<string> {
  const library = await makeTempLibrary();
  t.after(library.remove);
  cpSync(template.dir, library.dir, { recursive: true });
  return library.dir;
}

const indexOf = (library: string) => join(library, "db", "books.sqlite");
const backupsOf = (library: string) => readdirSync(join(library, "backups"));
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function inspect<T>(file: string, read: (db: Db) => T): T {
  const db = openIndex(file);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const rowCounts = (db: Db) =>
  ["chunks", "chunks_vec", "chunks_fts"].map(
    (table) => (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n,
  );
const journalModeOf = (db: Db) => (db.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode;

function run(library: string, script: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(ROOT, script), ...args], {
    encoding: "utf8",
    env: { ...process.env, BOOKS_MCP_HOME: library, BOOKS_MCP_EMBEDDER: "fake", MODE: "" },
  });
}

const migrate = (library: string, ...flags: string[]) => run(library, "src/cli.ts", "migrate", ...flags);
const embed = (library: string) => run(library, "src/ingest/embed.ts");
// The embed script waits a minute for the writer lock, and a test of its refusal cannot.
const embedWithShortWait = (library: string) =>
  spawnSync(process.execPath, [join(ROOT, "src/ingest/embed.ts")], {
    encoding: "utf8",
    env: { ...process.env, BOOKS_MCP_HOME: library, BOOKS_MCP_EMBEDDER: "fake", MODE: "", BOOKS_MCP_LOCK_WAIT_MS: "300" },
  });

// For a command that has to succeed.
function printed(library: string, script: string, ...args: string[]): string {
  const result = run(library, script, ...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// A second process that takes the writer lock, or reads the index, until it is stopped.
async function secondProcess(t: TestContext, mode: "lock" | "read", file: string) {
  const child = spawn(process.execPath, [HELPER, mode, file], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => void child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  await lines.next();
  return {
    async send(command: string) {
      child.stdin.write(`${command}\n`);
      await lines.next();
    },
    async stop() {
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;
    },
  };
}

function writeChunkFile(library: string, slug: string): void {
  const chunk = { id: `${slug}#0`, book: slug, headings: ["Tide Atlas"], text: "ebb neap", timestamp: null, tokens: 2 };
  mkdirSync(join(library, "chunks"), { recursive: true });
  writeFileSync(join(library, "chunks", `${slug}.jsonl`), `${JSON.stringify(chunk)}\n`);
}

test("migrate makes a checked backup, turns WAL on and makes the catalog", async (t) => {
  const library = await legacyLibrary(t);
  const counts = inspect(indexOf(library), rowCounts);
  assert.ok(counts[0]! > 0);

  const result = migrate(library);
  assert.equal(result.status, 0, result.stderr);

  const [backup, ...others] = backupsOf(library);
  assert.match(backup!, /^migrate-\d{8}-\d{6}\.sqlite$/);
  assert.deepStrictEqual(others, []);
  inspect(join(library, "backups", backup!), (db) => {
    assert.equal(indexState(db), "legacy");
    assert.deepStrictEqual(rowCounts(db), counts);
  });

  inspect(indexOf(library), (db) => {
    assert.equal(indexState(db), "current");
    const catalog = readCatalog(db);
    assert.equal(catalog.shelves.length, 7);
    assert.deepStrictEqual(catalog.sources.map((source) => source.slug).sort(), [...FIXTURE_SOURCES].sort());
    assert.deepStrictEqual(rowCounts(db), counts);
    assert.equal(journalModeOf(db), "wal");
    const { model, dtype, dims, docPrefix, queryPrefix } = getEmbedder().profile;
    const meta = readMeta(db);
    assert.deepStrictEqual(
      [meta.embed_model, meta.embed_dtype, meta.embed_dims, meta.embed_doc_prefix, meta.embed_query_prefix],
      [model, dtype, String(dims), docPrefix, queryPrefix],
    );
    assert.equal(model, "fake-hash");
    assert.deepStrictEqual(readSeed(join(library, "catalog.json")), catalog);
  });

  const lines = result.stdout.trimEnd().split("\n");
  const [chunks, vectors, texts] = counts;
  assert.equal(lines[0], `library: ${library}`);
  assert.equal(lines[1], `state: legacy, ${chunks} chunks, ${vectors} vectors, ${texts} text rows, 6 sources with chunks`);
  assert.ok(lines[2]!.startsWith(`backup: ${join(library, "backups", backup!)} (`), lines[2]);
  assert.match(lines[2]!, /\(\d+\.\d MB\)$/);
  assert.deepStrictEqual(lines.slice(3), ["journal mode: wal", "created: 7 shelves, 6 sources", "schema version: 2"]);
});

test("a second run says the library is migrated and changes nothing", async (t) => {
  const library = await legacyLibrary(t);
  assert.equal(migrate(library).status, 0);
  const changeId = inspect(indexOf(library), changeIdOf);

  const again = migrate(library);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^the library is already migrated, nothing was changed$/m);
  assert.equal(backupsOf(library).length, 1);
  assert.equal(inspect(indexOf(library), changeIdOf), changeId);

  // A run that was killed right after its commit wrote no export, so the next run writes it.
  const exported = readFileSync(join(library, "catalog.json"), "utf8");
  rmSync(join(library, "catalog.json"));
  assert.equal(migrate(library).status, 0);
  assert.equal(readFileSync(join(library, "catalog.json"), "utf8"), exported);
  assert.equal(inspect(indexOf(library), changeIdOf), changeId);
});

test("a dry run says what migrate would do and changes no file", async (t) => {
  const library = await legacyLibrary(t);
  const hash = sha256(indexOf(library));

  const result = migrate(library, "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^state: legacy, \d+ chunks, \d+ vectors, \d+ text rows, 6 sources with chunks$/m);
  assert.match(result.stdout, /^journal mode: delete$/m);
  assert.match(result.stdout, /^would create: 7 shelves, 6 sources$/m);
  assert.match(result.stdout, /^books with chunks that are not in the seed file \(migrate would stop on them\): none$/m);
  assert.match(result.stdout, /^seed sources without chunks \(they would get no row\): .*escaping-the-build-trap/m);
  assert.ok(result.stdout.includes(`backup folder: ${join(library, "backups")}\n`), result.stdout);

  assert.equal(sha256(indexOf(library)), hash);
  assert.deepStrictEqual(readdirSync(join(library, "db")), ["books.sqlite"]);
  assert.equal(existsSync(join(library, "backups")), false);
  assert.equal(existsSync(join(library, "catalog.json")), false);
});

test("books that the seed file does not know stop the migration", async (t) => {
  const library = await legacyLibrary(t);
  await fillLargeIndex(library, { chunks: 40, books: 2 });
  const counts = inspect(indexOf(library), rowCounts);

  const dry = migrate(library, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /\(migrate would stop on them\): bulk-00, bulk-01$/m);

  // The seed file is read before the first write, so each run stops with nothing made and nothing changed.
  for (const attempt of [1, 2]) {
    const result = migrate(library);
    assert.equal(result.status, 1, `attempt ${attempt}`);
    assert.match(result.stderr, /^nothing was migrated: .* not in the seed file .*: bulk-00, bulk-01$/m);
    inspect(indexOf(library), (db) => {
      assert.equal(indexState(db), "legacy");
      assert.deepStrictEqual(readMeta(db), {});
      assert.deepStrictEqual(rowCounts(db), counts);
    });
  }
  assert.equal(existsSync(join(library, "backups")), false);
  assert.equal(inspect(indexOf(library), journalModeOf), "delete");
});

test("a backup never overwrites another one of the same second", async (t) => {
  const library = await legacyLibrary(t);
  mkdirSync(join(library, "backups"));
  // A name for every second of the next two minutes is taken.
  const two = (n: number) => String(n).padStart(2, "0");
  for (let second = 0; second < 120; second++) {
    const at = new Date(Date.now() + second * 1000);
    const day = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}`;
    const time = `${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
    writeFileSync(join(library, "backups", `migrate-${day}-${time}.sqlite`), "taken");
  }

  const result = migrate(library);
  assert.equal(result.status, 0, result.stderr);
  const added = backupsOf(library).filter((name) => /-2\.sqlite$/.test(name));
  assert.equal(added.length, 1);
  assert.equal(backupsOf(library).length, 121);
});

test("a library with no index gets the tables, with no shelf, no source and no backup", async (t) => {
  const library = await emptyLibrary(t);
  writeChunkFile(library, "tide-atlas");
  const early = embed(library);
  assert.equal(early.status, 1);
  assert.match(early.stderr, /no source row in the library for: tide-atlas/);
  assert.equal(existsSync(indexOf(library)), false);

  const dry = migrate(library, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^would create: 0 shelves, 0 sources$/m);
  assert.equal(existsSync(indexOf(library)), false);

  const result = migrate(library);
  assert.equal(result.status, 0, result.stderr);
  inspect(indexOf(library), (db) => {
    assert.equal(indexState(db), "current");
    assert.deepStrictEqual(readCatalog(db), { shelves: [], sources: [] });
    assert.equal(journalModeOf(db), "wal");
  });
  assert.equal(existsSync(join(library, "backups")), false);
});

test("an index of a newer version is left as it is", async (t) => {
  const library = await emptyLibrary(t);
  inspect(indexOf(library), (db) => {
    createSchema(db);
    createCatalogTables(db, getEmbedder().profile);
    db.exec("update meta set value = '3' where key = 'schema_version'");
  });
  writeChunkFile(library, "tide-atlas");
  const hash = sha256(indexOf(library));

  for (const result of [migrate(library), migrate(library, "--dry-run"), embed(library)]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /updated by a newer version/);
  }
  assert.equal(sha256(indexOf(library)), hash);
});

test("while another process holds the writer lock, nothing is written", async (t) => {
  const library = await legacyLibrary(t);
  const holder = await secondProcess(t, "lock", join(library, "db", "writer.lock"));
  const hash = sha256(indexOf(library));

  for (const result of [migrate(library), embedWithShortWait(library)]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /another process is writing to the library/);
  }
  assert.equal(sha256(indexOf(library)), hash);
  assert.equal(existsSync(join(library, "backups")), false);
  await holder.stop();
});

test("a reader that holds the index stops the switch to WAL, and the next run finishes", async (t) => {
  const library = await legacyLibrary(t);
  const reader = await secondProcess(t, "read", indexOf(library));
  await reader.send("begin");

  const result = migrate(library);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /another process is reading the index\..*run this command again/);
  // Only the transaction ends. The reader keeps the index open, as a server of the old code does.
  await reader.send("commit");
  inspect(indexOf(library), (db) => assert.equal(indexState(db), "legacy"));

  const again = migrate(library);
  assert.equal(again.status, 0, again.stderr);
  inspect(indexOf(library), (db) => assert.equal(indexState(db), "current"));
  await reader.stop();
});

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

test("the eval, the snapshot tool and query.ts print the same before and after", async (t) => {
  const library = await legacyLibrary(t);
  const question = "Who trims lantern wick when foghorn sounds?";
  const read = () => ({
    // The last line counts the query vectors that an earlier run left behind, so it is not the same twice.
    eval: printed(library, "src/eval.ts").replace(/^query vectors: .*$/m, ""),
    shelf: printed(library, "src/query.ts", question, "product"),
    book: printed(library, "src/query.ts", "depot headway terminus", "lean-analytics"),
  });
  const before = read();
  assert.match(before.shelf, /^\[/);
  assert.match(before.book, /^\[.*\] lean-analytics /);
  printed(library, "src/snapshot.ts", "save", "before");

  assert.equal(migrate(library).status, 0);

  assert.deepStrictEqual(read(), before);
  printed(library, "src/snapshot.ts", "save", "after");
  const diff = printed(library, "src/snapshot.ts", "diff", "before", "after");
  assertAllIdentical(diff);
  assert.doesNotMatch(diff, /queries only in/);
});

test("embed.ts stops on a library made before the catalog and names migrate", async (t) => {
  const library = await legacyLibrary(t);
  const counts = inspect(indexOf(library), rowCounts);

  const result = embed(library);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /node src\/cli\.ts migrate/);
  inspect(indexOf(library), (db) => {
    assert.equal(indexState(db), "legacy");
    assert.deepStrictEqual(rowCounts(db), counts);
  });
});

test("embed.ts moves the change id, and writes nothing when a slug has no source row", async (t) => {
  const library = await legacyLibrary(t);
  assert.equal(migrate(library).status, 0);
  const state = () => inspect(indexOf(library), (db) => ({ changeId: changeIdOf(db), counts: rowCounts(db) }));
  const migrated = state();

  const normal = embed(library);
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /^shape-up: \d+ chunks in \d+ s$/m);
  const embedded = state();
  assert.notEqual(embedded.changeId, migrated.changeId);
  assert.deepStrictEqual(embedded.counts, migrated.counts);

  // It sorts after every fixture slug, so a check made book by book would have written those first.
  writeChunkFile(library, "tide-atlas");
  const refused = embed(library);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /no source row in the library for: tide-atlas\. Nothing was written\./);
  assert.equal(refused.stdout, "");
  assert.deepStrictEqual(state(), embedded);
});
