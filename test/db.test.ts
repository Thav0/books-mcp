// The database module on files in temporary folders. Every function gets its file, so no test depends on
// the library folder of the process.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import {
  acquireWriterLock,
  BUSY_TIMEOUT_MS,
  changeIdOf,
  copyIndexTo,
  createCatalogTables,
  createSchema,
  enableWal,
  indexExists,
  indexState,
  openAppDatabase,
  openIndex,
  readMeta,
  replaceIndexFrom,
  SCHEMA_VERSION,
  touchChangeId,
  WriterLockTaken,
  type Db,
} from "../src/db.ts";
import { DIMENSIONS, getEmbedder } from "../src/embedding.ts";
import { buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";

const HELPER = join(import.meta.dirname, "helpers", "index-process.ts");

let library: Awaited<ReturnType<typeof makeTempLibrary>>;
let fixtureIndex: string;

before(async () => {
  library = await makeTempLibrary();
  await buildLegacyLibrary(library.dir);
  fixtureIndex = join(library.dir, "db", "books.sqlite");
});
after(() => library.remove());

let folders = 0;
function newFolder(): string {
  const folder = join(library.dir, `work-${++folders}`);
  mkdirSync(folder);
  return folder;
}

// The fixture index is in no WAL mode and no process has it open, so a plain file copy is complete.
function freshIndex(): string {
  const file = join(newFolder(), "books.sqlite");
  copyFileSync(fixtureIndex, file);
  return file;
}

function open(t: TestContext, file: string, options?: { readOnly?: boolean }): Db {
  const db = openIndex(file, options);
  t.after(() => db.close());
  return db;
}

const valueOf = (db: Db, sql: string) => Object.values(db.prepare(sql).get() as Record<string, unknown>)[0];
const journalModeOf = (db: Db) => valueOf(db, "pragma journal_mode");

function countsOf(db: Db): { chunks: number; vectors: number; texts: number } {
  const count = (table: string) => valueOf(db, `select count(*) from ${table}`) as number;
  return { chunks: count("chunks"), vectors: count("chunks_vec"), texts: count("chunks_fts") };
}

function seededVector(seed: number): Float32Array {
  let state = seed;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const vector = Float32Array.from({ length: DIMENSIONS }, () => random() * 2 - 1);
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return vector.map((v) => v / norm);
}

// The three query shapes of src/search.ts: the KNN index, the scan of a book list and the text index.
function rankingsOf(db: Db): string[][] {
  const vector = seededVector(7);
  const ids = (rows: unknown[]) => (rows as { id: string }[]).map((row) => row.id);
  const near = db
    .prepare(
      `select c.id, v.distance from chunks_vec v join chunks c on c.id = v.id
       where v.embedding match ? and k = 10 order by v.distance`,
    )
    .all(vector);
  const filtered = db
    .prepare(
      `select c.id, vec_distance_cosine(v.embedding, ?) as distance
       from chunks_vec v cross join chunks c on c.id = v.id
       where c.book in (?, ?) order by distance limit 10`,
    )
    .all(vector, "shape-up", "extra");
  const text = db.prepare(`select id from chunks_fts where chunks_fts match ? order by rank limit 10`).all('"wick"');
  return [ids(near), ids(filtered), ids(text)];
}

function addRow(db: Db, id: string): void {
  db.prepare("insert into chunks (id, book, headings, text, tokens) values (?, 'extra', '[]', 'wick', 1)").run(id);
  db.prepare("insert into chunks_vec (id, embedding) values (?, ?)").run(id, seededVector(7));
  db.prepare("insert into chunks_fts (id, headings, text) values (?, '', 'wick')").run(id);
}

function removeBook(db: Db, book: string): void {
  db.exec("begin immediate");
  for (const table of ["chunks_vec", "chunks_fts"]) {
    db.prepare(`delete from ${table} where id in (select id from chunks where book = ?)`).run(book);
  }
  db.prepare("delete from chunks where book = ?").run(book);
  db.exec("commit");
}

async function startProcess(t: TestContext, mode: "read" | "lock", file: string) {
  const child = spawn(process.execPath, [HELPER, mode, file], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const line = await lines.next();
    assert.ok(!line.done, "the second process ended early");
    return JSON.parse(line.value) as Record<string, unknown>;
  };
  const stop = async (signal?: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    if (signal) child.kill(signal);
    else child.stdin.end();
    await exited;
  };
  t.after(() => stop("SIGKILL"));
  assert.deepStrictEqual(await next(), { ready: true });
  return {
    ask: (command: string) => {
      child.stdin.write(`${command}\n`);
      return next();
    },
    stop,
  };
}

test("a writable open makes the missing folder and a read-only open does not", (t) => {
  const file = join(newFolder(), "db", "books.sqlite");
  assert.equal(indexExists(file), false);
  assert.throws(() => openIndex(file, { readOnly: true }), /unable to open database file/);
  assert.equal(existsSync(dirname(file)), false);

  const db = open(t, file);
  assert.equal(indexExists(file), true);
  assert.equal(valueOf(db, "pragma busy_timeout"), BUSY_TIMEOUT_MS);
  assert.equal(valueOf(open(t, file, { readOnly: true }), "pragma busy_timeout"), BUSY_TIMEOUT_MS);
});

test("the state of an index follows its tables and its schema version", (t) => {
  const db = open(t, join(newFolder(), "books.sqlite"));
  assert.equal(indexState(db), "empty");
  createSchema(db);
  assert.equal(indexState(db), "empty");

  const fixture = open(t, freshIndex());
  assert.equal(indexState(fixture), "legacy");
  createCatalogTables(fixture, getEmbedder().profile);
  assert.equal(indexState(fixture), "current");
  fixture.prepare("update meta set value = '3' where key = 'schema_version'").run();
  assert.equal(indexState(fixture), "newer");
  fixture.prepare("update meta set value = '1' where key = 'schema_version'").run();
  assert.throws(() => indexState(fixture), /schema version/);
});

test("the catalog tables have the planned columns and the seven meta rows", (t) => {
  const db = open(t, join(newFolder(), "books.sqlite"));
  assert.deepStrictEqual(readMeta(db), {});
  assert.equal(changeIdOf(db), "");
  createCatalogTables(db, getEmbedder().profile);

  const { change_id: changeId, ...meta } = readMeta(db);
  assert.deepStrictEqual(meta, {
    schema_version: String(SCHEMA_VERSION),
    embed_model: "fake-hash",
    embed_dtype: "none",
    embed_dims: "768",
    embed_doc_prefix: "",
    embed_query_prefix: "",
  });
  assert.ok(changeId);
  assert.equal(changeIdOf(db), changeId);
  const touched = touchChangeId(db);
  assert.notEqual(touched, changeId);
  assert.equal(changeIdOf(db), touched);

  const columns = (table: string) =>
    (
      db.prepare(`pragma table_info(${table})`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }[]
    ).map((c) =>
      [
        c.name,
        c.type.toLowerCase(),
        c.notnull ? "not null" : "",
        c.pk ? "pk" : "",
        c.dflt_value === null ? "" : `default ${c.dflt_value}`,
      ]
        .filter(Boolean)
        .join(" "),
    );
  assert.deepStrictEqual(columns("meta"), ["key text pk", "value text not null"]);
  assert.deepStrictEqual(columns("shelves"), [
    "id text pk",
    "tool_name text not null",
    "title text not null",
    "description text not null",
    "position integer not null",
    "guarded integer not null",
  ]);
  assert.deepStrictEqual(columns("sources"), [
    "slug text pk",
    "shelf_id text not null",
    "title text not null",
    "short_title text not null",
    "kind text not null default 'book'",
    "local_only integer not null default 0",
    "licence_note text",
    "origin_name text",
    "origin_sha256 text",
    "text_sha256 text",
    "job_id text",
    "converter text",
    "converter_version text",
    "settings_json text",
    "added_at text not null",
    "updated_at text not null",
  ]);
  const reference = db.prepare("pragma foreign_key_list(sources)").get() as { table: string; from: string; to: string };
  assert.deepStrictEqual([reference.table, reference.from, reference.to], ["shelves", "shelf_id", "id"]);
  const insert = db.prepare("insert into shelves values (?, 'search_x', 'X', 'X', 0, 0)");
  insert.run("one");
  assert.throws(() => insert.run("two"), /UNIQUE constraint failed: shelves.tool_name/);
});

test("each embedder names the profile of its vectors", () => {
  const choice = process.env.BOOKS_MCP_EMBEDDER;
  // Reading a profile loads no model, so the real embedder can be asked inside a test.
  process.env.BOOKS_MCP_EMBEDDER = "real";
  try {
    assert.deepStrictEqual(getEmbedder().profile, {
      model: "nomic-ai/nomic-embed-text-v1.5",
      dtype: "q8",
      dims: 768,
      docPrefix: "search_document: ",
      queryPrefix: "search_query: ",
    });
  } finally {
    process.env.BOOKS_MCP_EMBEDDER = choice;
  }
});

test("a second process reads a WAL index, with and without an open writer", async (t) => {
  const file = freshIndex();
  const writer = openIndex(file);
  assert.equal(enableWal(writer), "wal");
  const expected = countsOf(writer);

  const reader = await startProcess(t, "read", file);
  assert.deepStrictEqual(await reader.ask("count"), expected);
  writer.close();
  assert.deepStrictEqual(await reader.ask("count"), expected);
  await reader.stop();

  const later = await startProcess(t, "read", file);
  assert.deepStrictEqual(await later.ask("count"), expected);
  await later.stop();
});

test("an open write transaction does not hold back a reader of a WAL index", (t) => {
  const file = freshIndex();
  const writer = open(t, file);
  enableWal(writer);
  const reader = open(t, file, { readOnly: true });
  const expected = countsOf(reader);

  // Exclusive, because without WAL only this kind stops a reader before the commit.
  writer.exec("begin exclusive");
  writer.exec("delete from chunks");
  const t0 = performance.now();
  assert.deepStrictEqual(countsOf(reader), expected);
  // A reader that waited would take the whole busy timeout.
  assert.ok(performance.now() - t0 < BUSY_TIMEOUT_MS / 5);
  writer.exec("rollback");
});

test("only one holder has the writer lock, and release gives it back", () => {
  const file = join(newFolder(), "db", "writer.lock");
  const lock = acquireWriterLock(file);
  assert.throws(() => acquireWriterLock(file), WriterLockTaken);
  assert.throws(() => acquireWriterLock(file), /Wait until it ends/);
  lock.release();
  acquireWriterLock(file).release();
});

test("the writer lock of a killed process is free again", async (t) => {
  const file = join(newFolder(), "writer.lock");
  const holder = await startProcess(t, "lock", file);
  const asked = performance.now();
  assert.throws(() => acquireWriterLock(file), WriterLockTaken);
  // It never waits for the holder.
  assert.ok(performance.now() - asked < 1000);

  await holder.stop("SIGKILL");
  const killed = performance.now();
  let lock: { release(): void } | undefined;
  while (!lock) {
    try {
      lock = acquireWriterLock(file);
    } catch (error) {
      if (!(error instanceof WriterLockTaken) || performance.now() - killed > 1000) throw error;
    }
  }
  lock.release();
});

test("a copy is complete, has the rows of the WAL file and never overwrites a file", async (t) => {
  const db = open(t, freshIndex());
  enableWal(db);
  db.exec("pragma wal_autocheckpoint = 0");
  addRow(db, "extra#0");
  const target = join(newFolder(), "backups", "copy.sqlite");

  await copyIndexTo(db, target);
  assert.deepStrictEqual(readdirSync(dirname(target)), ["copy.sqlite"]);
  const size = statSync(target).size;
  await assert.rejects(copyIndexTo(db, target), /already exists/);
  assert.deepStrictEqual(readdirSync(dirname(target)), ["copy.sqlite"]);
  assert.equal(statSync(target).size, size);

  const copy = open(t, target, { readOnly: true });
  assert.equal(valueOf(copy, "pragma integrity_check"), "ok");
  assert.deepStrictEqual(countsOf(copy), countsOf(db));
  assert.equal(valueOf(copy, "select count(*) from chunks where id = 'extra#0'"), 1);
  const rankings = rankingsOf(db);
  // All three queries must find the row that was only in the WAL file.
  assert.ok(rankings.every((ids) => ids.includes("extra#0")));
  assert.deepStrictEqual(rankingsOf(copy), rankings);
});

test("the live index is replaced in place while a second process reads it", async (t) => {
  const live = freshIndex();
  const setup = openIndex(live);
  enableWal(setup);
  const full = countsOf(setup);
  const original = join(newFolder(), "original.sqlite");
  const prepared = join(newFolder(), "prepared.sqlite");
  await copyIndexTo(setup, original);
  await copyIndexTo(setup, prepared);
  setup.close();

  const change = openIndex(prepared);
  removeBook(change, "inspired");
  const smaller = countsOf(change);
  change.close();
  assert.ok(smaller.chunks > 0 && smaller.chunks < full.chunks);

  const inode = statSync(live).ino;
  const reader = await startProcess(t, "read", live);

  // Once with an idle reader.
  assert.deepStrictEqual(await reader.ask("count"), full);
  await replaceIndexFrom(prepared, live);
  assert.deepStrictEqual(await reader.ask("count"), smaller);

  // Once with a reader inside a read transaction, which keeps its old state until it commits.
  assert.deepStrictEqual(await reader.ask("begin"), smaller);
  await replaceIndexFrom(original, live);
  assert.deepStrictEqual(await reader.ask("count"), smaller);
  assert.deepStrictEqual(await reader.ask("commit"), full);
  await reader.stop();

  const after = open(t, live);
  assert.equal(journalModeOf(after), "wal");
  assert.equal(valueOf(after, "pragma integrity_check"), "ok");
  if (process.platform !== "win32") assert.equal(statSync(live).ino, inode);
});

test("a replaced index ends in WAL mode, and a missing file changes nothing", async (t) => {
  const live = freshIndex();
  const prepared = freshIndex();
  const change = openIndex(prepared);
  removeBook(change, "inspired");
  const smaller = countsOf(change);
  assert.equal(journalModeOf(change), "delete");
  change.close();

  await replaceIndexFrom(prepared, live);
  const db = open(t, live);
  assert.equal(journalModeOf(db), "wal");
  assert.deepStrictEqual(countsOf(db), smaller);

  await assert.rejects(replaceIndexFrom(join(newFolder(), "missing.sqlite"), live), /unable to open database file/);
  assert.deepStrictEqual(countsOf(db), smaller);
});

test("a live index that another process is writing is not replaced, and the error says why", async (t) => {
  const live = freshIndex();
  const writer = open(t, live);
  enableWal(writer);
  const full = countsOf(writer);
  const prepared = freshIndex();
  const change = openIndex(prepared);
  removeBook(change, "inspired");
  change.close();

  writer.exec("begin immediate");
  await assert.rejects(replaceIndexFrom(prepared, live), /Another process may be writing/);
  writer.exec("rollback");
  assert.deepStrictEqual(countsOf(writer), full);
});

test("the app database brings its folder, the call log, the job tables and the quality tables", (t) => {
  const file = join(newFolder(), "db", "app.sqlite");
  const first = openAppDatabase(file);
  first.exec("insert into mcp_calls (at, tool, hits, ms) values ('2026-01-01T00:00:00Z', 'search_x', 1, 2.5)");
  first.close();

  const again = openAppDatabase(file);
  t.after(() => again.close());
  assert.equal(valueOf(again, "select count(*) from mcp_calls"), 1);
  assert.deepStrictEqual(
    (again.prepare("pragma table_info(mcp_calls)").all() as { name: string }[]).map((c) => c.name),
    ["id", "at", "client_name", "client_version", "tool", "query", "book", "limit_n", "hits", "ms"],
  );
  assert.deepStrictEqual(
    (again.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((r) => r.name),
    ["mcp_calls", "jobs", "job_events", "query_vectors", "eval_runs", "eval_results", "proposed_questions"],
  );
});
