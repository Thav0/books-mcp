// The types that every group of routes shares. The screen imports the contract, so these files hold types only
// and import nothing from outside their folder.

export type ApiError = { error: { code: string; message: string; detail?: string[] } };

export type AppInfo = {
  startedAt: string;
  origin: string;
  node: string;
  platform: string;
  rssBytes: number;
  library: { path: string; indexState: IndexState; changeId: string };
  model: { model: string; dtype: string; dims: number } | null;
};

export type RouteInfo = { method: string; path: string };

export type AppEvent = { type: string; key?: string; data: unknown };

// The small types that more than one group of routes uses. A group never declares these names itself.
// The words below repeat those of the library, and src/app/views.ts stops the type check when they differ.
export type IndexState = "empty" | "legacy" | "current" | "newer";
export type SourceKind = "book" | "course" | "web" | "transcript" | "notes";
export type StageName = "detect" | "convert" | "chunk" | "embed" | "index" | "guard";
export type JobState = "queued" | "running" | "interrupted" | "review" | "done" | "failed" | "canceled" | "discarded";

export type Count = { hit: number; total: number };
// Over the counted questions: how many had the answer first, how many in the first five, and MRR@5.
export type MetricsView = { total: number; hit1: number; recall5: number; mrr5: number };
export type RunSummary = {
  id: number;
  at: string;
  trigger: string; // what started the run
  pinned: boolean; // true for the baseline
  hybrid: MetricsView;
  vector: MetricsView;
};

// What the chunk stage says about a text. The ids are ids of chunks, never their text.
export type QualityReportView = {
  chunks: number;
  tokens: { total: number; min: number; median: number; average: number; max: number };
  tiny: { limit: number; count: number; ids: string[] };
  oversized: { limit: number; count: number; ids: string[] };
  headingDepth: Record<string, number>; // "0" for a chunk with no heading, "1", "2", ...
  frontMatter: { count: number; headings: string[] };
  duplicates: { groups: number; chunks: number };
  estimatedEmbedSeconds: number;
};
