// The types of the job routes. They repeat the words of the library, and the `satisfies` of each route stops
// the type check when the two differ.
import type { JobState, QualityReportView, SourceKind, StageName } from "./common.ts";

export type JobStageView = { name: StageName; status: "waiting" | "running" | "done" | "skipped" | "failed" };

export type JobProgress = {
  stage: StageName;
  done: number;
  total: number | null;
  unit: string;
  message: string | null;
  elapsedMs: number;
  etaMs: number | null;
  rssBytes: number | null; // the memory of the worker
};

export type JobView = {
  id: string;
  slug: string;
  shelfId: string;
  title: string;
  originName: string;
  state: JobState;
  stage: StageName | null;
  error: string | null;
  isLive: boolean;
  converter: string | null; // the one that was asked for, null for the default of the file type
  createdAt: string;
  updatedAt: string;
  queuePosition: number | null; // 0 for the job that runs, 1 for the next one, null when it does not wait
  stages: JobStageView[];
  progress: JobProgress | null;
};

export type GuardFindingView = {
  level: "block" | "warn" | "note";
  rule:
    | "golden-lost"
    | "vector-changed"
    | "row-count"
    | "mrr-fell"
    | "shelf-top5-moved"
    | "other-shelf-top5-moved"
    | "other-shelf-order"
    | "duplicate-file"
    | "duplicate-text"
    | "content-flag";
  shelf: string;
  query: string | null;
  message: string;
  before?: string[];
  after?: string[];
};

export type GuardView = {
  version: 1;
  at: string;
  ms: number;
  slug: string;
  shelfId: string;
  liveChangeId: string | null;
  liveRows?: string | null;
  filesSha256?: string;
  questionsSha256: string;
  guardQueriesSha256: string;
  compared: { golden: number; guardQueries: number };
  incoming: { question: string; rank: number | null; verdict: "wrong label" | "crowded out" | "real miss" | null }[];
  findings: GuardFindingView[];
  blocks: number;
  warnings: number;
  notes: number;
};

export type JobDetail = JobView & {
  source: { shortTitle: string; kind: SourceKind; localOnly: boolean; licenceNote: string | null };
  newShelf: { id: string; toolName: string; title: string; description: string } | null;
  log: string[]; // the last 200 lines of the worker, kept in memory for jobs of this start
  errorLines: string[]; // the last lines of a converter that failed
  report: QualityReportView | null;
  guard: GuardView | null;
  acceptances: { note: string; at: string }[];
};

export type NewJob = {
  uploadId: string;
  slug: string;
  title: string;
  shortTitle?: string;
  kind?: SourceKind;
  localOnly?: boolean;
  licenceNote?: string | null;
  shelfId: string;
  newShelf?: { title: string; description: string };
  converter?: string;
  allowDuplicate?: boolean;
};
