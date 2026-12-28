// Ranking snapshots as data: the ranked ids of a fixed set of queries, and what changed between two of
// them. Ids and scores only, never book text.
import { booksOf, shelfOf, type Catalog } from "../catalog.ts";
import type { Db } from "../db.ts";
import { searchFtsIds, searchHybrid, searchVector, type Hit, type SearchOptions } from "../search.ts";
import type { GoldenQuestion, GuardQuery } from "./golden.ts";

export const SNAPSHOT_TOP = 10;
export const SNAPSHOT_FTS_TOP = 20;

export type Ranked = { id: string; score: number }[];
export type SnapshotQuery = { query: string; shelf: string };
export type SnapshotItem = { query: string; shelf: string; vector: Ranked; hybrid: Ranked; fts: string[] };

export type ShelfDiff = {
  shelf: string;
  queries: number;
  // How many queries kept each list, and the largest change of a vector score.
  vector10: number;
  hybrid5: number;
  hybrid10: number;
  fts5: number;
  fts20: number;
  drift: number;
};
export type SnapshotDiff = {
  shelves: ShelfDiff[];
  changed: { shelf: string; query: string; before: string[]; after: string[] }[];
  onlyInAfter: number;
};

// Only the guarded shelves are searched: the golden questions whose source is on one, then their guard
// queries.
export function guardedQueries(
  catalog: Catalog,
  golden: readonly GoldenQuestion[],
  guard: readonly GuardQuery[],
): SnapshotQuery[] {
  const guarded = new Set(catalog.shelves.filter((shelf) => shelf.guarded).map((shelf) => shelf.id));
  const fromGolden = golden.flatMap((g) => {
    const shelf = shelfOf(catalog, g.book)?.id;
    return shelf && guarded.has(shelf) ? [{ query: g.question, shelf }] : [];
  });
  return [...fromGolden, ...guard.filter((g) => guarded.has(g.shelf))];
}

export async function takeSnapshot(
  db: Db,
  catalog: Catalog,
  queries: readonly SnapshotQuery[],
  options?: SearchOptions & { top?: number; ftsTop?: number },
): Promise<SnapshotItem[]> {
  const top = options?.top ?? SNAPSHOT_TOP;
  const ftsTop = options?.ftsTop ?? SNAPSHOT_FTS_TOP;
  const ranked = (hits: Hit[]): Ranked => hits.map((h) => ({ id: h.id, score: h.score }));
  const items: SnapshotItem[] = [];
  for (const { query, shelf } of queries) {
    const books = booksOf(catalog, shelf);
    items.push({
      query,
      shelf,
      vector: ranked(await searchVector(db, query, top, books, options)),
      hybrid: ranked(await searchHybrid(db, query, top, books, options)),
      fts: searchFtsIds(db, query, ftsTop, books),
    });
  }
  return items;
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
const ids = (r: Ranked, n: number) => r.slice(0, n).map((h) => h.id);

export function diffSnapshots(
  before: readonly SnapshotItem[],
  after: readonly SnapshotItem[],
  names: { before: string; after: string } = { before: "before", after: "after" },
): SnapshotDiff {
  const key = (item: SnapshotItem) => `${item.shelf}\n${item.query}`;
  const afterByKey = new Map(after.map((a) => [key(a), a]));
  const missing = before.filter((b) => !afterByKey.has(key(b))).length;
  if (missing) throw new Error(`${missing} queries of ${names.before} are missing from ${names.after}`);

  const shelves = new Map<string, ShelfDiff>();
  const changed: SnapshotDiff["changed"] = [];
  for (const b of before) {
    const a = afterByKey.get(key(b))!;
    const row = shelves.get(b.shelf) ?? {
      shelf: b.shelf,
      queries: 0,
      vector10: 0,
      hybrid5: 0,
      hybrid10: 0,
      fts5: 0,
      fts20: 0,
      drift: 0,
    };
    row.queries += 1;
    row.vector10 += same(ids(b.vector, 10), ids(a.vector, 10)) ? 1 : 0;
    row.hybrid5 += same(ids(b.hybrid, 5), ids(a.hybrid, 5)) ? 1 : 0;
    row.hybrid10 += same(ids(b.hybrid, 10), ids(a.hybrid, 10)) ? 1 : 0;
    row.fts20 += same(b.fts, a.fts) ? 1 : 0;
    row.fts5 += same(b.fts.slice(0, 5), a.fts.slice(0, 5)) ? 1 : 0;
    b.vector.forEach((h, r) => (row.drift = Math.max(row.drift, Math.abs(h.score - (a.vector[r]?.score ?? Infinity)))));
    shelves.set(b.shelf, row);
    if (!same(ids(b.hybrid, 5), ids(a.hybrid, 5))) {
      changed.push({ shelf: b.shelf, query: b.query, before: ids(b.hybrid, 5), after: ids(a.hybrid, 5) });
    }
  }
  return { shelves: [...shelves.values()], changed, onlyInAfter: after.length - before.length };
}

// One string for each printed line.
export function formatDiff(diff: SnapshotDiff, names: { before: string; after: string }): string[] {
  const lines = diff.shelves.map(
    (r) =>
      `${r.shelf}: ${r.queries} queries | identical vector top-10 ${r.vector10}, hybrid top-5 ${r.hybrid5}, hybrid top-10 ${r.hybrid10}, text-search top-5 ${r.fts5}, top-20 ${r.fts20} | largest vector score change ${r.drift.toExponential(2)}`,
  );
  if (diff.onlyInAfter) {
    lines.push(
      `${diff.onlyInAfter} queries only in ${names.after} (golden questions added since ${names.before}) are not compared`,
    );
  }
  if (!diff.changed.length) return [...lines, "hybrid top-5 identical for every query"];
  lines.push(`hybrid top-5 changed for ${diff.changed.length} queries:`);
  for (const c of diff.changed) {
    lines.push(`  [${c.shelf}] "${c.query}"`, `    before: ${c.before.join(" ")}`, `    after:  ${c.after.join(" ")}`);
  }
  return lines;
}
