// The proof that both shapes of the filtered vector query give the same lists on a real library. It prints
// counts, ids of shelves, times and question texts, never the text of a chunk. It exits with 1 when a list
// differs.
//   node src/quality/compare-vector-queries.ts
import { booksOf, readCatalog, shelfOf, type Catalog } from "../catalog.ts";
import { openDatabase, type Db } from "../db.ts";
import { embedQuery } from "../embedding.ts";
import { assertSameProfile, nearestIds, type SearchOptions } from "../search.ts";
import { readGolden, readGuardQueries, type GoldenQuestion, type GuardQuery } from "./golden.ts";

export type QueryToCompare = { query: string; books: readonly string[]; label: string };
export type ShapeDifference = { label: string; query: string; firstRank: number; onlyTieOrder: boolean };

const TOP = 40;
const TOLERANCE = 1e-6;

type Near = { id: string; distance: number }[];

const close = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE;

// Null when the two lists are the same. A rank counts from 1.
export function compareLists(scan: Near, knn: Near): { firstRank: number; onlyTieOrder: boolean } | null {
  const length = Math.max(scan.length, knn.length);
  let same = 0;
  while (same < length && scan[same]?.id === knn[same]?.id && close(scan[same]!.distance, knn[same]!.distance)) same++;
  if (same === length) return null;
  // Every rank keeps its distance and every id keeps its own, so rows only moved among equal distances.
  const inKnn = new Map(knn.map((row) => [row.id, row.distance]));
  const onlyTieOrder =
    scan.length === knn.length &&
    scan.every((row, i) => close(row.distance, knn[i]!.distance) && close(row.distance, inKnn.get(row.id) ?? Infinity));
  return { firstRank: same + 1, onlyTieOrder };
}

export async function compareVectorQueries(
  db: Db,
  queries: readonly QueryToCompare[],
  top: number,
  options?: SearchOptions,
): Promise<{ compared: number; identical: number; differences: ShapeDifference[]; scanMs: number; knnMs: number }> {
  assertSameProfile(db);
  const differences: ShapeDifference[] = [];
  let scanMs = 0;
  let knnMs = 0;
  for (const { query, books, label } of queries) {
    const vector = await (options?.embed ?? embedQuery)(query);
    const start = performance.now();
    const scan = nearestIds(db, vector, top, books, "scan");
    const between = performance.now();
    const knn = nearestIds(db, vector, top, books, "knn");
    knnMs += performance.now() - between;
    scanMs += between - start;
    const difference = compareLists(scan, knn);
    if (difference) differences.push({ label, query, ...difference });
  }
  return { compared: queries.length, identical: queries.length - differences.length, differences, scanMs, knnMs };
}

// Every golden question in the shelf of its source, then every guard query in its shelf. A question without
// a shelf, or in a shelf without a source, has no list to compare.
export function queriesToCompare(
  catalog: Catalog,
  golden: readonly GoldenQuestion[],
  guard: readonly GuardQuery[],
): QueryToCompare[] {
  const asked = [
    ...golden.map(({ question, book }) => ({ query: question, shelf: shelfOf(catalog, book)?.id ?? "" })),
    ...guard,
  ];
  return asked
    .map(({ query, shelf }) => ({ query, books: booksOf(catalog, shelf), label: shelf }))
    .filter((item) => item.books.length > 0);
}

async function main(): Promise<void> {
  const db = openDatabase({ readOnly: true });
  try {
    const queries = queriesToCompare(readCatalog(db), readGolden(), readGuardQueries());
    const result = await compareVectorQueries(db, queries, TOP);
    console.log(`compared ${result.compared} lists of ${TOP}: ${result.identical} identical`);
    console.log(`total time: scan ${result.scanMs.toFixed(0)} ms, knn ${result.knnMs.toFixed(0)} ms`);
    for (const { label, query, firstRank, onlyTieOrder } of result.differences) {
      const kind = onlyTieOrder ? "only the order of equal distances" : "more than the order of equal distances";
      console.log(`[${label}] "${query}" differs from rank ${firstRank}: ${kind}`);
    }
    if (result.differences.length) process.exitCode = 1;
  } finally {
    db.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
