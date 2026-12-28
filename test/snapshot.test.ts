// Snapshots as data: the same items and the same lines as the command.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Catalog } from "../src/catalog.ts";
import type { SnapshotItem } from "../src/quality/snapshot.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
process.env.BOOKS_MCP_HOME = library.dir;
const { openIndex } = await import("../src/db.ts");
const { readCatalog } = await import("../src/catalog.ts");
const { DIMENSIONS, getEmbedder } = await import("../src/embedding.ts");
const { readGolden, readGuardQueries } = await import("../src/quality/golden.ts");
const { diffSnapshots, formatDiff, guardedQueries, takeSnapshot, SNAPSHOT_FTS_TOP, SNAPSHOT_TOP } = await import(
  "../src/quality/snapshot.ts"
);

const COMMAND = resolve(import.meta.dirname, "../src/snapshot.ts");

before(() => buildFixtureLibrary(library.dir));
after(() => library.remove());

function open(t: TestContext) {
  const db = openIndex(join(library.dir, "db", "books.sqlite"), { readOnly: true });
  t.after(() => db.close());
  return { db, catalog: readCatalog(db) };
}

function command(...args: string[]): string {
  const result = spawnSync(process.execPath, [COMMAND, ...args], {
    encoding: "utf8",
    env: { ...process.env, BOOKS_MCP_HOME: library.dir, BOOKS_MCP_EMBEDDER: "fake" },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const fileOf = (name: string) => join(library.dir, "snapshots", `${name}.json`);
const printedDiff = (before: SnapshotItem[], after: SnapshotItem[], names: { before: string; after: string }) =>
  `${formatDiff(diffSnapshots(before, after, names), names).join("\n")}\n`;

test("the guarded queries are the golden questions of guarded shelves, then their guard queries", () => {
  const shelf = (id: string, guarded: boolean) => ({ id, toolName: id, title: id, description: id, position: 0, guarded });
  const source = (slug: string, shelfId: string) => ({
    slug,
    shelfId,
    title: slug,
    shortTitle: slug,
    kind: "book" as const,
    localOnly: false,
    licenceNote: null,
  });
  const catalog: Catalog = {
    shelves: [shelf("kept", true), shelf("free", false)],
    sources: [source("one", "kept"), source("two", "free")],
  };
  const queries = guardedQueries(
    catalog,
    [{ question: "q-one", book: "one" }, { question: "q-two", book: "two" }, { question: "q-none", book: "none" }],
    [{ query: "g-free", shelf: "free" }, { query: "g-kept", shelf: "kept" }],
  );
  assert.deepStrictEqual(queries, [
    { query: "q-one", shelf: "kept" },
    { query: "g-kept", shelf: "kept" },
  ]);
});

test("takeSnapshot with the defaults gives the items that the command saves", async (t) => {
  const { db, catalog } = open(t);
  const queries = guardedQueries(catalog, readGolden(), readGuardQueries());
  const items = await takeSnapshot(db, catalog, queries);
  command("save", "one");
  // The text, so that the order of the keys counts too.
  assert.equal(JSON.stringify(items), await readFile(fileOf("one"), "utf8"));
  assert.deepStrictEqual([SNAPSHOT_TOP, SNAPSHOT_FTS_TOP], [10, 20]);
  assert.deepStrictEqual([items[0]!.vector.length, items[0]!.hybrid.length], [10, 10]);

  // A word that many chunks hold, to see the limit of the text search.
  const common = [{ query: "warden", shelf: "product" }];
  const [defaults] = await takeSnapshot(db, catalog, common);
  assert.equal(defaults!.fts.length, 20);
  const [short] = await takeSnapshot(db, catalog, common, { top: 5, ftsTop: 3 });
  assert.deepStrictEqual([short!.vector.length, short!.hybrid.length, short!.fts.length], [5, 5, 3]);

  assert.deepStrictEqual(await takeSnapshot(db, catalog, [{ query: "warden", shelf: "empty" }]), [
    { query: "warden", shelf: "empty", vector: [], hybrid: [], fts: [] },
  ]);
});

test("formatDiff gives the lines that the command prints", async (t) => {
  const { db, catalog } = open(t);
  const items = await takeSnapshot(db, catalog, guardedQueries(catalog, readGolden(), readGuardQueries()));

  // Two equal snapshots.
  await writeFile(fileOf("same-a"), JSON.stringify(items));
  await writeFile(fileOf("same-b"), JSON.stringify(items));
  const equal = command("diff", "same-a", "same-b");
  assert.match(equal, /^hybrid top-5 identical for every query$/m);
  assert.equal(printedDiff(items, items, { before: "same-a", after: "same-b" }), equal);

  // One hybrid list changed by hand, and one query more in the second snapshot.
  const changed = structuredClone(items);
  const hybrid = changed[1]!.hybrid;
  [hybrid[0], hybrid[1]] = [hybrid[1]!, hybrid[0]!];
  changed.push({ ...changed[0]!, query: "added later" });
  await writeFile(fileOf("changed"), JSON.stringify(changed));
  const differs = command("diff", "same-a", "changed");
  assert.match(differs, /^1 queries only in changed \(golden questions added since same-a\) are not compared$/m);
  assert.match(differs, /^hybrid top-5 changed for 1 queries:$/m);
  assert.equal(printedDiff(items, changed, { before: "same-a", after: "changed" }), differs);

  const found = diffSnapshots(items, changed);
  assert.deepStrictEqual(found.changed, [
    {
      shelf: items[1]!.shelf,
      query: items[1]!.query,
      before: items[1]!.hybrid.slice(0, 5).map((h) => h.id),
      after: hybrid.slice(0, 5).map((h) => h.id),
    },
  ]);
  assert.equal(found.onlyInAfter, 1);
  assert.throws(() => diffSnapshots(changed, items), { message: "1 queries of before are missing from after" });
  assert.throws(() => diffSnapshots(changed, items, { before: "x", after: "y" }), {
    message: "1 queries of x are missing from y",
  });
});

test("takeSnapshot uses the embedder it is given and not the one of the process", async (t) => {
  const { db, catalog } = open(t);
  const own = t.mock.method(getEmbedder(), "embedQuery");
  let calls = 0;
  const embed = async () => {
    calls++;
    return new Float32Array(DIMENSIONS).fill(1);
  };
  const queries = [{ query: "ebb neap sandbar", shelf: "product" }, { query: "celadon sieve", shelf: "ai" }];
  await takeSnapshot(db, catalog, queries, { embed });
  // Once for the vector list and once for the hybrid list of each query.
  assert.equal(calls, 4);
  assert.equal(own.mock.callCount(), 0);
});

test("each count of a diff looks at its own list and its own length", () => {
  const list = (...ids: string[]) => ids.map((id) => ({ id, score: 0.5 }));
  const ten = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
  const swapped = (i: number) => ten.map((id, at) => (at === i ? ten[i + 1]! : at === i + 1 ? ten[i]! : id));
  const item = (query: string, shelf: string): SnapshotItem => ({
    query,
    shelf,
    vector: list(...ten),
    hybrid: list(...ten),
    fts: [...ten],
  });
  const before = [item("q1", "product"), item("q2", "product"), item("q3", "product"), item("q4", "ai")];
  const after = structuredClone(before);
  after[0]!.hybrid = list(...swapped(6));
  after[0]!.fts = swapped(6);
  after[1]!.hybrid = list(...swapped(0));
  after[1]!.fts = swapped(0);
  after[2]!.vector = list(...swapped(8));
  after[3]!.vector[0]!.score = 0.501;
  after.push(item("q5", "ai"));

  assert.deepStrictEqual(formatDiff(diffSnapshots(before, after), { before: "one", after: "two" }), [
    "product: 3 queries | identical vector top-10 2, hybrid top-5 2, hybrid top-10 1, text-search top-5 2, top-20 1 | largest vector score change 0.00e+0",
    "ai: 1 queries | identical vector top-10 1, hybrid top-5 1, hybrid top-10 1, text-search top-5 1, top-20 1 | largest vector score change 1.00e-3",
    "1 queries only in two (golden questions added since one) are not compared",
    "hybrid top-5 changed for 1 queries:",
    '  [product] "q2"',
    "    before: a b c d e",
    "    after:  b a c d e",
  ]);
});
