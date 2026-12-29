// The types of the library routes: the summary, the shelves and their sources, the chunks, the search and the
// converters.
import type { Count, IndexState, RunSummary, SourceKind } from "./common.ts";

export type LibrarySummary = {
  indexState: IndexState;
  changeId: string; // "" with no index, as in AppInfo
  indexBytes: number;
  shelves: number;
  sources: number;
  chunks: number;
  lastImport: { slug: string; title: string; at: string } | null; // the source with the newest updated time
  lastRun: RunSummary | null;
  baseline: RunSummary | null;
  jobsInReview: number;
  jobsActive: number; // queued or running
};

export type SourceRow = {
  slug: string;
  shelfId: string;
  title: string;
  shortTitle: string;
  kind: SourceKind;
  localOnly: boolean;
  licenceNote: string | null;
  jobId: string | null;
  chunks: number;
  tokens: { average: number; max: number };
  tiny: number;
  oversized: number;
  health: "good" | "warn" | "review";
  warnings: string[];
  addedAt: string | null;
  updatedAt: string | null;
};

export type ShelfView = {
  id: string;
  toolName: string;
  title: string;
  description: string;
  position: number;
  guarded: boolean;
  chunks: number;
  recall: Count | null; // hybrid recall@5 of this shelf in the last stored run
  sources: SourceRow[];
};

export type SourceDetail = SourceRow & {
  origin: { name: string | null; sha256Prefix: string | null }; // the first 12 characters of the hash
  converter: string | null;
  converterVersion: string | null;
  tokensAll: { total: number; min: number; median: number };
  headingPaths: number;
  depth: Record<string, number>; // "0" for no heading, "1", "2", ...
  golden: { question: string; heading: string | null; hybridRank: number | null; vectorRank: number | null }[];
};

// The chunks of a node count those of its children too. A chunk with no heading is in a node of title "".
export type HeadingNode = { title: string; chunks: number; children: HeadingNode[] };

export type ChunkRow = {
  id: string;
  position: number;
  headings: string[];
  tokens: number;
  timestamp: string | null;
  preview: string;
  flags: ("tiny" | "oversized")[];
};

export type ChunkPage = { total: number; rows: ChunkRow[] };

export type ChunkDetail = {
  id: string;
  slug: string;
  position: number;
  headings: string[];
  tokens: number;
  timestamp: string | null;
  text: string;
  previousId: string | null;
  nextId: string | null;
};

export type SearchMode = "hybrid" | "vector" | "text";

export type SearchResult = {
  rank: number;
  id: string;
  slug: string;
  headings: string[];
  timestamp: string | null;
  text: string;
  score: number | null; // what the mode ranks by, null for text
  vector: { rank: number; similarity: number } | null; // its place among the nearest vectors
  textRank: number | null; // its place in the text search
};

export type SearchResponse = {
  query: string;
  mode: SearchMode;
  shelfId: string | null;
  book: string | null;
  limit: number;
  results: SearchResult[];
  toolCall: { name: string; arguments: { query: string; book?: string; limit: number } } | null; // null with no shelf
  blocks: string[]; // the text block that the tool returns for each result
  tokenEstimate: number; // the characters of the blocks divided by 4, rounded up
  // A search that embeds the query runs in a process of its own. startMs is what that process took around
  // the search itself, and it is 0 for a text search. totalMs is all that the request waited.
  timings: { startMs: number; embedMs: number; vectorMs: number; textMs: number; totalMs: number };
};

export type ConverterView = {
  id: string;
  label: string;
  types: string[];
  external: boolean;
  defaultFor: string[];
  available: boolean;
  version: string | null;
  reason: string | null;
};

export type ConvertersResponse = {
  converters: ConverterView[];
  tools: { name: string; installed: boolean; version: string | null; reason: string | null }[];
};
