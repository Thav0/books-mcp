// Search takes its database as an argument, so one process can search two indexes and compare them.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Db } from "../src/db.ts";
import type { Hit } from "../src/search.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
process.env.BOOKS_MCP_HOME = library.dir;
const { copyIndexTo, openIndex } = await import("../src/db.ts");
const { searchFtsIds, searchHybrid, searchVector } = await import("../src/search.ts");

before(() => buildFixtureLibrary(library.dir));
after(() => library.remove());

const QUESTION = "Who trims lantern wick when foghorn sounds?";
const BOOKS = ["shape-up", "inspired"];
const ids = (hits: Hit[]) => hits.map((hit) => hit.id);

let copies = 0;
// The fixture index, and a copy of it that a test may change.
async function twoIndexes(t: TestContext): Promise<{ live: Db; copy: Db }> {
  const live = openIndex(join(library.dir, "db", "books.sqlite"), { readOnly: true });
  const file = join(library.dir, `copy-${++copies}`, "books.sqlite");
  await copyIndexTo(live, file);
  const copy = openIndex(file);
  t.after(() => {
    live.close();
    copy.close();
  });
  return { live, copy };
}

test("each search answers from the database it gets", async (t) => {
  const { live, copy } = await twoIndexes(t);
  const before = [];
  for (const search of [searchHybrid, searchVector]) {
    const found = ids(await search(live, QUESTION, 5, BOOKS));
    assert.ok(found.length > 0);
    assert.deepStrictEqual(ids(await search(copy, QUESTION, 5, BOOKS)), found);
    before.push(found);
  }

  const top = before[0]![0]!;
  copy.prepare("delete from chunks where id = ?").run(top);
  assert.ok(!ids(await searchHybrid(copy, QUESTION, 5, BOOKS)).includes(top));
  assert.ok(!searchFtsIds(copy, "lantern wick", 5, BOOKS).includes(top));
  assert.deepStrictEqual(ids(await searchHybrid(live, QUESTION, 5, BOOKS)), before[0]);
  assert.ok(searchFtsIds(live, "lantern wick", 5, BOOKS).includes(top));
});

test("an index that another model embedded is refused, and both models are named", async (t) => {
  const { copy } = await twoIndexes(t);
  copy.exec("update meta set value = 'other-model' where key = 'embed_model'");
  for (const search of [searchHybrid, searchVector]) {
    await assert.rejects(search(copy, QUESTION), /embedded with other-model .*embeds queries with fake-hash /);
  }
});

test("another query prefix is refused too", async (t) => {
  const { copy } = await twoIndexes(t);
  copy.exec("update meta set value = 'ask: ' where key = 'embed_query_prefix'");
  await assert.rejects(searchHybrid(copy, QUESTION), /query prefix "ask: "/);
});

test("an empty book list gives no hit and runs no query", async () => {
  // Any query on this object throws.
  const untouched = {} as Db;
  assert.deepStrictEqual(await searchHybrid(untouched, QUESTION, 5, []), []);
  assert.deepStrictEqual(await searchVector(untouched, QUESTION, 5, []), []);
  assert.deepStrictEqual(searchFtsIds(untouched, QUESTION, 5, []), []);
});
