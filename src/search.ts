import { readMeta, type Db } from "./db.ts";
import { embedQuery, getEmbedder } from "./embedding.ts";

export type Hit = {
  id: string;
  book: string;
  headings: string[];
  text: string;
  timestamp: string | null;
  score: number;
};

type Row = { id: string; book: string; headings: string; text: string; timestamp: string | null; distance: number };

// A query vector from another model finds nothing and raises no error, so the index is asked first.
export function assertSameProfile(db: Db): void {
  const meta = readMeta(db);
  // A library made before the catalog tables has no meta table, so there is nothing to compare.
  if (!Object.keys(meta).length) return;
  const { profile } = getEmbedder();
  const stored = [meta.embed_model, meta.embed_dtype, meta.embed_dims, meta.embed_query_prefix];
  const used = [profile.model, profile.dtype, String(profile.dims), profile.queryPrefix];
  if (stored.every((value, i) => value === used[i])) return;
  const describe = ([model, dtype, dims, prefix]: (string | undefined)[]) =>
    `${model} (dtype ${dtype}, ${dims} dims, query prefix "${prefix}")`;
  throw new Error(`the index was embedded with ${describe(stored)}, and this process embeds queries with ${describe(used)}`);
}

// What turns a query into its vector. A caller that runs many searches passes one that remembers them.
export type QueryEmbedder = (query: string) => Promise<Float32Array>;
// How the vectors of a book list are ranked: a distance for every row of those books, or the nearest
// neighbour query of the vector table with a filter on the ids.
export type VectorQuery = "scan" | "knn";
export type SearchOptions = { embed?: QueryEmbedder; vectorQuery?: VectorQuery };

// "knn" since both shapes returned the same top 40 for every golden question and guard query of a real
// library of 12,503 chunks, about twenty times faster. `node src/quality/compare-vector-queries.ts` runs
// that check again, and "scan" stays as the shape to compare with.
export const DEFAULT_VECTOR_QUERY: VectorQuery = "knn";

// The most rows that one nearest neighbour query of the vector table may ask for.
const KNN_MAX_K = 4096;

async function embedFor(db: Db, query: string, options?: SearchOptions): Promise<Float32Array> {
  assertSameProfile(db);
  return (options?.embed ?? embedQuery)(query);
}

function placeholders(books: readonly string[]): string {
  return books.map(() => "?").join(", ");
}

function toHit(row: Omit<Row, "distance">, score: number): Hit {
  return { ...row, headings: JSON.parse(row.headings) as string[], score };
}

// The nearest neighbour query gives rows of equal distance in another order than the scan, and at the cut
// it can pick other rows of them. So it is asked for more rows than wanted until the last one is farther
// than the k-th, and these are put in the order in which the scan meets them: by their slot in the table.
// Null when that takes more rows than one query may ask for.
function knnRows(db: Db, vector: Float32Array, k: number, books: readonly string[]): Row[] | null {
  // One id without a vector in the list makes the vector table return no row at all, so the list only
  // holds the chunks that have one.
  for (let asked = k + 1; ; asked = Math.min(asked * 2, KNN_MAX_K)) {
    const rows = db
      .prepare(
        `with near as materialized (
           select id, distance from chunks_vec
           where embedding match ? and k = ${asked} and id in (
             select r.id from chunks c join chunks_vec_rowids r on r.id = c.id
             where c.book in (${placeholders(books)})))
         select c.id, c.book, c.headings, c.text, c.timestamp, near.distance
         from near join chunks c on c.id = near.id join chunks_vec_rowids r on r.id = near.id
         order by near.distance, r.chunk_id, r.chunk_offset`,
      )
      .all(vector, ...books) as Row[];
    if (rows.length < asked || rows[asked - 1]!.distance > rows[k - 1]!.distance) return rows.slice(0, k);
    if (asked === KNN_MAX_K) return null;
  }
}

// With a book list the filter runs before ranking, so a small book never comes back short. "scan" computes
// a distance for every chunk of those books, which gets slow as the library grows, and "knn" asks the
// vector table for its nearest rows among them. Without a list, the vec0 KNN index ranks the whole library.
function nearest(
  db: Db,
  vector: Float32Array,
  k: number,
  books?: readonly string[],
  vectorQuery: VectorQuery = DEFAULT_VECTOR_QUERY,
): Row[] {
  if (!books) {
    return db
      .prepare(
        `select c.id, c.book, c.headings, c.text, c.timestamp, v.distance
         from chunks_vec v join chunks c on c.id = v.id
         where v.embedding match ? and k = ${Math.trunc(k)}
         order by v.distance`,
      )
      .all(vector) as Row[];
  }
  const wanted = Math.trunc(k);
  if (vectorQuery === "knn" && wanted >= 1 && wanted < KNN_MAX_K) {
    const rows = knnRows(db, vector, wanted, books);
    if (rows) return rows;
  }
  return db
    .prepare(
      `select c.id, c.book, c.headings, c.text, c.timestamp, vec_distance_cosine(v.embedding, ?) as distance
       from chunks_vec v cross join chunks c on c.id = v.id
       where c.book in (${placeholders(books)})
       order by distance limit ${Math.trunc(k)}`,
    )
    .all(vector, ...books) as Row[];
}

// The ranked ids of one query vector, without the text of the rows.
export function nearestIds(
  db: Db,
  vector: Float32Array,
  k: number,
  books: readonly string[] | undefined,
  vectorQuery?: VectorQuery,
): { id: string; distance: number }[] {
  return nearest(db, vector, k, books, vectorQuery).map(({ id, distance }) => ({ id, distance }));
}

export async function searchVector(
  db: Db,
  query: string,
  limit = 5,
  books?: readonly string[],
  options?: SearchOptions,
): Promise<Hit[]> {
  if (books?.length === 0) return [];
  const rows = nearest(db, await embedFor(db, query, options), limit, books, options?.vectorQuery);
  return rows.map((r) => toHit(r, 1 - r.distance));
}

export function formatHit(hit: Hit): string {
  const where = [hit.book, ...hit.headings].join(" > ");
  const time = hit.timestamp ? ` @ ${hit.timestamp}` : "";
  return `[${hit.score.toFixed(3)}] ${where}${time}\n${hit.text.slice(0, 200).replace(/\s+/g, " ")}...`;
}

const RRF_K = 60;

function toFtsQuery(text: string): string {
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.map((w) => `"${w}"`).join(" ");
}

export function searchFtsIds(db: Db, query: string, limit: number, books?: readonly string[]): string[] {
  const fts = toFtsQuery(query);
  if (!fts || books?.length === 0) return [];
  const sql = books
    ? `select f.id from chunks_fts f join chunks c on c.id = f.id
       where chunks_fts match ? and c.book in (${placeholders(books)})
       order by f.rank limit ${Math.trunc(limit)}`
    : `select id from chunks_fts where chunks_fts match ? order by rank limit ${Math.trunc(limit)}`;
  const rows = db.prepare(sql).all(fts, ...(books ?? [])) as { id: string }[];
  return rows.map((r) => r.id);
}

export async function searchHybrid(
  db: Db,
  query: string,
  limit = 5,
  books?: readonly string[],
  options?: SearchOptions,
): Promise<Hit[]> {
  if (books?.length === 0) return [];
  const pool = limit * 4;
  const vector = await embedFor(db, query, options);
  const vectorIds = nearest(db, vector, pool, books, options?.vectorQuery).map((r) => r.id);
  const lists = [vectorIds, searchFtsIds(db, query, pool, books)];

  const scores = new Map<string, number>();
  for (const ids of lists) {
    ids.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
  const select = db.prepare("select id, book, headings, text, timestamp from chunks where id = ?");
  const hits: Hit[] = [];
  for (const [id, score] of ranked) {
    const row = select.get(id) as Omit<Row, "distance"> | undefined;
    if (row) hits.push(toHit(row, score));
  }
  return hits;
}
