// The types of the quality routes: eval runs, golden questions, proposals, guard queries, snapshots and
// experiments. The screen imports them, so this file holds types only.
import type { MetricsView, RunSummary } from "./common.ts";

export type RunModeResult = {
  rank: number | null; // from 1, null for a miss
  verdict: "wrong label" | "crowded out" | "real miss" | null; // why a question missed, null when it was found
  top: { id: string; book: string; headings: string[] }[]; // what the search returned, best first
};
export type RunQuestion = {
  question: string;
  book: string;
  heading: string | null;
  shelfId: string | null;
  hybrid: RunModeResult;
  vector: RunModeResult;
};
export type RunDetail = RunSummary & {
  model: string;
  dtype: string;
  changeId: string;
  questionsSha256: string;
  counted: number;
  notCounted: number;
  shelves: { shelfId: string; hybrid: MetricsView; vector: MetricsView }[];
  questions: RunQuestion[];
};
export type RunFlip = {
  question: string;
  book: string;
  mode: "hybrid" | "vector";
  before: number | null;
  after: number | null;
};
export type RunComparison = { compared: number; flips: RunFlip[] };

export type QuestionView = {
  question: string;
  book: string;
  heading: string | null;
  origin: "typed" | "search" | "proposed" | null;
  counts: boolean; // false while its source is not in the library
  last: { hybrid: number | null; vector: number | null } | null; // its ranks in the newest run, null when not in it
};
export type NewQuestion = { question: string; book: string; heading?: string; origin: "typed" | "search" };
export type ProposalView = {
  id: number;
  at: string;
  clientName: string | null;
  question: string;
  book: string;
  heading: string | null;
  note: string | null;
  state: "proposed" | "approved" | "rejected";
};
export type GuardQueriesView = { shelfId: string; guarded: boolean; queries: string[] }[];

export type SnapshotFile = { name: string; bytes: number; savedAt: string };
export type SnapshotDiffView = {
  shelves: {
    shelf: string;
    queries: number;
    // How many queries kept each list.
    vector10: number;
    hybrid5: number;
    hybrid10: number;
    fts5: number;
    fts20: number;
    // The largest change of a vector score. It is infinite when a list got shorter, and JSON writes that as null.
    drift: number | null;
  }[];
  changed: { shelf: string; query: string; before: string[]; after: string[] }[];
  onlyInAfter: number;
};

type Totals = { total: number; hit1: number; recall5: number; reciprocalSum: number };
type ModeTotals = { all: Totals; shelves: Record<string, Totals> };
// The record of an experiment without the chunk files, which are paths of the library.
export type ExperimentView = {
  id: string;
  at: string;
  setting: { name: "merge-small-chunks"; minTokens: number };
  state: "ready" | "promoting" | "promoted" | "discarded" | "stale";
  baseChangeId: string;
  baseRows?: string;
  copyChangeId: string;
  sources: { slug: string; chunksBefore: number; chunksAfter: number; reused: number; embedded: number }[];
  comparison: {
    chunks: { before: number; after: number };
    metrics: { before: Record<"vector" | "hybrid", ModeTotals>; after: Record<"vector" | "hybrid", ModeTotals> };
    compared: number;
    flips: RunFlip[];
  };
  ms: number;
};

// The data of the `eval` event: an eval that the app started runs, is done with its run, or failed with one sentence.
export type EvalEventData = { state: "running" | "done" | "failed"; runId: number | null; message: string | null };
export type EvalStarted = { started: true };
