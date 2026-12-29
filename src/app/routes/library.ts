// The routes that show the library: its summary, its shelves and their sources, the headings and chunks of one
// source, one chunk, the search as a tool call makes it, and the converters of this machine.
import { statSync } from "node:fs";
import type { Hono } from "hono";
import { z } from "zod";
import { booksOf, readCatalog, type Catalog, type Source } from "../../catalog.ts";
import { describeConverters } from "../../convert/describe.ts";
import { changeIdOf, DB_PATH, indexExists, indexState, openDatabase, type Db } from "../../db.ts";
import { embedQuery } from "../../embedding.ts";
import { formatPassages } from "../../mcp.ts";
import { listJobs } from "../../pipeline/jobs.ts";
import { listRunMetrics, listRuns, readRun } from "../../quality/eval.ts";
import { readGolden } from "../../quality/golden.ts";
import { OVERSIZED_TOKENS, TINY_TOKENS } from "../../quality/report.ts";
import { assertSameProfile, nearestIds, searchFtsIds, searchHybrid, searchVector, type Hit } from "../../search.ts";
import { ApiFailure, withIndex, type AppContext } from "../context.ts";
import type { IndexState } from "../contract/common.ts";
import type {
  ChunkDetail,
  ChunkPage,
  ChunkRow,
  ConvertersResponse,
  HeadingNode,
  LibrarySummary,
  SearchMode,
  SearchResponse,
  SearchResult,
  ShelfView,
  SourceDetail,
  SourceRow,
} from "../contract/library.ts";
import { runSummaryOf } from "../views.ts";

const PREVIEW_CHARACTERS = 240;
const HEALTH = ["good", "warn", "review"] as const;

const Page = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const Search = z.object({
  q: z.string().min(2),
  shelf: z.string().optional(),
  book: z.string().optional(),
  mode: z.enum(["hybrid", "vector", "text"]).default("hybrid"),
  limit: z.coerce.number().int().min(1).max(10).default(5),
});

type Numbers = { chunks: number; average: number; max: number; tiny: number; oversized: number };
const NO_CHUNKS: Numbers = { chunks: 0, average: 0, max: 0, tiny: 0, oversized: 0 };

// The columns of the sources table that the catalog does not hold.
type Columns = {
  slug: string;
  job_id: string | null;
  added_at: string;
  updated_at: string;
  origin_name: string | null;
  origin_sha256: string | null;
  converter: string | null;
  converter_version: string | null;
};

type ChunkRecord = { id: string; headings: string; tokens: number; timestamp: string | null; text: string };

// One grouped query for every source, because a real library has many sources and thousands of chunks.
function chunkNumbers(db: Db): Map<string, Numbers> {
  const rows = db
    .prepare(
      `select book, count(*) as chunks, avg(tokens) as average, max(tokens) as max,
         sum(tokens < ${TINY_TOKENS}) as tiny, sum(tokens > ${OVERSIZED_TOKENS}) as oversized
       from chunks group by book`,
    )
    .all() as (Numbers & { book: string })[];
  return new Map(rows.map((row) => [row.book, row]));
}

function sourceColumns(db: Db): Map<string, Columns> {
  const rows = db
    .prepare(
      `select slug, job_id, added_at, updated_at, origin_name, origin_sha256, converter, converter_version
       from sources`,
    )
    .all() as Columns[];
  return new Map(rows.map((row) => [row.slug, row]));
}

function warningsOf({ chunks, tiny, oversized }: Numbers): string[] {
  const warnings: string[] = [];
  if (tiny * 10 > chunks) warnings.push(`${tiny} of ${chunks} chunks have under ${TINY_TOKENS} tokens`);
  if (oversized) {
    const subject = oversized === 1 ? "chunk has" : "chunks have";
    warnings.push(`${oversized} ${subject} over ${OVERSIZED_TOKENS.toLocaleString("en-US")} tokens`);
  }
  return warnings;
}

function sourceRow(source: Source, numbers: Numbers = NO_CHUNKS, columns?: Columns): SourceRow {
  const { chunks, average, max, tiny, oversized } = numbers;
  const warnings = warningsOf(numbers);
  return {
    ...source,
    jobId: columns?.job_id ?? null,
    chunks,
    tokens: { average: Math.round(average), max },
    tiny,
    oversized,
    health: HEALTH[warnings.length]!,
    warnings,
    addedAt: columns?.added_at ?? null,
    updatedAt: columns?.updated_at ?? null,
  };
}

// The state of the index, its catalog and its sources. An empty index has no table to ask, and an index from
// before the catalog tables has no sources table. readCatalog refuses an index of a newer version.
function readLibrary(db: Db | null): {
  state: IndexState;
  catalog: Catalog;
  columns: Map<string, Columns>;
  rows: SourceRow[];
} {
  const catalog = readCatalog(db);
  const state = db ? indexState(db) : "empty";
  const numbers = db && state !== "empty" ? chunkNumbers(db) : new Map<string, Numbers>();
  const columns = db && state === "current" ? sourceColumns(db) : new Map<string, Columns>();
  const rows = catalog.sources.map((source) => sourceRow(source, numbers.get(source.slug), columns.get(source.slug)));
  return { state, catalog, columns, rows };
}

function librarySummary(appDb: Db): LibrarySummary {
  const index = withIndex((db) => {
    const { state, catalog, rows } = readLibrary(db);
    const counted = db && state !== "empty" ? (db.prepare("select count(*) as n from chunks").get() as { n: number }) : null;
    let newest: SourceRow | null = null;
    for (const row of rows) {
      if (row.updatedAt && (!newest || row.updatedAt >= newest.updatedAt!)) newest = row;
    }
    return {
      indexState: state,
      changeId: db ? changeIdOf(db) : "",
      shelves: catalog.shelves.length,
      sources: catalog.sources.length,
      chunks: counted?.n ?? 0,
      lastImport: newest ? { slug: newest.slug, title: newest.title, at: newest.updatedAt! } : null,
    };
  });
  const runs = listRunMetrics(appDb);
  const pinned = runs.find((run) => run.pinned);
  const jobs = listJobs(appDb);
  return {
    ...index,
    indexBytes: indexExists() ? statSync(DB_PATH).size : 0,
    lastRun: runs[0] ? runSummaryOf(runs[0]) : null,
    baseline: pinned ? runSummaryOf(pinned) : null,
    jobsInReview: jobs.filter((job) => job.state === "review").length,
    jobsActive: jobs.filter((job) => job.state === "queued" || job.state === "running").length,
  };
}

function shelfViews(appDb: Db): ShelfView[] {
  const { catalog, rows } = withIndex(readLibrary);
  const last = listRunMetrics(appDb)[0];
  return catalog.shelves.map((shelf) => {
    const sources = rows.filter((row) => row.shelfId === shelf.id);
    const recall = last?.metrics.hybrid.shelves[shelf.id];
    return {
      ...shelf,
      chunks: sources.reduce((sum, row) => sum + row.chunks, 0),
      recall: recall ? { hit: recall.recall5, total: recall.total } : null,
      sources,
    };
  });
}

const noSuchSource = () => new ApiFailure(404, "not-found", "There is no such source.");

function requireSource(db: Db | null, slug: string): asserts db is Db {
  if (!db || !readCatalog(db).sources.some((source) => source.slug === slug)) throw noSuchSource();
}

// The golden questions of a source, with the rank of each one in the last stored run.
function goldenOf(appDb: Db, slug: string): SourceDetail["golden"] {
  const last = listRuns(appDb)[0];
  const results = (last && readRun(appDb, last.id))?.result.results ?? [];
  const ranks = new Map(results.filter((entry) => entry.golden.book === slug).map((e) => [e.golden.question, e.modes]));
  return readGolden()
    .filter((golden) => golden.book === slug)
    .map(({ question, heading }) => ({
      question,
      heading: heading ?? null,
      hybridRank: ranks.get(question)?.hybrid.rank ?? null,
      vectorRank: ranks.get(question)?.vector.rank ?? null,
    }));
}

// With an even count the two middle sizes share the median, as in the quality report.
function medianOf(sorted: number[]): number {
  const middle = (sorted.length - 1) / 2;
  return Math.round(((sorted[Math.floor(middle)] ?? 0) + (sorted[Math.ceil(middle)] ?? 0)) / 2);
}

function sourceDetail(appDb: Db, slug: string): SourceDetail {
  const read = withIndex((db) => {
    const { columns, rows } = readLibrary(db);
    const row = rows.find((candidate) => candidate.slug === slug);
    if (!row) throw noSuchSource();
    const chunks = db!.prepare("select headings, tokens from chunks where book = ?").all(slug) as {
      headings: string;
      tokens: number;
    }[];
    return { row, columns: columns.get(slug), chunks };
  });
  const sizes = read.chunks.map((chunk) => chunk.tokens).sort((a, b) => a - b);
  const depth: Record<string, number> = {};
  const paths = new Set<string>();
  for (const { headings } of read.chunks) {
    const length = (JSON.parse(headings) as string[]).length;
    depth[length] = (depth[length] ?? 0) + 1;
    if (length) paths.add(headings);
  }
  const { columns } = read;
  return {
    ...read.row,
    // A source that was made by a stage of the command line has empty words here, not null.
    origin: { name: columns?.origin_name || null, sha256Prefix: columns?.origin_sha256?.slice(0, 12) || null },
    converter: columns?.converter || null,
    converterVersion: columns?.converter_version || null,
    tokensAll: { total: sizes.reduce((sum, size) => sum + size, 0), min: sizes[0] ?? 0, median: medianOf(sizes) },
    headingPaths: paths.size,
    depth,
    golden: goldenOf(appDb, slug),
  };
}

function headingTree(paths: string[][]): HeadingNode[] {
  const roots: HeadingNode[] = [];
  const nodes = new Map<string, HeadingNode>();
  for (const headings of paths) {
    // A chunk before the first heading gets a node of its own, so the counts add up to the chunks.
    const path = headings.length ? headings : [""];
    let siblings = roots;
    path.forEach((title, depth) => {
      const key = JSON.stringify(path.slice(0, depth + 1));
      let node = nodes.get(key);
      if (!node) {
        node = { title, chunks: 0, children: [] };
        nodes.set(key, node);
        siblings.push(node);
      }
      node.chunks++;
      siblings = node.children;
    });
  }
  return roots;
}

function structureOf(slug: string): HeadingNode[] {
  return withIndex((db) => {
    requireSource(db, slug);
    const rows = db.prepare("select headings from chunks where book = ? order by rowid").all(slug) as { headings: string }[];
    return headingTree(rows.map((row) => JSON.parse(row.headings) as string[]));
  });
}

// By code points, so a cut never leaves half a character.
const previewOf = (text: string): string => [...text.replace(/\s+/g, " ")].slice(0, PREVIEW_CHARACTERS).join("");

const flagsOf = (tokens: number): ChunkRow["flags"] => [
  ...(tokens < TINY_TOKENS ? (["tiny"] as const) : []),
  ...(tokens > OVERSIZED_TOKENS ? (["oversized"] as const) : []),
];

function chunkPage(slug: string, { offset, limit }: z.infer<typeof Page>): ChunkPage {
  return withIndex((db) => {
    requireSource(db, slug);
    const { total } = db.prepare("select count(*) as total from chunks where book = ?").get(slug) as { total: number };
    const rows = db
      .prepare("select id, headings, tokens, timestamp, text from chunks where book = ? order by rowid limit ? offset ?")
      .all(slug, limit, offset) as ChunkRecord[];
    return {
      total,
      rows: rows.map(({ id, headings, tokens, timestamp, text }, i) => ({
        id,
        position: offset + i,
        headings: JSON.parse(headings) as string[],
        tokens,
        timestamp,
        preview: previewOf(text),
        flags: flagsOf(tokens),
      })),
    };
  });
}

function chunkDetail(id: string): ChunkDetail {
  return withIndex((db) => {
    // readCatalog refuses an index of a newer version, and an empty index has no table to ask.
    readCatalog(db);
    const chunk =
      db && indexState(db) !== "empty"
        ? (db.prepare("select rowid, book, headings, text, timestamp, tokens from chunks where id = ?").get(id) as
            | (Omit<ChunkRecord, "id"> & { rowid: number; book: string })
            | undefined)
        : undefined;
    if (!chunk) throw new ApiFailure(404, "not-found", "There is no such chunk.");
    const { rowid, book, headings, text, timestamp, tokens } = chunk;
    const { n: position } = db!
      .prepare("select count(*) as n from chunks where book = ? and rowid < ?")
      .get(book, rowid) as { n: number };
    const neighbour = (where: string, order: string) =>
      (db!.prepare(`select id from chunks where book = ? and rowid ${where} ? order by rowid ${order} limit 1`).get(book, rowid) as
        | { id: string }
        | undefined)?.id ?? null;
    return {
      id,
      slug: book,
      position,
      headings: JSON.parse(headings) as string[],
      tokens,
      timestamp,
      text,
      previousId: neighbour("<", "desc"),
      nextId: neighbour(">", "asc"),
    };
  });
}

// The shelf that was asked for and the sources to search, where no list means the whole library.
function scopeOf(catalog: Catalog, shelfId: string | undefined, book: string | undefined) {
  const shelf = catalog.shelves.find((candidate) => candidate.id === shelfId);
  if (shelfId !== undefined && !shelf) {
    const ids = catalog.shelves.map((candidate) => candidate.id);
    throw new ApiFailure(400, "bad-request", "There is no such shelf.", ids);
  }
  const valid = shelf ? booksOf(catalog, shelf.id) : catalog.sources.map((source) => source.slug);
  if (book !== undefined && !valid.includes(book)) {
    const message = shelf ? "There is no such source on this shelf." : "There is no such source.";
    throw new ApiFailure(400, "bad-request", message, valid);
  }
  return { shelf, books: book !== undefined ? [book] : shelf ? valid : undefined };
}

// The rows of the text search in their order. No number ranks them, so the score is 0 and it is never shown.
function textHits(db: Db, ids: string[]): Hit[] {
  const select = db.prepare("select id, book, headings, text, timestamp from chunks where id = ?");
  return ids.map((id) => {
    const row = select.get(id) as Omit<Hit, "headings" | "score"> & { headings: string };
    return { ...row, headings: JSON.parse(row.headings) as string[], score: 0 };
  });
}

// The hits of one mode as a tool call finds them, their places in the two rankings that the hybrid search
// fuses, and the time of each step.
async function findHits(db: Db, query: string, mode: SearchMode, limit: number, books: string[] | undefined) {
  const pool = limit * 4;
  const start = performance.now();
  let vector: Float32Array | null = null;
  if (mode !== "text") {
    assertSameProfile(db);
    vector = await embedQuery(query);
  }
  const embedded = performance.now();
  const near = vector ? nearestIds(db, vector, pool, books) : [];
  const ranked = performance.now();
  const textIds = searchFtsIds(db, query, pool, books);
  const matched = performance.now();
  const embed = async () => vector!;
  const hits =
    mode === "text"
      ? textHits(db, textIds.slice(0, limit))
      : await (mode === "hybrid" ? searchHybrid : searchVector)(db, query, limit, books, { embed });
  const results = hits.map((hit, i): SearchResult => {
    const place = near.findIndex((entry) => entry.id === hit.id);
    const textPlace = textIds.indexOf(hit.id);
    return {
      rank: i + 1,
      id: hit.id,
      slug: hit.book,
      headings: hit.headings,
      timestamp: hit.timestamp,
      text: hit.text,
      score: mode === "text" ? null : hit.score,
      vector: place < 0 ? null : { rank: place + 1, similarity: 1 - near[place]!.distance },
      textRank: textPlace < 0 ? null : textPlace + 1,
    };
  });
  return {
    hits,
    results,
    timings: {
      embedMs: vector ? embedded - start : 0,
      vectorMs: vector ? ranked - embedded : 0,
      textMs: matched - ranked,
    },
  };
}

async function search({ q, shelf: shelfId, book, mode, limit }: z.infer<typeof Search>): Promise<SearchResponse> {
  const start = performance.now();
  // Not withIndex, because the search waits for the embedding while the index is open.
  const db = indexExists() ? openDatabase({ readOnly: true }) : null;
  try {
    const { shelf, books } = scopeOf(readCatalog(db), shelfId, book);
    // An empty index has no table to search, and a shelf without a source has nothing to find.
    const found =
      db && indexState(db) !== "empty" && books?.length !== 0
        ? await findHits(db, q, mode, limit, books)
        : { hits: [], results: [], timings: { embedMs: 0, vectorMs: 0, textMs: 0 } };
    // Made by the function that a tool call uses, so these are the blocks that a client gets.
    const blocks = formatPassages(found.hits);
    return {
      query: q,
      mode,
      shelfId: shelf?.id ?? null,
      book: book ?? null,
      limit,
      results: found.results,
      toolCall: shelf
        ? { name: shelf.toolName, arguments: { query: q, ...(book === undefined ? {} : { book }), limit } }
        : null,
      blocks,
      tokenEstimate: Math.ceil(blocks.join("").length / 4),
      timings: { ...found.timings, totalMs: performance.now() - start },
    };
  } finally {
    db?.close();
  }
}

export function registerLibraryRoutes(api: Hono, ctx: AppContext): void {
  api.get("/api/library", (c) => c.json(librarySummary(ctx.appDb) satisfies LibrarySummary));
  api.get("/api/shelves", (c) => c.json(shelfViews(ctx.appDb) satisfies ShelfView[]));
  api.get("/api/sources/:slug", (c) => c.json(sourceDetail(ctx.appDb, c.req.param("slug")) satisfies SourceDetail));
  api.get("/api/sources/:slug/structure", (c) => c.json(structureOf(c.req.param("slug")) satisfies HeadingNode[]));
  api.get("/api/sources/:slug/chunks", (c) =>
    c.json(chunkPage(c.req.param("slug"), Page.parse(c.req.query())) satisfies ChunkPage),
  );
  api.get("/api/chunks/:id", (c) => c.json(chunkDetail(c.req.param("id")) satisfies ChunkDetail));
  api.get("/api/search", async (c) => c.json((await search(Search.parse(c.req.query()))) satisfies SearchResponse));
  api.get("/api/converters", async (c) => c.json((await describeConverters()) satisfies ConvertersResponse));
}
