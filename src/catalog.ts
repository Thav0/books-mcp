// The shelves and the sources of a library: read from the index, or from the seed file for a library
// that has no catalog tables yet.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { indexState, touchChangeId, type Db } from "./db.ts";
import { LIBRARY } from "./paths.ts";

export const SEED_PATH = resolve(import.meta.dirname, "..", "examples", "library.example.json");
export const CATALOG_EXPORT_PATH = resolve(LIBRARY, "catalog.json");

const KINDS = ["book", "course", "web", "transcript", "notes"] as const;
const SLUG = /^[a-z0-9-]+$/;
// A slug is the start of file names, and a file name has a limit of about 255 bytes.
const SLUG_MAX = 100;
// Windows keeps these names for devices, whatever comes after the dot.
const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

export type SourceKind = (typeof KINDS)[number];
export type Shelf = { id: string; toolName: string; title: string; description: string; position: number; guarded: boolean };
export type Source = {
  slug: string;
  shelfId: string;
  title: string;
  shortTitle: string;
  kind: SourceKind;
  localOnly: boolean;
  licenceNote: string | null;
};
export type Catalog = { shelves: Shelf[]; sources: Source[] };
export class NewerSchemaError extends Error {}

// The shape of the seed file and of the export: each shelf holds its sources.
type FileSource = {
  slug: string;
  title: string;
  short_title: string;
  kind: SourceKind;
  local_only: boolean;
  licence_note: string | null;
};
type FileShelf = {
  id: string;
  tool_name: string;
  title: string;
  description: string;
  guarded: boolean;
  sources: FileSource[];
};

export function readSeed(file: string = SEED_PATH): Catalog {
  const { shelves } = JSON.parse(readFileSync(file, "utf8")) as { shelves: FileShelf[] };
  return {
    shelves: shelves.map((shelf, position) => ({
      id: shelf.id,
      toolName: shelf.tool_name,
      title: shelf.title,
      description: shelf.description,
      position,
      guarded: shelf.guarded,
    })),
    sources: shelves.flatMap((shelf) =>
      shelf.sources.map((source) => ({
        slug: source.slug,
        shelfId: shelf.id,
        title: source.title,
        shortTitle: source.short_title,
        kind: source.kind,
        localOnly: source.local_only,
        licenceNote: source.licence_note,
      })),
    ),
  };
}

type ShelfRow = { id: string; tool_name: string; title: string; description: string; position: number; guarded: number };
type SourceRow = {
  slug: string;
  shelf_id: string;
  title: string;
  short_title: string;
  kind: SourceKind;
  local_only: number;
  licence_note: string | null;
};

function readTables(db: Db): Catalog {
  // Both tables come from one state of the index, so a reader never gets a source whose shelf was added
  // by another process between the two queries.
  const own = !db.isTransaction;
  if (own) db.exec("begin");
  let shelves: ShelfRow[];
  let sources: SourceRow[];
  try {
    shelves = db
      .prepare("select id, tool_name, title, description, position, guarded from shelves order by position")
      .all() as ShelfRow[];
    sources = db
      .prepare("select slug, shelf_id, title, short_title, kind, local_only, licence_note from sources order by rowid")
      .all() as SourceRow[];
  } finally {
    if (own) db.exec("commit");
  }
  return {
    shelves: shelves.map((row) => ({
      id: row.id,
      toolName: row.tool_name,
      title: row.title,
      description: row.description,
      position: row.position,
      guarded: row.guarded === 1,
    })),
    sources: sources.map((row) => ({
      slug: row.slug,
      shelfId: row.shelf_id,
      title: row.title,
      shortTitle: row.short_title,
      kind: row.kind,
      localOnly: row.local_only === 1,
      licenceNote: row.licence_note,
    })),
  };
}

export function readCatalog(db: Db | null): Catalog {
  const state = db ? indexState(db) : "empty";
  if (!db || state === "empty") return { shelves: [], sources: [] };
  // A library made before the catalog tables holds the shelves that the seed file describes.
  if (state === "legacy") return readSeed();
  if (state === "newer") {
    throw new NewerSchemaError("the library was updated by a newer version. Connect the server again.");
  }
  return readTables(db);
}

export function booksOf(catalog: Catalog, shelfId: string): string[] {
  return catalog.sources.filter((source) => source.shelfId === shelfId).map((source) => source.slug);
}

export function shelfOf(catalog: Catalog, slug: string): Shelf | undefined {
  const source = catalog.sources.find((candidate) => candidate.slug === slug);
  return catalog.shelves.find((shelf) => shelf.id === source?.shelfId);
}

export function addShelf(db: Db, shelf: Omit<Shelf, "position">): void {
  db.prepare(
    `insert into shelves (id, tool_name, title, description, position, guarded)
     values (?, ?, ?, ?, (select coalesce(max(position) + 1, 0) from shelves), ?)`,
  ).run(shelf.id, shelf.toolName, shelf.title, shelf.description, Number(shelf.guarded));
}

// The slug becomes part of file names and of every chunk id.
export function assertSlug(slug: string): void {
  if (!SLUG.test(slug)) throw new Error(`a slug holds only lowercase letters, digits and hyphens, not "${slug}"`);
  if (slug.length > SLUG_MAX) {
    throw new Error(`a slug has at most ${SLUG_MAX} characters, and "${slug.slice(0, 20)}..." has ${slug.length}`);
  }
  if (DEVICE_NAME.test(slug)) throw new Error(`"${slug}" is the name of a device on Windows and cannot be a slug`);
}

export function addSource(db: Db, source: Source): void {
  assertSlug(source.slug);
  if (!db.prepare("select 1 from shelves where id = ?").get(source.shelfId)) {
    throw new Error(`there is no shelf "${source.shelfId}"`);
  }
  if (!KINDS.includes(source.kind)) {
    throw new Error(`a kind is one of ${KINDS.join(", ")}, not "${source.kind}"`);
  }
  if (db.prepare("select 1 from sources where slug = ?").get(source.slug)) {
    throw new Error(`the source "${source.slug}" is already in the library`);
  }
  const now = new Date().toISOString();
  db.prepare(
    `insert into sources (slug, shelf_id, title, short_title, kind, local_only, licence_note, added_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    source.slug,
    source.shelfId,
    source.title,
    source.shortTitle,
    source.kind,
    Number(source.localOnly),
    source.licenceNote,
    now,
    now,
  );
}

export function seedCatalog(db: Db, seed: Catalog, slugsWithChunks: ReadonlySet<string>): void {
  for (const shelf of seed.shelves) addShelf(db, shelf);
  for (const source of seed.sources) {
    if (slugsWithChunks.has(source.slug)) addSource(db, source);
  }
}

export function changeCatalog(db: Db, change: () => void): string {
  db.exec("begin immediate");
  let changeId: string;
  try {
    change();
    changeId = touchChangeId(db);
    db.exec("commit");
  } catch (error) {
    // SQLite ends the transaction by itself after some errors, and a second rollback would hide them.
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
  exportCatalog(db);
  return changeId;
}

export function exportCatalog(db: Db, file: string = CATALOG_EXPORT_PATH): void {
  if (indexState(db) !== "current") throw new Error("only an index with catalog tables can be exported");
  const { shelves, sources } = readTables(db);
  const content: { shelves: FileShelf[] } = {
    shelves: shelves.map((shelf) => ({
      id: shelf.id,
      tool_name: shelf.toolName,
      title: shelf.title,
      description: shelf.description,
      guarded: shelf.guarded,
      sources: sources
        .filter((source) => source.shelfId === shelf.id)
        .map((source) => ({
          slug: source.slug,
          title: source.title,
          short_title: source.shortTitle,
          kind: source.kind,
          local_only: source.localOnly,
          licence_note: source.licenceNote,
        })),
    })),
  };
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(content, null, 2)}\n`);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
