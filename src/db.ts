import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { backup, DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { DATA_DB, isFixtureLibrary } from "./paths.ts";
import { DIMENSIONS, type EmbedProfile } from "./embedding.ts";

export type Db = DatabaseSync;

export const DB_PATH = resolve(DATA_DB, "books.sqlite");
export const APP_DB_PATH = resolve(DATA_DB, "app.sqlite");
export const WRITER_LOCK_PATH = resolve(DATA_DB, "writer.lock");
export const SCHEMA_VERSION = 2;
// A write to the index takes well under a second, so 5 seconds leaves room for a slow disk or a virus
// scanner. The wait blocks the whole process, so it still has to end.
export const BUSY_TIMEOUT_MS = 5000;

export function indexExists(file: string = DB_PATH): boolean {
  return existsSync(file);
}

export function openIndex(file: string, options: { readOnly?: boolean } = {}): Db {
  const readOnly = options.readOnly ?? false;
  // A new library has no db folder yet, and SQLite does not make one.
  if (!readOnly) mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { allowExtension: true, readOnly, timeout: BUSY_TIMEOUT_MS });
  sqliteVec.load(db);
  return db;
}

export function openDatabase(options: { readOnly?: boolean } = {}): Db {
  return openIndex(DB_PATH, options);
}

export function createSchema(db: Db): void {
  db.exec(`
    create table if not exists chunks (
      id text primary key,
      book text not null,
      headings text not null,
      text text not null,
      timestamp text,
      tokens integer not null
    );
    create index if not exists chunks_book on chunks(book);
    create virtual table if not exists chunks_vec using vec0(
      id text primary key,
      embedding float[${DIMENSIONS}] distance_metric=cosine
    );
    create virtual table if not exists chunks_fts using fts5(id unindexed, headings, text);
  `);
}

export type IndexState = "empty" | "legacy" | "current" | "newer";

function hasTable(db: Db, name: string): boolean {
  return db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name) !== undefined;
}

export function indexState(db: Db): IndexState {
  if (hasTable(db, "meta")) {
    const version = Number(readMeta(db).schema_version);
    if (version === SCHEMA_VERSION) return "current";
    if (version > SCHEMA_VERSION) return "newer";
    // No code writes such a table, and calling it legacy would hide the catalog it may hold.
    throw new Error(`the index has a meta table without a schema version of ${SCHEMA_VERSION} or above`);
  }
  // A library made before the catalog tables has chunks and no meta table.
  const hasChunks = hasTable(db, "chunks") && db.prepare("select 1 from chunks limit 1").get() !== undefined;
  return hasChunks ? "legacy" : "empty";
}

export function readMeta(db: Db): Record<string, string> {
  if (!hasTable(db, "meta")) return {};
  const rows = db.prepare("select key, value from meta").all() as { key: string; value: string }[];
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

export function changeIdOf(db: Db): string {
  return readMeta(db).change_id ?? "";
}

// Random and never a counter: a restore would set a counter back, and it would reach old values again.
export function touchChangeId(db: Db): string {
  const id = randomUUID();
  db.prepare("insert or replace into meta (key, value) values ('change_id', ?)").run(id);
  return id;
}

export function createCatalogTables(db: Db, profile: EmbedProfile): void {
  db.exec(`
    create table meta (key text primary key, value text not null);
    create table shelves (
      id text primary key,
      tool_name text not null unique,
      title text not null,
      description text not null,
      position integer not null,
      guarded integer not null
    );
    create table sources (
      slug text primary key,
      shelf_id text not null references shelves(id),
      title text not null,
      short_title text not null,
      kind text not null default 'book',
      local_only integer not null default 0,
      licence_note text,
      origin_name text, origin_sha256 text,
      text_sha256 text,
      job_id text,
      converter text, converter_version text, settings_json text,
      added_at text not null, updated_at text not null
    );
  `);
  const meta = {
    schema_version: String(SCHEMA_VERSION),
    change_id: randomUUID(),
    embed_model: profile.model,
    embed_dtype: profile.dtype,
    embed_dims: String(profile.dims),
    embed_doc_prefix: profile.docPrefix,
    embed_query_prefix: profile.queryPrefix,
  };
  const insert = db.prepare("insert into meta (key, value) values (?, ?)");
  for (const [key, value] of Object.entries(meta)) insert.run(key, value);
}

export function enableWal(db: Db): string {
  return (db.prepare("pragma journal_mode = wal").get() as { journal_mode: string }).journal_mode;
}

export class WriterLockTaken extends Error {}

export function acquireWriterLock(file: string = WRITER_LOCK_PATH): { release(): void } {
  return acquireFileLock(
    file,
    new WriterLockTaken(
      `another process is writing to the library (${file} is locked). Wait until it ends, then run this again.`,
    ),
  );
}

const LOCK_RETRY_MS = 200;
const LOCK_WAIT_MS = 60_000;

// A test of the refusal cannot wait a minute. Read on a fixture library only, like the kill points.
function lockWaitMs(): number {
  const shortened = process.env.BOOKS_MCP_LOCK_WAIT_MS;
  return shortened && isFixtureLibrary() ? Number(shortened) : LOCK_WAIT_MS;
}

// For a command that would lose its work when the lock is taken. Every holder is done in seconds, and one
// that died has let go already. It never blocks the process, so a second writer in the same process can
// wait here while the first one works.
export async function waitForWriterLock(): Promise<{ release(): void }> {
  const deadline = performance.now() + lockWaitMs();
  for (;;) {
    try {
      return acquireWriterLock();
    } catch (error) {
      if (!(error instanceof WriterLockTaken) || performance.now() >= deadline) throw error;
      await sleep(LOCK_RETRY_MS);
    }
  }
}

// A lock on a small SQLite file of its own. It throws `taken` when another process holds the file. The
// caller keeps what this returns until it lets go: a garbage collection closes a database that nothing
// refers to, and the lock goes with it.
export function acquireFileLock(file: string, taken: Error): { release(): void } {
  mkdirSync(dirname(file), { recursive: true });
  // No busy timeout: a waiting process is blocked, and it could block the very write it waits for.
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    // The open transaction is the lock, so the system frees it when the process dies.
    db.exec("begin immediate");
  } catch (error) {
    db.close();
    // 5 is SQLITE_BUSY, and the low byte holds it in the extended codes too.
    if ((((error as { errcode?: number }).errcode ?? 0) & 0xff) !== 5) throw error;
    throw taken;
  }
  return {
    release() {
      db.exec("rollback");
      db.close();
    },
  };
}

// The number of pages that one step of a copy takes, and what to call between two steps.
export type CopySteps = {
  pages?: number;
  afterStep?: (progress: { totalPages: number; remainingPages: number }) => void;
};

// SQLite's copy function takes one consistent state while others keep reading, with the rows that are
// still only in the WAL file.
async function copyPages(from: Db, file: string, steps: CopySteps = {}): Promise<void> {
  try {
    await backup(from, file, { rate: steps.pages, progress: steps.afterStep });
  } catch (error) {
    // For a file that another process is writing, SQLite only says "not an error".
    throw new Error(
      `could not copy the index to ${file} (${(error as Error).message}). Another process may be writing to it: try again when it ends.`,
      { cause: error },
    );
  }
}

export async function copyIndexTo(db: Db, file: string): Promise<void> {
  if (existsSync(file)) throw new Error(`${file} already exists, and a copy never overwrites a file`);
  mkdirSync(dirname(file), { recursive: true });
  // The final name appears only when the copy is complete.
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await copyPages(db, temp);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function replaceIndexFrom(file: string, liveFile: string = DB_PATH, steps?: CopySteps): Promise<void> {
  // Read-only, so a missing file fails here and never empties the live index.
  const from = openIndex(file, { readOnly: true });
  try {
    // A library whose index file is gone gets a new one, so its folder may be gone too.
    mkdirSync(dirname(liveFile), { recursive: true });
    // Written in place: other processes hold the live file open, and Windows refuses to swap it then.
    await copyPages(from, liveFile, steps);
  } finally {
    from.close();
  }
  const live = openIndex(liveFile);
  try {
    // This changes nothing when the file is already in WAL mode.
    enableWal(live);
  } finally {
    live.close();
  }
}

// The busy timeout is a choice of the caller: the call log of the server passes 0, because a log row is not
// worth a wait, and that has to hold for the statement below too.
export function openAppDatabase(file: string = APP_DB_PATH, timeout: number = BUSY_TIMEOUT_MS): Db {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout });
  db.exec(`
    create table if not exists mcp_calls (
      id integer primary key,
      at text not null,
      client_name text,
      client_version text,
      tool text not null,
      query text,
      book text,
      limit_n integer,
      hits integer not null,
      ms real not null
    );
    create table if not exists jobs (
      id text primary key,
      slug text not null,
      shelf_id text not null,
      origin_name text not null,
      input_path text not null,
      state text not null,
      stage text,
      error text,
      source_json text not null,
      shelf_json text,
      settings_json text not null default '{}',
      cancel_requested integer not null default 0,
      created_at text not null,
      updated_at text not null
    );
    create table if not exists job_events (
      id integer primary key,
      job_id text not null,
      at text not null,
      kind text not null,
      data_json text not null
    );
    create table if not exists query_vectors (
      key text primary key,
      vector blob not null,
      created_at text not null
    );
    create table if not exists eval_runs (
      id integer primary key,
      at text not null,
      trigger text not null,
      model text not null,
      dtype text not null,
      package_version text not null,
      questions_sha256 text not null,
      change_id text not null,
      counted integer not null,
      not_counted integer not null,
      metrics_json text not null,
      pinned integer not null default 0
    );
    create table if not exists eval_results (
      run_id integer not null,
      mode text not null,
      position integer not null,
      question text not null,
      book text not null,
      heading text,
      shelf text,
      rank integer,
      verdict text,
      top_json text not null,
      primary key (run_id, mode, position)
    );
    create table if not exists proposed_questions (
      id integer primary key,
      at text not null,
      client_name text,
      question text not null,
      book text not null,
      heading text,
      note text,
      state text not null default 'proposed'
    );
  `);
  return db;
}
