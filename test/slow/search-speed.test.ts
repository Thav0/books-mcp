// The time of a shelf search on an index of 50,000 synthetic chunks. A time is only fair on a quiet
// machine, so `pnpm test` does not run this file.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { Db } from "../../src/db.ts";
import type { VectorQuery } from "../../src/search.ts";
import { fillLargeIndex, makeTempLibrary } from "../fixtures/library.ts";

const RUNS = 50;
const QUERIES = ["lantern wick", "hawser splice", "furrow quince", "kiln bisque", "scythe swath", "probe beacon"];

test("a hybrid search in a shelf of 6 books of 50,000 chunks takes under 50 ms with knn", async (t) => {
  const library = await makeTempLibrary();
  let db: Db | undefined;
  // One hook, so the index is closed before its folder goes.
  t.after(async () => {
    db?.close();
    await library.remove();
  });
  process.env.BOOKS_MCP_HOME = library.dir;
  await fillLargeIndex(library.dir, { chunks: 50000, books: 40 });
  const { openIndex } = await import("../../src/db.ts");
  const { searchHybrid } = await import("../../src/search.ts");
  db = openIndex(join(library.dir, "db", "books.sqlite"), { readOnly: true });
  const books = ["bulk-01", "bulk-08", "bulk-15", "bulk-22", "bulk-29", "bulk-36"];

  const median = async (vectorQuery: VectorQuery) => {
    const times: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      const start = performance.now();
      const hits = await searchHybrid(db!, QUERIES[run % QUERIES.length]!, 5, books, { vectorQuery });
      times.push(performance.now() - start);
      assert.equal(hits.length, 5);
    }
    times.sort((a, b) => a - b);
    return (times[RUNS / 2 - 1]! + times[RUNS / 2]!) / 2;
  };

  const scan = await median("scan");
  const knn = await median("knn");
  t.diagnostic(`median of ${RUNS} hybrid searches: scan ${scan.toFixed(1)} ms, knn ${knn.toFixed(1)} ms`);
  assert.ok(knn < 50, `knn took ${knn.toFixed(1)} ms`);
});
