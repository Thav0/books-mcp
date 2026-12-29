// One way to turn what the library stores into the types of the contract, and the proof that the words the
// contract repeats are still the words of the library.
import type { SourceKind as LibrarySourceKind } from "../catalog.ts";
import type { IndexState as LibraryIndexState } from "../db.ts";
import type { JobState as LibraryJobState, StageName as LibraryStageName } from "../pipeline/types.ts";
import type { Metrics, RunMetrics, StoredRun } from "../quality/eval.ts";
import type { QualityReport } from "../quality/report.ts";
import type {
  IndexState,
  JobState,
  MetricsView,
  QualityReportView,
  RunSummary,
  SourceKind,
  StageName,
} from "./contract.ts";

// The contract imports nothing from the library, because the screen imports the contract. So it repeats these
// words, and a word that changes on one side only stops the type check on the list below.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export const CONTRACT_MATCHES: [
  Same<StageName, LibraryStageName>,
  Same<JobState, LibraryJobState>,
  Same<SourceKind, LibrarySourceKind>,
  Same<IndexState, LibraryIndexState>,
  Same<QualityReportView, QualityReport>,
] = [true, true, true, true, true];

// MRR@5 is the sum of the reciprocal ranks over the questions, and 0 when there is no question.
export function metricsViewOf({ total, hit1, recall5, reciprocalSum }: Metrics): MetricsView {
  return { total, hit1, recall5, mrr5: total ? reciprocalSum / total : 0 };
}

// The numbers of a run over every shelf, in both search modes.
export function runSummaryOf({ id, at, trigger, pinned, metrics }: Omit<RunMetrics, "model" | "dtype" | "packageVersion">): RunSummary {
  return {
    id,
    at,
    trigger,
    pinned,
    hybrid: metricsViewOf(metrics.hybrid.all),
    vector: metricsViewOf(metrics.vector.all),
  };
}

// The same for a run that was read with its questions.
export const runSummaryOfStored = (run: StoredRun): RunSummary => runSummaryOf({ ...run, metrics: run.result.metrics });
