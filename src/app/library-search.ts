// A search as a tool call makes it, with what the screen shows beside it: the place of each hit in the two
// rankings that the hybrid search fuses, the blocks that a client would get, and the time of each step. The
// app runs it in a process that ends whenever it needs the embedding model, so the model never stays in the
// app.
import { booksOf, readCatalog, type Catalog } from "../catalog.ts";
import { indexExists, indexState, openDatabase, type Db } from "../db.ts";
import { embedQuery } from "../embedding.ts";
import { formatPassages } from "../mcp.ts";
import { assertSameProfile, nearestIds, searchFtsIds, searchHybrid, searchVector, type Hit } from "../search.ts";
import { ApiFailure } from "./context.ts";
import type { SearchMode, SearchResponse, SearchResult } from "./contract/library.ts";

export type SearchQuery = { q: string; shelf?: string; book?: string; mode: SearchMode; limit: number };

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

export async function searchLibrary({ q, shelf: shelfId, book, mode, limit }: SearchQuery): Promise<SearchResponse> {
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
      timings: { startMs: 0, ...found.timings, totalMs: performance.now() - start },
    };
  } finally {
    db?.close();
  }
}
