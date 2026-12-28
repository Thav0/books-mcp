// The catalog module and the seed file. The library folder is set before src/ is imported, because a
// catalog change writes its export into that folder.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Catalog, Source } from "../src/catalog.ts";
import type { Db } from "../src/db.ts";
import { buildLegacyLibrary, FIXTURE_SOURCES, makeTempLibrary } from "./fixtures/library.ts";
import { BOOKS, SHELVES } from "./old-server/shelves.ts";

const library = await makeTempLibrary();
process.env.BOOKS_MCP_HOME = library.dir;
const {
  addShelf,
  addSource,
  booksOf,
  CATALOG_EXPORT_PATH,
  changeCatalog,
  exportCatalog,
  NewerSchemaError,
  readCatalog,
  readSeed,
  SEED_PATH,
  seedCatalog,
  shelfOf,
} = await import("../src/catalog.ts");
const { changeIdOf, createCatalogTables, openIndex } = await import("../src/db.ts");
const { getEmbedder } = await import("../src/embedding.ts");

before(() => buildLegacyLibrary(library.dir));
after(() => library.remove());

const recorded = JSON.parse(readFileSync(join(import.meta.dirname, "expected", "server", "tools-list.json"), "utf8")) as {
  tools: { name: string; description: string; inputSchema: { properties: { book: { enum: string[] } } } }[];
};
const fixtureIndex = join(library.dir, "db", "books.sqlite");

let copies = 0;
function open(t: TestContext, file: string): Db {
  const db = openIndex(file);
  t.after(() => db.close());
  return db;
}

// A copy of the fixture index as it is, which is a library made before the catalog tables.
function legacyIndex(t: TestContext): Db {
  const file = join(library.dir, "db", `copy-${++copies}.sqlite`);
  copyFileSync(fixtureIndex, file);
  return open(t, file);
}

function seededIndex(t: TestContext): Db {
  const db = legacyIndex(t);
  const slugs = (db.prepare("select distinct book from chunks").all() as { book: string }[]).map((row) => row.book);
  db.exec("begin");
  createCatalogTables(db, getEmbedder().profile);
  seedCatalog(db, readSeed(), new Set(slugs));
  db.exec("commit");
  return db;
}

const rowsOf = (db: Db) => ({
  shelves: db.prepare("select * from shelves order by rowid").all(),
  sources: db.prepare("select * from sources order by rowid").all(),
});

const newSource: Source = {
  slug: "tide-atlas-2",
  shelfId: "product",
  title: "Tide Atlas, second printing",
  shortTitle: "Tide Atlas",
  kind: "notes",
  localOnly: true,
  licenceNote: "private notes",
};

test("the seed file holds the shelves and books of the code before the catalog", () => {
  const seed = readSeed();
  assert.deepStrictEqual(
    seed.shelves.map((shelf) => [shelf.toolName, shelf.description]),
    recorded.tools.map((tool) => [tool.name, tool.description]),
  );
  assert.deepStrictEqual(seed.shelves.map((shelf) => shelf.id).sort(), Object.keys(SHELVES).sort());
  for (const [i, shelf] of seed.shelves.entries()) {
    assert.equal(shelf.position, i);
    assert.deepStrictEqual(booksOf(seed, shelf.id), [...SHELVES[shelf.id as keyof typeof SHELVES]]);
    assert.deepStrictEqual(booksOf(seed, shelf.id), recorded.tools[i]!.inputSchema.properties.book.enum);
  }
  assert.deepStrictEqual(Object.fromEntries(seed.sources.map((source) => [source.slug, source.title])), BOOKS);
  assert.deepStrictEqual(
    seed.shelves.filter((shelf) => shelf.guarded).map((shelf) => shelf.id),
    ["product", "system-design", "typescript", "ai"],
  );
  const text = readFileSync(SEED_PATH, "utf8");
  assert.equal(text, `${JSON.stringify(JSON.parse(text), null, 2)}\n`);
});

test("every source of the seed has a short title, a kind and its licence", () => {
  const seed = readSeed();
  assert.equal(seed.shelves.length, 7);
  assert.equal(seed.sources.length, 36);
  for (const source of seed.sources) {
    assert.ok(source.shortTitle.length > 0 && source.shortTitle.length <= 60, source.slug);
    assert.ok(["book", "course", "web", "transcript", "notes"].includes(source.kind), source.slug);
  }
  const localOnly = seed.sources.filter((source) => source.localOnly);
  assert.deepStrictEqual(
    localOnly.map((source) => source.slug),
    [
      "fem-frontend-system-design",
      "ai-evals-course-reader",
      "ai-evals-course-lectures",
      "ai-evals-course-slides",
      "ai-evals-course-sessions",
    ],
  );
  assert.ok(localOnly.every((source) => source.licenceNote === "copyrighted, local use only"));
});

test("the catalog that is read depends on the state of the index", (t) => {
  const none: Catalog = { shelves: [], sources: [] };
  assert.deepStrictEqual(readCatalog(null), none);
  assert.deepStrictEqual(readCatalog(open(t, join(library.dir, "db", "empty.sqlite"))), none);
  assert.deepStrictEqual(readCatalog(legacyIndex(t)), readSeed());

  const db = seededIndex(t);
  assert.equal(readCatalog(db).sources.length, FIXTURE_SOURCES.length);
  db.prepare("update meta set value = '3' where key = 'schema_version'").run();
  assert.throws(() => readCatalog(db), NewerSchemaError);
  assert.throws(() => readCatalog(db), /newer version.*Connect the server again/);
});

test("seeding adds every shelf and only the sources that have chunks, in the seed's order", (t) => {
  const catalog = readCatalog(seededIndex(t));
  const seed = readSeed();
  assert.deepStrictEqual(catalog.shelves, seed.shelves);
  assert.deepStrictEqual(catalog.sources.map((source) => source.slug), [...FIXTURE_SOURCES]);
  assert.deepStrictEqual(
    catalog.sources,
    seed.sources.filter((source) => (FIXTURE_SOURCES as readonly string[]).includes(source.slug)),
  );
  assert.deepStrictEqual(booksOf(catalog, "ai"), ["the-ai-playbook", "ai-engineering", "ai-evals-course-lectures"]);
  assert.deepStrictEqual(booksOf(catalog, "grokking"), []);
  assert.equal(shelfOf(catalog, "inspired")?.id, "product");
  assert.equal(shelfOf(catalog, "advanced-react"), undefined);
});

test("a new shelf takes the next position and a new source gets its times", (t) => {
  const db = seededIndex(t);
  addShelf(db, { id: "tides", toolName: "search_tides", title: "Tides", description: "Tide notes.", guarded: true });
  addSource(db, { ...newSource, shelfId: "tides" });
  const catalog = readCatalog(db);
  assert.equal(catalog.shelves.at(-1)?.position, 7);
  assert.deepStrictEqual(catalog.sources.at(-1), { ...newSource, shelfId: "tides" });
  const row = db.prepare("select added_at, updated_at, job_id from sources where slug = ?").get(newSource.slug) as {
    added_at: string;
    updated_at: string;
    job_id: string | null;
  };
  assert.equal(row.added_at, new Date(row.added_at).toISOString());
  assert.equal(row.updated_at, row.added_at);
  assert.equal(row.job_id, null);
});

test("a bad source is refused and changes nothing", (t) => {
  const db = seededIndex(t);
  const untouched = rowsOf(db);
  const refused: [Source, RegExp][] = [
    [{ ...newSource, slug: "../Tide Atlas" }, /lowercase letters, digits and hyphens/],
    [{ ...newSource, shelfId: "tides" }, /there is no shelf "tides"/],
    [{ ...newSource, kind: "magazine" as Source["kind"] }, /a kind is one of/],
    [{ ...newSource, slug: "shape-up" }, /"shape-up" is already in the library/],
  ];
  for (const [source, message] of refused) {
    assert.throws(() => addSource(db, source), message);
    assert.deepStrictEqual(rowsOf(db), untouched);
  }
});

test("a catalog change moves the change id and writes the export", (t) => {
  const db = seededIndex(t);
  const oldId = changeIdOf(db);
  const changeId = changeCatalog(db, () => {
    addShelf(db, { id: "tides", toolName: "search_tides", title: "Tides", description: "Tide notes.", guarded: false });
    addSource(db, { ...newSource, shelfId: "tides" });
  });
  assert.notEqual(changeId, oldId);
  assert.equal(changeIdOf(db), changeId);
  assert.equal(CATALOG_EXPORT_PATH, join(library.dir, "catalog.json"));
  assert.deepStrictEqual(readSeed(CATALOG_EXPORT_PATH), readCatalog(db));

  const rows = rowsOf(db);
  const exported = readFileSync(CATALOG_EXPORT_PATH, "utf8");
  const failure = new Error("the change fails halfway");
  assert.throws(
    () =>
      changeCatalog(db, () => {
        addSource(db, { ...newSource, slug: "tide-atlas-3" });
        throw failure;
      }),
    failure,
  );
  assert.equal(changeIdOf(db), changeId);
  assert.deepStrictEqual(rowsOf(db), rows);
  assert.equal(readFileSync(CATALOG_EXPORT_PATH, "utf8"), exported);
  assert.deepStrictEqual(readdirSync(library.dir).filter((name) => name.endsWith(".tmp")), []);
});

test("only an index with catalog tables is exported", (t) => {
  const file = join(library.dir, "not-written.json");
  assert.throws(() => exportCatalog(legacyIndex(t), file), /catalog tables/);
  assert.equal(existsSync(file), false);
});
