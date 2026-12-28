// The two shapes of the filtered nearest neighbour query, the scan of a book list and the query of the
// vector table with a filter on the ids, give the same lists.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Db } from "../src/db.ts";
import type { VectorQuery } from "../src/search.ts";
import { buildFixtureLibrary, fillLargeIndex, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
const large = await makeTempLibrary();
process.env.BOOKS_MCP_HOME = library.dir;
const { openIndex } = await import("../src/db.ts");
const { booksOf, readCatalog } = await import("../src/catalog.ts");
const { DIMENSIONS, embedQuery } = await import("../src/embedding.ts");
const { DEFAULT_VECTOR_QUERY, nearestIds, searchHybrid, searchVector } = await import("../src/search.ts");
const { readGolden, readGuardQueries } = await import("../src/quality/golden.ts");
const { compareLists, compareVectorQueries, queriesToCompare } = await import(
  "../src/quality/compare-vector-queries.ts"
);

before(async () => {
  await buildFixtureLibrary(library.dir);
  await fillLargeIndex(large.dir);
});
after(async () => {
  await library.remove();
  await large.remove();
});

const COMMAND = resolve(import.meta.dirname, "../src/quality/compare-vector-queries.ts");
const SHAPES: VectorQuery[] = ["scan", "knn"];
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

function open(t: TestContext, dir: string, options: { readOnly?: boolean } = {}): Db {
  const db = openIndex(join(dir, "db", "books.sqlite"), options);
  t.after(() => db.close());
  return db;
}

// A vector from its first numbers, with zeros after them.
function vectorOf(...first: number[]): Float32Array {
  const vector = new Float32Array(DIMENSIONS);
  vector.set(first);
  return vector;
}

function plant(db: Db, book: string, id: string, vector?: Float32Array): void {
  db.prepare("insert into chunks (id, book, headings, text, tokens) values (?, ?, '[]', 'planted', 1)").run(id, book);
  if (vector) db.prepare("insert into chunks_vec (id, embedding) values (?, ?)").run(id, vector);
}

// The list that both shapes give, after checking that they give the same.
function inBoth(db: Db, vector: Float32Array, k: number, books: string[]) {
  const [scan, knn] = SHAPES.map((shape) => nearestIds(db, vector, k, books, shape));
  assert.equal(compareLists(scan!, knn!), null, `k ${k} in ${books.join(" ")}`);
  return knn!;
}

function fixtureQueries(db: Db) {
  return queriesToCompare(readCatalog(db), readGolden(), readGuardQueries());
}

test("on the fixture library both shapes give the same list for every question and guard query", async (t) => {
  const db = open(t, library.dir, { readOnly: true });
  const queries = fixtureQueries(db);
  assert.equal(queries.length, readGolden().length + readGuardQueries().length);
  for (const { query, books } of queries) {
    const vector = await embedQuery(query);
    for (const k of [5, 20, 40]) assert.ok(inBoth(db, vector, k, [...books]).length > 0);
  }
});

test("a shelf with few rows in a large index gets its own rows in both shapes", async (t) => {
  const db = open(t, large.dir);
  const vector = await embedQuery("lantern wick foghorn");
  const books = ["bulk-03", "bulk-17"];
  const bookOf = (row: { id: string }) => row.id.split("#")[0]!;

  // Most of the nearest rows of the whole library are of other books, so a filter after the ranking would
  // come back short.
  assert.ok(nearestIds(db, vector, 20, undefined).filter((row) => books.includes(bookOf(row))).length < 20);
  const rows = inBoth(db, vector, 20, books);
  assert.equal(rows.length, 20);
  assert.ok(rows.every((row) => books.includes(bookOf(row))));

  for (let i = 0; i < 7; i++) plant(db, "tiny", `tiny#${i}`, vectorOf(1, i));
  assert.equal(inBoth(db, vector, 20, ["tiny"]).length, 7);
  assert.deepStrictEqual(nearestIds(db, vector, 20, [], "knn"), []);
  for (const k of [0, -1]) assert.equal(nearestIds(db, vector, k, ["tiny"], "scan").length, k === 0 ? 0 : 7);
  assert.deepStrictEqual(nearestIds(db, vector, 0, ["tiny"], "knn"), []);
});

test("a chunk without a vector does not empty the list", async (t) => {
  const db = open(t, large.dir);
  for (let i = 0; i < 3; i++) plant(db, "gap", `gap#${i}`, vectorOf(1, i));
  plant(db, "gap", "gap#no-vector");
  assert.equal(inBoth(db, vectorOf(1), 20, ["gap"]).length, 3);
});

test("rows of equal distance come in the order of their slots in the vector table, in both shapes", async (t) => {
  const db = open(t, large.dir);
  // Forty equal rows, written in an order that is not the order of their ids.
  const equal = Array.from({ length: 40 }, (_, i) => `equal#${String((i * 17) % 40).padStart(2, "0")}`);
  plant(db, "equal", "equal#far-b", vectorOf(1, 0.2));
  for (const id of equal) plant(db, "equal", id, vectorOf(1, 1));
  plant(db, "equal", "equal#near-a", vectorOf(1, 0.1));
  // A row written after a delete takes the free slot, so it comes third and not last.
  db.prepare("delete from chunks_vec where id = ?").run(equal[2]!);
  db.prepare("delete from chunks where id = ?").run(equal[2]!);
  plant(db, "equal", "equal#late", vectorOf(1, 1));
  equal[2] = "equal#late";

  const expected = ["equal#near-a", "equal#far-b", ...equal];
  // The cut falls among the equal rows, so the shapes also have to pick the same of them.
  for (const k of [3, 5, 20, 41, 42, 100]) {
    assert.deepStrictEqual(ids(inBoth(db, vectorOf(1), k, ["equal"])), expected.slice(0, k));
  }
});

test("more equal rows than one query of the vector table may ask for still give the list of the scan", async (t) => {
  const db = open(t, large.dir);
  db.exec("begin");
  for (let i = 0; i < 4200; i++) plant(db, "crowd", `crowd#${i}`, vectorOf(1, 1));
  db.exec("commit");
  const first = Array.from({ length: 20 }, (_, i) => `crowd#${i}`);
  assert.deepStrictEqual(ids(inBoth(db, vectorOf(1), 20, ["crowd"])), first);
  // Here the cut needs rows that one query leaves out.
  assert.equal(inBoth(db, vectorOf(1), 4095, ["crowd"]).length, 4095);
  assert.equal(inBoth(db, vectorOf(1), 5000, ["crowd"]).length, 4200);
});

test("a search with the knn shape returns the hits of the scan", async (t) => {
  const db = open(t, library.dir, { readOnly: true });
  const catalog = readCatalog(db);
  const books = booksOf(catalog, "product");
  for (const { query, books: shelf } of fixtureQueries(db)) {
    for (const search of [searchHybrid, searchVector]) {
      for (const limit of [5, 10]) {
        const scan = await search(db, query, limit, shelf, { vectorQuery: "scan" });
        assert.ok(scan.length > 0);
        assert.deepStrictEqual(await search(db, query, limit, shelf, { vectorQuery: "knn" }), scan);
      }
    }
  }

  // The statements that ran show which shape a search took.
  const texts: string[] = [];
  const recording = {
    prepare: (sql: string) => {
      texts.push(sql);
      return db.prepare(sql);
    },
  } as unknown as Db;
  assert.equal(DEFAULT_VECTOR_QUERY, "knn");
  for (const search of [searchHybrid, searchVector]) {
    for (const [vectorQuery, scans] of [[undefined, false], ["scan", true], ["knn", false]] as const) {
      texts.length = 0;
      await search(recording, "ebb neap sandbar", 5, books, { vectorQuery });
      assert.equal(texts.some((sql) => sql.includes("vec_distance_cosine")), scans, `${search.name} ${vectorQuery}`);
      assert.equal(texts.some((sql) => sql.includes("embedding match ?")), !scans, `${search.name} ${vectorQuery}`);
    }
  }
});

test("the comparison of two lists tells a tie order from a real difference", () => {
  const row = (id: string, distance: number) => ({ id, distance });
  const scan = [row("a", 0.1), row("b", 0.5), row("c", 0.5), row("d", 0.9)];
  assert.equal(compareLists(scan, structuredClone(scan)), null);
  assert.equal(compareLists(scan, [row("a", 0.1000005), ...scan.slice(1)]), null);
  const cases: [string, ReturnType<typeof row>[], number, boolean][] = [
    ["equal rows swapped", [scan[0]!, scan[2]!, scan[1]!, scan[3]!], 2, true],
    ["unequal rows swapped", [scan[1]!, scan[0]!, scan[2]!, scan[3]!], 1, false],
    ["another row of the same distance", [scan[0]!, scan[1]!, row("e", 0.5), scan[3]!], 3, false],
    ["another distance", [scan[0]!, scan[1]!, scan[2]!, row("d", 0.91)], 4, false],
    ["a shorter list", scan.slice(0, 3), 4, false],
    ["a longer list", [...scan, row("e", 1)], 5, false],
    ["distances that moved between the ids", [scan[0]!, row("b", 0.5), row("d", 0.5), row("c", 0.9)], 3, false],
  ];
  for (const [name, knn, firstRank, onlyTieOrder] of cases) {
    assert.deepStrictEqual(compareLists(scan, knn), { firstRank, onlyTieOrder }, name);
  }
});

test("every shelf is compared, guarded or not, and a question without a shelf is left out", (t) => {
  const real = readCatalog(open(t, library.dir, { readOnly: true }));
  const catalog = { ...real, shelves: real.shelves.map((shelf) => ({ ...shelf, guarded: false })) };
  const queries = queriesToCompare(
    catalog,
    [{ question: "kept", book: "inspired" }, { question: "unknown", book: "no-such-book" }],
    [{ query: "guard", shelf: "ai" }, { query: "nowhere", shelf: "no-such-shelf" }],
  );
  assert.deepStrictEqual(queries, [
    { query: "kept", books: booksOf(catalog, "product"), label: "product" },
    { query: "guard", books: booksOf(catalog, "ai"), label: "ai" },
  ]);
});

// Swaps the first two rows that the query of the vector table gives. It runs inside the process that loads
// it, so the command can be given a shape that differs.
const SWAP = `
  import { DatabaseSync } from "node:sqlite";
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (!sql.includes("embedding match ?")) return statement;
    return { all: (...args) => { const [a, b, ...rest] = statement.all(...args); return [b, a, ...rest]; } };
  };
`;

test("the comparison finds no difference on the fixture library and reports a planted one", async (t) => {
  const db = open(t, library.dir, { readOnly: true });
  const queries = fixtureQueries(db);
  const clean = await compareVectorQueries(db, queries, 40);
  assert.deepStrictEqual([clean.compared, clean.identical, clean.differences], [queries.length, queries.length, []]);
  assert.ok(clean.scanMs > 0 && clean.knnMs > 0);

  // The same database, except that one shape gets its first two rows swapped.
  const swapping = {
    prepare: (sql: string) => {
      const statement = db.prepare(sql);
      if (!sql.includes("embedding match ?")) return statement;
      return {
        all: (...args: Float32Array[]) => {
          const [a, b, ...rest] = statement.all(...args);
          return [b, a, ...rest];
        },
      };
    },
  } as unknown as Db;
  let embedded = 0;
  const embed = (query: string) => {
    embedded++;
    return embedQuery(query);
  };
  const found = await compareVectorQueries(swapping, queries, 40, { embed });
  assert.equal(embedded, queries.length);
  assert.equal(found.identical, 0);
  assert.deepStrictEqual(
    found.differences,
    queries.map(({ label, query }) => ({ label, query, firstRank: 1, onlyTieOrder: false })),
  );

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [...args, COMMAND], {
      encoding: "utf8",
      env: { ...process.env, BOOKS_MCP_HOME: library.dir, BOOKS_MCP_EMBEDDER: "fake" },
    });
  const same = run();
  assert.equal(same.status, 0, same.stderr);
  const [summary, times, ...rest] = same.stdout.trimEnd().split("\n");
  assert.equal(summary, `compared ${queries.length} lists of 40: ${queries.length} identical`);
  assert.match(times!, /^total time: scan \d+ ms, knn \d+ ms$/);
  assert.deepStrictEqual(rest, []);

  const differs = run("--import", `data:text/javascript,${encodeURIComponent(SWAP)}`);
  assert.equal(differs.status, 1, differs.stderr);
  const lines = differs.stdout.trimEnd().split("\n");
  assert.equal(lines[0], `compared ${queries.length} lists of 40: 0 identical`);
  assert.deepStrictEqual(
    lines.slice(2),
    queries.map(
      ({ label, query }) => `[${label}] "${query}" differs from rank 1: more than the order of equal distances`,
    ),
  );
  // A title that only the text of the chunks holds.
  assert.ok(!differs.stdout.includes("Harbour Notebook"));
});
