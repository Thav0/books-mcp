// Moves a library to the schema with the catalog tables: a checked backup, WAL mode, and then the tables
// in one transaction. A run that stops at any step can simply be run again.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  CATALOG_EXPORT_PATH,
  exportCatalog,
  readCatalog,
  readSeed,
  SEED_PATH,
  seedCatalog,
  type Catalog,
} from "./catalog.ts";
import {
  acquireWriterLock,
  copyIndexTo,
  createCatalogTables,
  createSchema,
  DB_PATH,
  enableWal,
  indexExists,
  indexState,
  openIndex,
  SCHEMA_VERSION,
  type Db,
} from "./db.ts";
import { getEmbedder, type EmbedProfile } from "./embedding.ts";
import { failpoint } from "./failpoint.ts";
import { LIBRARY } from "./paths.ts";

export const BACKUPS_DIR = join(LIBRARY, "backups");
const TABLES = ["chunks", "chunks_vec", "chunks_fts"];

function hasTable(db: Db, name: string): boolean {
  return db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name) !== undefined;
}

// A missing table counts as empty, because a new index has no table yet.
export function rowCounts(db: Db | null): number[] {
  return TABLES.map((table) => {
    if (!db || !hasTable(db, table)) return 0;
    return (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;
  });
}

function booksWithChunks(db: Db | null): string[] {
  if (!db || !hasTable(db, "chunks")) return [];
  const rows = db.prepare("select distinct book from chunks order by book").all() as { book: string }[];
  return rows.map((row) => row.book);
}

function journalModeOf(db: Db): string {
  return (db.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode;
}

function stateLine(state: string, db: Db | null): string {
  const [chunks, vectors, texts] = rowCounts(db);
  const sources = booksWithChunks(db).length;
  return `state: ${state}, ${chunks} chunks, ${vectors} vectors, ${texts} text rows, ${sources} sources with chunks`;
}

const unknownBooks = (books: string[]): string =>
  `nothing was migrated: these books have chunks and are not in the seed file ${SEED_PATH}: ${books.join(", ")}`;

export function migrateIndex(db: Db, profile: EmbedProfile, seed: Catalog): { shelves: number; sources: number } {
  db.exec("begin immediate");
  try {
    createSchema(db);
    createCatalogTables(db, profile);
    const books = booksWithChunks(db);
    // A new library takes no shelf and no source from the seed file.
    if (books.length) seedCatalog(db, seed, new Set(books));
    const { shelves, sources } = readCatalog(db);
    const known = new Set(sources.map((source) => source.slug));
    const unknown = books.filter((book) => !known.has(book));
    if (unknown.length) throw new Error(unknownBooks(unknown));
    failpoint("migrate:in-transaction");
    db.exec("commit");
    return { shelves: shelves.length, sources: sources.length };
  } catch (error) {
    // SQLite ends the transaction by itself after some errors, and a second rollback would hide them.
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
}

// The local time, without a colon because Windows refuses one in a file name.
export function timeStamp(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  return `${day}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

// A run that stopped can be run again within the same second, and a backup is never overwritten.
function newBackupFile(): string {
  const stamp = timeStamp();
  let file = join(BACKUPS_DIR, `migrate-${stamp}.sqlite`);
  for (let n = 2; existsSync(file); n++) file = join(BACKUPS_DIR, `migrate-${stamp}-${n}.sqlite`);
  return file;
}

export const UUID = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const UNFINISHED_COPY = new RegExp(`\\.sqlite\\.${UUID}\\.tmp(-journal|-wal|-shm)?$`);

// What a copy leaves when its process is killed while it writes: a file as large as the index, under the
// temporary name. Every command that copies holds the writer lock, so under that lock such a file belongs
// to no running copy.
export function removeUnfinishedCopies(): void {
  if (!existsSync(BACKUPS_DIR)) return;
  for (const name of readdirSync(BACKUPS_DIR)) {
    if (UNFINISHED_COPY.test(name)) rmSync(join(BACKUPS_DIR, name), { force: true });
  }
}

// A copy counts only when SQLite finds no damage in it and it holds the same rows.
export function isSoundCopy(file: string, counts: number[]): boolean {
  // Opened writable, so that closing it leaves no WAL file beside the copy.
  const copy = openIndex(file);
  try {
    const { integrity_check: result } = copy.prepare("pragma integrity_check").get() as { integrity_check: string };
    return result === "ok" && rowCounts(copy).join() === counts.join();
  } finally {
    copy.close();
  }
}

function turnWalOn(db: Db): void {
  const advice = "another process is reading the index. Nothing was migrated, run this command again when it has ended.";
  let mode: string;
  try {
    mode = enableWal(db);
  } catch (error) {
    throw new Error(`could not turn WAL mode on (${(error as Error).message}): ${advice}`, { cause: error });
  }
  if (mode !== "wal") throw new Error(`the journal mode stayed "${mode}": ${advice}`);
}

async function migrateLive(db: Db, isNewFile: boolean, log: (line: string) => void): Promise<void> {
  const state = indexState(db);
  log(stateLine(isNewFile ? "empty (there was no index file)" : state, db));
  // readCatalog throws the NewerSchemaError, so every command says it with the same words.
  if (state === "newer") readCatalog(db);
  if (state === "current") {
    // A run that was killed right after its commit never wrote the export, so this run does.
    if (!existsSync(CATALOG_EXPORT_PATH)) exportCatalog(db);
    log("the library is already migrated, nothing was changed");
    return;
  }
  const before = rowCounts(db);

  // What can stop the run for a reason outside the index is read before the first write: the choice of the
  // embedder, the seed file, and the books that the seed file does not know. So such a run leaves no backup
  // behind and does not touch the journal mode.
  const profile = getEmbedder().profile;
  const seed = readSeed();
  const seeded = new Set(seed.sources.map((source) => source.slug));
  const unknown = booksWithChunks(db).filter((book) => !seeded.has(book));
  if (unknown.length) throw new Error(unknownBooks(unknown));

  if (state === "legacy") {
    removeUnfinishedCopies();
    const file = newBackupFile();
    await copyIndexTo(db, file);
    let sound = false;
    try {
      sound = isSoundCopy(file, before);
    } finally {
      // A copy that failed its check must never be listed as a way back.
      if (!sound) rmSync(file, { force: true });
    }
    if (!sound) throw new Error(`the backup ${file} failed its check, so it was deleted and nothing was migrated`);
    log(`backup: ${file} (${(statSync(file).size / 1024 / 1024).toFixed(1)} MB)`);
    failpoint("migrate:after-backup");
  }

  turnWalOn(db);
  log(`journal mode: ${journalModeOf(db)}`);
  failpoint("migrate:after-wal");
  const created = migrateIndex(db, profile, seed);
  log(`created: ${created.shelves} shelves, ${created.sources} sources`);

  const after = rowCounts(db);
  if (after.join() !== before.join()) {
    throw new Error(`the row counts changed during the migration, from ${before.join(", ")} to ${after.join(", ")}`);
  }
  exportCatalog(db);
  log(`schema version: ${SCHEMA_VERSION}`);
}

// The dry run: it opens the index read-only, takes no lock and writes no file of its own. For an index that
// is in WAL mode already, SQLite itself may make the two side files of that mode.
function describeMigration(log: (line: string) => void): void {
  const db = indexExists() ? openIndex(DB_PATH, { readOnly: true }) : null;
  try {
    const state = db ? indexState(db) : "empty";
    log(stateLine(db ? state : "empty (there is no index file)", db));
    if (db && state === "newer") readCatalog(db);
    log(`journal mode: ${db ? journalModeOf(db) : "none"}`);
    if (state === "current") {
      log("the library is already migrated, migrate would change nothing");
      return;
    }
    const books = booksWithChunks(db);
    const seed = readSeed();
    const seeded = seed.sources.filter((source) => books.includes(source.slug)).map((source) => source.slug);
    const unknown = books.filter((book) => !seeded.includes(book));
    const unused = seed.sources.filter((source) => !books.includes(source.slug)).map((source) => source.slug);
    log(`would create: ${books.length ? seed.shelves.length : 0} shelves, ${seeded.length} sources`);
    log(`books with chunks that are not in the seed file (migrate would stop on them): ${unknown.join(", ") || "none"}`);
    log(`seed sources without chunks (they would get no row): ${unused.join(", ") || "none"}`);
    log(state === "legacy" ? `backup folder: ${BACKUPS_DIR}` : "backup folder: none, there is nothing to back up");
    log("dry run: nothing was changed");
  } finally {
    db?.close();
  }
}

export async function migrate(options: { dryRun: boolean; log: (line: string) => void }): Promise<void> {
  const { dryRun, log } = options;
  log(`library: ${LIBRARY}`);
  if (dryRun) return describeMigration(log);

  const lock = acquireWriterLock();
  try {
    const isNewFile = !indexExists();
    const db = openIndex(DB_PATH);
    try {
      await migrateLive(db, isNewFile, log);
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
}
